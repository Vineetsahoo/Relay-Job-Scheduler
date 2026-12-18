import express, { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../../db/client';
import { asyncHandler, ApiError } from '../../middleware/errors';
import { cancelJobOrThrow, createJob, createJobBatch, JobInput, retrySchema } from '../../core/jobRequest';
import { toPublicJob } from '../../security/publicShapes';
import { findProjectJob, findProjectQueue } from './scope';

/** Per-route body limits (spec S10): 300 KB for one job, 5 MB for a batch of at most 1000. */
const SINGLE_LIMIT = '300kb';
const BATCH_LIMIT = '5mb';
export const MAX_BATCH_ITEMS = 1000;

const jobSchema = z.object({
  type: z.string().min(1).max(100),
  payload: z.record(z.any()).default({}),
  priority: z.number().int().default(0),
  run_at: z.string().datetime().optional(),
  delay_seconds: z.number().int().min(0).optional(),
  idempotency_key: z.string().max(255).optional(),
  retry: retrySchema.optional(),
  timeout_seconds: z.number().min(1).max(900).optional(),
});

const batchSchema = z.object({ jobs: z.array(jobSchema).min(1).max(MAX_BATCH_ITEMS) });

function toInput(j: z.infer<typeof jobSchema>, idempotencyKey: string | undefined): JobInput {
  return {
    type: j.type,
    payload: j.payload,
    priority: j.priority,
    idempotencyKey,
    runAt: j.run_at,
    delaySeconds: j.delay_seconds,
    retry: j.retry,
    timeoutSeconds: j.timeout_seconds,
  };
}

/** The `Idempotency-Key` header is an alias for the body field; if both are sent they must agree. */
function headerKey(req: express.Request, bodyKey: string | undefined): string | undefined {
  const raw = req.header('Idempotency-Key')?.trim();
  if (!raw) return bodyKey;
  if (raw.length > 255) throw new ApiError(400, 'Idempotency-Key exceeds 255 characters');
  if (bodyKey !== undefined && bodyKey !== raw) throw new ApiError(400, 'Idempotency-Key header and idempotency_key differ');
  return raw;
}

export function createJobsRouter(): Router {
  const router = Router();

  router.post(
    '/queues/:queueName/jobs',
    express.json({ limit: SINGLE_LIMIT }),
    asyncHandler(async (req, res) => {
      const db = getDb();
      const queue = await findProjectQueue(db, req.project!.id, req.params.queueName);
      const body = jobSchema.parse(req.body);
      const { job, deduplicated } = await createJob(db, queue.id, toInput(body, headerKey(req, body.idempotency_key)));
      if (deduplicated) return res.status(200).json({ ...toPublicJob(job), deduplicated: true });
      res.status(201).json(toPublicJob(job));
    })
  );

  router.post(
    '/queues/:queueName/jobs/batch',
    express.json({ limit: BATCH_LIMIT }),
    asyncHandler(async (req, res) => {
      const db = getDb();
      const queue = await findProjectQueue(db, req.project!.id, req.params.queueName);
      const body = batchSchema.parse(req.body);
      const { batchId, results } = await createJobBatch(
        db,
        queue.id,
        body.jobs.map((j) => toInput(j, j.idempotency_key))
      );
      const rows = results.map(({ job, deduplicated }) => ({ ...toPublicJob(job), deduplicated }));
      const status = results.every((r) => r.deduplicated) ? 200 : 201;
      res.status(status).json({ batch_id: batchId, count: rows.length, jobs: rows });
    })
  );

  router.get(
    '/jobs/:id',
    asyncHandler(async (req, res) => {
      res.json(toPublicJob(await findProjectJob(getDb(), req.project!.id, req.params.id)));
    })
  );

  router.post(
    '/jobs/:id/cancel',
    asyncHandler(async (req, res) => {
      const db = getDb();
      await findProjectJob(db, req.project!.id, req.params.id);
      res.json(toPublicJob(await cancelJobOrThrow(db, req.params.id)));
    })
  );

  return router;
}
