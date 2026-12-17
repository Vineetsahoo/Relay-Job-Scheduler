import { Router } from 'express';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/client';
import { asyncHandler, ApiError } from '../middleware/errors';
import { assertQueueAccess } from './queues';
import { buildJobDoc, resolveQueueDefaults, resolveJobTimeoutMs } from '../core/jobDoc';
import { insertJob, insertJobs } from '../core/createJobs';
import { nextTick, validateCron } from '../core/cron';
import { cancelJob, CancelContentionError } from '../core/cancel';
import { getPageParams, paginatedResponse } from '../utils/pagination';

const router = Router();

async function assertJobAccess(userId: string, jobId: string) {
  const db = getDb();
  const job = await db.collection('jobs').findOne({ id: jobId });
  if (!job) throw new ApiError(403, 'No access to this job');
  await assertQueueAccess(userId, job.queue_id as string);
}

/** Resolves when a job should run based on run_at / delay_seconds fields. */
function resolveRunAt(runAt?: string, delaySeconds?: number): Date {
  if (runAt) return new Date(runAt);
  if (delaySeconds) return new Date(Date.now() + delaySeconds * 1000);
  return new Date();
}

const baseJobFields = {
  queue_id: z.string().uuid(),
  type: z.string().min(1).max(100),
  payload: z.record(z.any()).default({}),
  priority: z.number().int().default(0),
  idempotency_key: z.string().max(255).optional(),
  timeout_seconds: z.number().min(1).max(900).optional(),
};

// ----------------------------------------------------------------------------
// POST /api/jobs — create a single job: immediate, delayed, or scheduled
// ----------------------------------------------------------------------------
const createJobSchema = z.object({
  ...baseJobFields,
  run_at: z.string().datetime().optional(),
  delay_seconds: z.number().int().min(0).optional(),
});

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const body = createJobSchema.parse(req.body);
    await assertQueueAccess(req.user!.id, body.queue_id);

    const db = getDb();

    const runAt = resolveRunAt(body.run_at, body.delay_seconds);
    const defaults = await resolveQueueDefaults(db, body.queue_id);
    const job = buildJobDoc({
      queueId: body.queue_id,
      type: body.type,
      payload: body.payload,
      priority: body.priority,
      idempotencyKey: body.idempotency_key,
      runAt,
      retry: defaults.retry,
      timeoutMs: resolveJobTimeoutMs(body.type, body.payload, body.timeout_seconds, defaults.queueDefaultTimeoutSec),
    });

    const { job: result, deduplicated } = await insertJob(db, job);
    const { _id, ...data } = result as any;
    if (deduplicated) return res.status(200).json({ ...data, deduplicated: true });
    res.status(201).json(data);
  })
);

// ----------------------------------------------------------------------------
// POST /api/jobs/batch — create many jobs sharing one batch_id in one request
// ----------------------------------------------------------------------------
const batchJobSchema = z.object({
  queue_id: z.string().uuid(),
  jobs: z
    .array(
      z.object({
        type: z.string().min(1).max(100),
        payload: z.record(z.any()).default({}),
        priority: z.number().int().default(0),
        idempotency_key: z.string().max(255).optional(),
      })
    )
    .min(1)
    .max(1000),
});

router.post(
  '/batch',
  asyncHandler(async (req, res) => {
    const body = batchJobSchema.parse(req.body);
    await assertQueueAccess(req.user!.id, body.queue_id);

    const db = getDb();
    const defaults = await resolveQueueDefaults(db, body.queue_id);
    const batchId = uuidv4();
    const now = new Date();
    const jobs = body.jobs.map((j) =>
      buildJobDoc({
        queueId: body.queue_id,
        type: j.type,
        payload: j.payload,
        priority: j.priority,
        idempotencyKey: j.idempotency_key,
        runAt: now,
        retry: defaults.retry,
        timeoutMs: resolveJobTimeoutMs(j.type, j.payload, undefined, defaults.queueDefaultTimeoutSec),
        batchId,
      })
    );

    const results = await insertJobs(db, jobs);
    const rows = results.map(({ job, deduplicated }) => {
      const { _id, ...j } = job as any;
      return { ...j, deduplicated };
    });
    // Nothing new was created when every row was a duplicate, so 200 rather than 201 (as for a single job).
    const status = results.every((r) => r.deduplicated) ? 200 : 201;
    res.status(status).json({ batch_id: batchId, count: rows.length, jobs: rows });
  })
);

// ----------------------------------------------------------------------------
// POST /api/jobs/recurring — create a cron-based scheduled_jobs template
// ----------------------------------------------------------------------------
const recurringSchema = z.object({
  queue_id: z.string().uuid(),
  name: z.string().min(1).max(255),
  cron_expression: z.string().min(1),
  timezone: z.string().min(1).default('UTC'),
  priority: z.number().int().optional(),
  retry: z
    .object({
      strategy: z.enum(['fixed', 'linear', 'exponential']),
      base_delay_seconds: z.number().int().min(0),
      max_delay_seconds: z.number().int().min(0),
      max_attempts: z.number().int().min(1).max(100),
    })
    .optional(),
  job_type: z.string().min(1).max(100),
  payload: z.record(z.any()).default({}),
});

router.post(
  '/recurring',
  asyncHandler(async (req, res) => {
    const body = recurringSchema.parse(req.body);
    await assertQueueAccess(req.user!.id, body.queue_id);

    const check = validateCron(body.cron_expression, body.timezone);
    if (!check.ok) throw new ApiError(400, check.error);
    const nextRun = nextTick(body.cron_expression, body.timezone, new Date());

    const db = getDb();
    const scheduledJob = {
      id: uuidv4(),
      queue_id: body.queue_id,
      name: body.name,
      cron_expression: body.cron_expression,
      timezone: body.timezone,
      job_type: body.job_type,
      payload: body.payload,
      ...(body.priority !== undefined && { priority: body.priority }),
      ...(body.retry && { retry: body.retry }),
      is_active: true,
      last_run_at: null,
      next_run_at: nextRun,
      created_at: new Date(),
    };

    await db.collection('scheduled_jobs').insertOne(scheduledJob);
    const { _id, ...data } = scheduledJob as any;
    res.status(201).json(data);
  })
);

// GET /api/jobs/recurring?queue_id=...
router.get(
  '/recurring',
  asyncHandler(async (req, res) => {
    const queueId = req.query.queue_id as string;
    if (!queueId) throw new ApiError(400, 'queue_id query param is required');
    await assertQueueAccess(req.user!.id, queueId);

    const db = getDb();
    const results = await db
      .collection('scheduled_jobs')
      .find({ queue_id: queueId })
      .sort({ created_at: -1 })
      .toArray();

    res.json({ data: results.map(({ _id, ...r }) => r) });
  })
);

// PATCH /api/jobs/recurring/:id — pause/resume a recurring template
router.patch(
  '/recurring/:id',
  asyncHandler(async (req, res) => {
    const schema = z.object({ is_active: z.boolean() });
    const body = schema.parse(req.body);

    const db = getDb();
    const existing = await db.collection('scheduled_jobs').findOne({ id: req.params.id });
    if (!existing) throw new ApiError(404, 'Scheduled job not found');
    await assertQueueAccess(req.user!.id, existing.queue_id as string);

    const result = await db
      .collection('scheduled_jobs')
      .findOneAndUpdate(
        { id: req.params.id },
        { $set: { is_active: body.is_active } },
        { returnDocument: 'after' }
      );

    if (!result) throw new ApiError(404, 'Scheduled job not found');
    const { _id, ...data } = result as any;
    res.json(data);
  })
);

// ----------------------------------------------------------------------------
// GET /api/jobs — list with filtering + pagination
// ----------------------------------------------------------------------------
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const queueId = req.query.queue_id as string | undefined;
    if (!queueId) throw new ApiError(400, 'queue_id query param is required');
    await assertQueueAccess(req.user!.id, queueId);

    const status = req.query.status as string | undefined;
    const { page, limit, offset: skip } = getPageParams(req);

    const db = getDb();
    const filter: Record<string, any> = { queue_id: queueId };
    if (status) filter.status = status;

    const [total, docs] = await Promise.all([
      db.collection('jobs').countDocuments(filter),
      db.collection('jobs').find(filter).sort({ created_at: -1 }).skip(skip).limit(limit).toArray(),
    ]);

    res.json(paginatedResponse(docs.map(({ _id, ...d }) => d), total, { page, limit, offset: skip }));
  })
);

// GET /api/jobs/:id — full detail: job + executions + logs
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    await assertJobAccess(req.user!.id, req.params.id);

    const db = getDb();
    const job = await db.collection('jobs').findOne({ id: req.params.id });
    if (!job) throw new ApiError(404, 'Job not found');

    const [executions, logs] = await Promise.all([
      db.collection('job_executions').find({ job_id: req.params.id }).sort({ attempt_number: 1 }).toArray(),
      db.collection('job_logs').find({ job_id: req.params.id }).sort({ created_at: 1 }).toArray(),
    ]);

    const { _id, ...jobData } = job as any;
    res.json({
      ...jobData,
      executions: executions.map(({ _id: _e, ...e }) => e),
      logs: logs.map(({ _id: _l, ...l }) => l),
    });
  })
);

// POST /api/jobs/:id/retry — manually requeue a failed / dead-lettered job
router.post(
  '/:id/retry',
  asyncHandler(async (req, res) => {
    await assertJobAccess(req.user!.id, req.params.id);

    const db = getDb();
    const job = await db.collection('jobs').findOne({ id: req.params.id });
    if (!job) throw new ApiError(404, 'Job not found');
    if (!['failed', 'dead_letter', 'cancelled'].includes(job.status as string)) {
      throw new ApiError(400, `Cannot retry a job in status '${job.status}'`);
    }

    const result = await db.collection('jobs').findOneAndUpdate(
      { id: req.params.id },
      {
        $set: {
          status: 'queued',
          run_at: new Date(),
          claimed_by: null,
          claimed_at: null,
          error: null,
          attempt_count: 0,
          updated_at: new Date(),
        },
      },
      { returnDocument: 'after' }
    );

    if (!result) throw new ApiError(404, 'Job not found');

    // Remove the DLQ entry so the dead letter page stays clean after retry
    await db.collection('dead_letter_entries').deleteOne({ original_job_id: req.params.id });

    const { _id, ...data } = result as any;
    res.json(data);
  })
);

// POST /api/jobs/:id/cancel — cancel a scheduled, queued, retrying or running job
router.post(
  '/:id/cancel',
  asyncHandler(async (req, res) => {
    await assertJobAccess(req.user!.id, req.params.id);

    const db = getDb();
    let outcome: 'cancelled' | 'not_cancellable';
    try {
      outcome = await cancelJob(db, req.params.id);
    } catch (err) {
      if (err instanceof CancelContentionError) {
        throw new ApiError(409, 'Job is changing state, retry');
      }
      throw err;
    }
    const result = await db.collection('jobs').findOne({ id: req.params.id });
    if (outcome !== 'cancelled') {
      throw new ApiError(409, `Job cannot be cancelled in status ${result?.status ?? 'unknown'}`);
    }
    const { _id, ...data } = result as any;
    res.json(data);
  })
);

export default router;
