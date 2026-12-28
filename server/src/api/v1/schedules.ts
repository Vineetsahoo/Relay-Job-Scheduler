import express, { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../../db/client';
import { asyncHandler, ApiError } from '../../middleware/errors';
import { retrySchema } from '../../core/jobRequest';
import { assertTemplateCapacity, buildScheduleDoc, buildSchedulePatch } from '../../core/schedules';
import { toPublicScheduledJob } from '../../security/publicShapes';
import { findProjectQueue, findProjectSchedule } from './scope';

/**
 * Cron templates under /v1/schedules: create, list, patch, delete (spec S5, R9).
 *
 * Invariants: (1) A template is reachable only through a queue of the key's project: `queue` is
 * resolved by { project_id, name } on create, and an id through its queue on get/patch/delete;
 * anything else is a 404 `Not found`. (2) PATCH is strict: `queue_id` and `queue` (and any unknown
 * key) are a 400, because a template never moves between queues; delete and recreate instead.
 * (3) Cron and timezone are validated by core/schedules.ts on create and on patch, and
 * `next_run_at` is recomputed when either changes, so the scheduler never meets a template that
 * errors on every pass. (4) The payload takes the same path as a job's: http headers are stored
 * only as `payload.headers_enc` and responses are redacted. Bodies are limited to 300 KB.
 */

const BODY_LIMIT = '300kb';

const createSchema = z.object({
  queue: z.string().min(1),
  name: z.string().min(1).max(255),
  cron: z.string().min(1).max(128),
  timezone: z.string().min(1).max(64).default('UTC'),
  type: z.string().min(1).max(100),
  payload: z.record(z.any()).default({}),
  priority: z.number().int().optional(),
  retry: retrySchema.optional(),
});

// Strict on purpose: `queue_id` and `queue` are rejected with 400, because a template never moves
// between queues (delete it and create a new one).
const patchSchema = z
  .object({
    name: z.string().min(1).max(255),
    cron: z.string().min(1).max(128),
    timezone: z.string().min(1).max(64),
    type: z.string().min(1).max(100),
    payload: z.record(z.any()),
    priority: z.number().int(),
    retry: retrySchema,
    is_active: z.boolean(),
  })
  .partial()
  .strict();

/** The /v1 field names (`cron`, `type`, `queue`) over the stored template. */
function view(t: Record<string, any>, queueName: string) {
  const p = toPublicScheduledJob(t);
  return {
    id: p.id,
    queue_id: p.queue_id,
    queue: queueName,
    name: p.name,
    cron: p.cron_expression,
    timezone: p.timezone || 'UTC',
    type: p.job_type,
    payload: p.payload,
    priority: p.priority,
    retry: p.retry,
    is_active: p.is_active,
    last_run_at: p.last_run_at,
    next_run_at: p.next_run_at,
    created_at: p.created_at,
  };
}

export function createSchedulesRouter(): Router {
  const router = Router();
  const json = express.json({ limit: BODY_LIMIT, inflate: false });

  router.post(
    '/',
    json,
    asyncHandler(async (req, res) => {
      const db = getDb();
      const body = createSchema.parse(req.body);
      const queue = await findProjectQueue(db, req.project!.id, body.queue);
      await assertTemplateCapacity(db, queue.id);
      const doc = buildScheduleDoc({
        queueId: queue.id,
        name: body.name,
        cron: body.cron,
        timezone: body.timezone,
        type: body.type,
        payload: body.payload,
        priority: body.priority,
        retry: body.retry,
      });
      await db.collection('scheduled_jobs').insertOne(doc as any);
      res.status(201).json(view(doc as any, queue.name));
    })
  );

  router.get(
    '/',
    asyncHandler(async (req, res) => {
      const db = getDb();
      const queues = await db.collection('queues').find({ project_id: req.project!.id }).toArray();
      const names = new Map(queues.map((q) => [q.id as string, q.name as string]));
      const templates = await db
        .collection('scheduled_jobs')
        .find({ queue_id: { $in: [...names.keys()] } })
        .sort({ created_at: -1 })
        .limit(1000)
        .toArray();
      res.json({ data: templates.map((t) => view(t, names.get(t.queue_id as string) ?? '')) });
    })
  );

  router.patch(
    '/:id',
    json,
    asyncHandler(async (req, res) => {
      const db = getDb();
      const patch = patchSchema.parse(req.body);
      const { schedule, queue } = await findProjectSchedule(db, req.project!.id, req.params.id);
      if (patch.is_active && !schedule.is_active) await assertTemplateCapacity(db, schedule.queue_id as string);
      const set = buildSchedulePatch(schedule, patch);
      if (Object.keys(set).length === 0) throw new ApiError(400, 'No fields to update');
      const updated = await db
        .collection('scheduled_jobs')
        .findOneAndUpdate({ id: schedule.id }, { $set: set }, { returnDocument: 'after' });
      if (!updated) throw new ApiError(404, 'Not found');
      res.json(view(updated, queue.name));
    })
  );

  router.delete(
    '/:id',
    asyncHandler(async (req, res) => {
      const db = getDb();
      const { schedule } = await findProjectSchedule(db, req.project!.id, req.params.id);
      await db.collection('scheduled_jobs').deleteOne({ id: schedule.id });
      res.status(204).send();
    })
  );

  return router;
}
