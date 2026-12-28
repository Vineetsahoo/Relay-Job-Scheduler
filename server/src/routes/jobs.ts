import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/client';
import { asyncHandler, ApiError, assertBatchSize } from '../middleware/errors';
import { assertQueueAccess } from './queues';
import {
  createJob,
  createJobBatch,
  cancelJobOrThrow,
  retrySchema,
  runAtXorDelay,
  MAX_START_DELAY_SECONDS,
} from '../core/jobRequest';
import { assertTemplateCapacity, buildScheduleDoc } from '../core/schedules';
import {
  toPublicJob,
  toPublicExecution,
  toPublicJobLog,
  toPublicScheduledJob,
} from '../security/publicShapes';
import { getPageParams, paginatedResponse } from '../utils/pagination';
import { queryString, requiredQueryString } from '../utils/query';

const router = Router();

async function assertJobAccess(userId: string, jobId: string) {
  const db = getDb();
  const job = await db.collection('jobs').findOne({ id: jobId });
  if (!job) throw new ApiError(403, 'No access to this job');
  await assertQueueAccess(userId, job.queue_id as string);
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
const createJobSchema = z
  .object({
    ...baseJobFields,
    run_at: z.string().datetime().optional(),
    delay_seconds: z.number().int().min(0).max(MAX_START_DELAY_SECONDS).optional(),
  })
  .refine(runAtXorDelay.check, runAtXorDelay.message);

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const body = createJobSchema.parse(req.body);
    await assertQueueAccess(req.user!.id, body.queue_id);

    const { job, deduplicated } = await createJob(getDb(), body.queue_id, {
      type: body.type,
      payload: body.payload,
      priority: body.priority,
      idempotencyKey: body.idempotency_key,
      runAt: body.run_at,
      delaySeconds: body.delay_seconds,
      timeoutSeconds: body.timeout_seconds,
    });
    if (deduplicated) return res.status(200).json({ ...toPublicJob(job), deduplicated: true });
    res.status(201).json(toPublicJob(job));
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
    assertBatchSize(req.body);
    const body = batchJobSchema.parse(req.body);
    await assertQueueAccess(req.user!.id, body.queue_id);

    const { batchId, results } = await createJobBatch(
      getDb(),
      body.queue_id,
      body.jobs.map((j) => ({
        type: j.type,
        payload: j.payload,
        priority: j.priority,
        idempotencyKey: j.idempotency_key,
      }))
    );
    const rows = results.map(({ job, deduplicated }) => ({ ...toPublicJob(job), deduplicated }));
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
  cron_expression: z.string().min(1).max(128),
  timezone: z.string().min(1).max(64).default('UTC'),
  priority: z.number().int().optional(),
  retry: retrySchema.optional(),
  job_type: z.string().min(1).max(100),
  payload: z.record(z.any()).default({}),
});

router.post(
  '/recurring',
  asyncHandler(async (req, res) => {
    const body = recurringSchema.parse(req.body);
    await assertQueueAccess(req.user!.id, body.queue_id);
    await assertTemplateCapacity(getDb(), body.queue_id);

    const scheduledJob = buildScheduleDoc({
      queueId: body.queue_id,
      name: body.name,
      cron: body.cron_expression,
      timezone: body.timezone,
      type: body.job_type,
      payload: body.payload,
      priority: body.priority,
      retry: body.retry,
    });
    await getDb().collection('scheduled_jobs').insertOne(scheduledJob);
    res.status(201).json(toPublicScheduledJob(scheduledJob));
  })
);

// GET /api/jobs/recurring?queue_id=...
router.get(
  '/recurring',
  asyncHandler(async (req, res) => {
    const queueId = requiredQueryString(req, 'queue_id');
    await assertQueueAccess(req.user!.id, queueId);

    const db = getDb();
    const results = await db
      .collection('scheduled_jobs')
      .find({ queue_id: queueId })
      .sort({ created_at: -1 })
      .toArray();

    res.json({ data: results.map(toPublicScheduledJob) });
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
    if (body.is_active && !existing.is_active) await assertTemplateCapacity(db, existing.queue_id as string);

    const result = await db
      .collection('scheduled_jobs')
      .findOneAndUpdate(
        { id: req.params.id },
        { $set: { is_active: body.is_active } },
        { returnDocument: 'after' }
      );

    if (!result) throw new ApiError(404, 'Scheduled job not found');
    res.json(toPublicScheduledJob(result));
  })
);

// ----------------------------------------------------------------------------
// GET /api/jobs — list with filtering + pagination
// ----------------------------------------------------------------------------
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const queueId = requiredQueryString(req, 'queue_id');
    await assertQueueAccess(req.user!.id, queueId);

    const status = queryString(req, 'status');
    const { page, limit, offset: skip } = getPageParams(req);

    const db = getDb();
    const filter: Record<string, any> = { queue_id: queueId };
    if (status) filter.status = status;

    const [total, docs] = await Promise.all([
      db.collection('jobs').countDocuments(filter),
      db.collection('jobs').find(filter).sort({ created_at: -1 }).skip(skip).limit(limit).toArray(),
    ]);

    res.json(paginatedResponse(docs.map(toPublicJob), total, { page, limit, offset: skip }));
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

    res.json({
      ...toPublicJob(job),
      executions: executions.map(toPublicExecution),
      logs: logs.map(toPublicJobLog),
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

    res.json(toPublicJob(result));
  })
);

// POST /api/jobs/:id/cancel — cancel a scheduled, queued, retrying or running job
router.post(
  '/:id/cancel',
  asyncHandler(async (req, res) => {
    await assertJobAccess(req.user!.id, req.params.id);

    res.json(toPublicJob(await cancelJobOrThrow(getDb(), req.params.id)));
  })
);

export default router;
