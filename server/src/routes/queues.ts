import { Router } from 'express';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/client';
import { asyncHandler, ApiError } from '../middleware/errors';
import { assertProjectAccess } from './projects';
import { requiredQueryString } from '../utils/query';
import { DEFAULT_TIMEOUT_MS } from '../core/constants';

/** Upper bound of a queue's concurrency: one queue cannot be set to starve the others of a worker. */
export const MAX_CONCURRENCY_LIMIT = 100;

const router = Router();

/** Throws 403 unless the user can access the project that owns this queue. */
async function assertQueueAccess(userId: string, queueId: string): Promise<string> {
  const db = getDb();
  const queue = await db.collection('queues').findOne({ id: queueId });
  if (!queue) throw new ApiError(403, 'No access to this queue');
  await assertProjectAccess(userId, queue.project_id as string);
  return queue.project_id as string;
}

/** Spec 6.10: integers only, and no keys beyond these two. */
const rateLimitSchema = z
  .object({
    max: z.number().int().min(1).max(10000),
    per_seconds: z.number().int().min(1).max(3600),
  })
  .strict();
const defaultTimeoutSchema = z.number().int().min(1).max(900);

const createQueueSchema = z.object({
  project_id: z.string().uuid(),
  name: z.string().min(1).max(255),
  priority: z.number().int().min(-100).max(100).default(0),
  concurrency_limit: z.number().int().min(1).max(MAX_CONCURRENCY_LIMIT).default(5),
  rate_limit: rateLimitSchema.nullable().default(null),
  default_timeout_seconds: defaultTimeoutSchema.default(DEFAULT_TIMEOUT_MS / 1000),
  retry_policy: z
    .object({
      strategy: z.enum(['fixed', 'linear', 'exponential']),
      base_delay_seconds: z.number().int().min(1).default(10),
      max_delay_seconds: z.number().int().min(1).default(3600),
      max_attempts: z.number().int().min(0).default(5),
    })
    .optional(),
});

// POST /api/queues — creates a queue, optionally with an inline retry policy
router.post(
  '/',
  asyncHandler(async (req, res) => {
    const body = createQueueSchema.parse(req.body);
    await assertProjectAccess(req.user!.id, body.project_id);

    const db = getDb();
    const now = new Date();

    let retryPolicyId: string | null = null;
    if (body.retry_policy) {
      const rp = body.retry_policy;
      const policy = {
        id: uuidv4(),
        name: `${body.name}-policy`,
        strategy: rp.strategy,
        base_delay_seconds: rp.base_delay_seconds,
        max_delay_seconds: rp.max_delay_seconds,
        max_attempts: rp.max_attempts,
        created_at: now,
      };
      await db.collection('retry_policies').insertOne(policy);
      retryPolicyId = policy.id;
    }

    const queue = {
      id: uuidv4(),
      project_id: body.project_id,
      name: body.name,
      priority: body.priority,
      concurrency_limit: body.concurrency_limit,
      is_paused: false,
      rate_limit: body.rate_limit,
      default_timeout_seconds: body.default_timeout_seconds,
      retry_policy_id: retryPolicyId,
      created_at: now,
    };

    await db.collection('queues').insertOne(queue);

    // Attach retry policy fields inline if present
    const retryPolicy = retryPolicyId
      ? await db.collection('retry_policies').findOne({ id: retryPolicyId })
      : null;

    const { _id, ...queueData } = queue as any;
    res.status(201).json({
      ...queueData,
      ...(retryPolicy
        ? {
            strategy: retryPolicy.strategy,
            base_delay_seconds: retryPolicy.base_delay_seconds,
            max_delay_seconds: retryPolicy.max_delay_seconds,
            max_attempts: retryPolicy.max_attempts,
          }
        : {}),
    });
  })
);

// GET /api/queues?project_id=...
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const projectId = requiredQueryString(req, 'project_id');
    await assertProjectAccess(req.user!.id, projectId);

    const db = getDb();
    const queues = await db
      .collection('queues')
      .find({ project_id: projectId })
      .sort({ priority: -1, created_at: 1 })
      .toArray();

    // Per-queue job stats in one aggregate over the (queue_id, status) index, and the retry
    // policies in one query, instead of five lookups per queue.
    const queueIds = queues.map((q) => q.id as string);
    const counted = await db
      .collection('jobs')
      .aggregate([
        { $match: { queue_id: { $in: queueIds }, status: { $in: ['queued', 'retrying', 'claimed', 'running', 'completed', 'dead_letter'] } } },
        { $group: { _id: { q: '$queue_id', s: '$status' }, n: { $sum: 1 } } },
      ])
      .toArray();
    const counts = new Map<string, number>();
    for (const c of counted) counts.set(`${c._id.q}|${c._id.s}`, c.n as number);
    const countOf = (qid: string, ...statuses: string[]) => statuses.reduce((sum, st) => sum + (counts.get(`${qid}|${st}`) ?? 0), 0);

    const policyIds = [...new Set(queues.map((q) => q.retry_policy_id).filter(Boolean))] as string[];
    const policies = policyIds.length
      ? await db.collection('retry_policies').find({ id: { $in: policyIds } }).toArray()
      : [];
    const policyById = new Map(policies.map((p) => [p.id as string, p]));

    const data = queues.map((q) => {
      const retryPolicy = q.retry_policy_id ? policyById.get(q.retry_policy_id as string) : undefined;
      const { _id, ...queueData } = q as any;
      return {
        ...queueData,
        ...(retryPolicy
          ? {
              strategy: retryPolicy.strategy,
              base_delay_seconds: retryPolicy.base_delay_seconds,
              max_delay_seconds: retryPolicy.max_delay_seconds,
              max_attempts: retryPolicy.max_attempts,
            }
          : {}),
        queued_count: countOf(q.id as string, 'queued', 'retrying'),
        running_count: countOf(q.id as string, 'claimed', 'running'),
        completed_count: countOf(q.id as string, 'completed'),
        dead_letter_count: countOf(q.id as string, 'dead_letter'),
      };
    });

    res.json({ data });
  })
);

// GET /api/queues/:id — includes live stats
router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    await assertQueueAccess(req.user!.id, req.params.id);

    const db = getDb();
    const queue = await db.collection('queues').findOne({ id: req.params.id });
    if (!queue) throw new ApiError(404, 'Queue not found');

    const retryPolicy = queue.retry_policy_id
      ? await db.collection('retry_policies').findOne({ id: queue.retry_policy_id })
      : null;

    // Stats grouped by status
    const statsPipeline = await db
      .collection('jobs')
      .aggregate([
        { $match: { queue_id: req.params.id } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ])
      .toArray();

    const stats_by_status = statsPipeline.map((s) => ({ status: s._id, count: s.count }));

    const { _id, ...queueData } = queue as any;
    res.json({
      ...queueData,
      ...(retryPolicy
        ? {
            strategy: retryPolicy.strategy,
            base_delay_seconds: retryPolicy.base_delay_seconds,
            max_delay_seconds: retryPolicy.max_delay_seconds,
            max_attempts: retryPolicy.max_attempts,
          }
        : {}),
      stats_by_status,
    });
  })
);

const updateQueueSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  priority: z.number().int().min(-100).max(100).optional(),
  concurrency_limit: z.number().int().min(1).max(MAX_CONCURRENCY_LIMIT).optional(),
  is_paused: z.boolean().optional(),
  rate_limit: rateLimitSchema.nullable().optional(),
  default_timeout_seconds: defaultTimeoutSchema.optional(),
});

// PATCH /api/queues/:id — update config, or pause/resume
router.patch(
  '/:id',
  asyncHandler(async (req, res) => {
    await assertQueueAccess(req.user!.id, req.params.id);
    const body = updateQueueSchema.parse(req.body);

    const fields = Object.keys(body) as (keyof typeof body)[];
    if (fields.length === 0) throw new ApiError(400, 'No fields to update');

    const db = getDb();
    const updates: Record<string, any> = {};
    for (const f of fields) updates[f] = body[f];

    // Clearing the limit also drops the bucket, so setting one again starts full (6.10).
    // Changing a non-null limit keeps it: takeToken clamps tokens to the new max.
    const update: Record<string, any> = { $set: updates };
    if (body.rate_limit === null) update.$unset = { tokens: '', refilled_at: '', last_take_ok: '' };

    const result = await db
      .collection('queues')
      .findOneAndUpdate({ id: req.params.id }, update, { returnDocument: 'after' });

    if (!result) throw new ApiError(404, 'Queue not found');
    const { _id, ...data } = result as any;
    res.json(data);
  })
);

// DELETE /api/queues/:id
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    await assertQueueAccess(req.user!.id, req.params.id);
    const db = getDb();
    const id = req.params.id;
    // A running job still has a worker behind it; deleting its queue would orphan the slot and the attempt.
    if (await db.collection('jobs').findOne({ queue_id: id, status: 'running' }, { projection: { _id: 1 } })) {
      throw new ApiError(409, 'Queue has running jobs; cancel them or wait for them to finish before deleting it');
    }
    // Queue first, so nothing can be claimed or materialized for it any more, then its dependents:
    // cron templates (they would otherwise keep creating jobs for a queue that no longer exists),
    // slot reservations and the reconcile audit.
    await db.collection('queues').deleteOne({ id });
    await db.collection('scheduled_jobs').deleteMany({ queue_id: id });
    await db.collection('queue_slot_reservations').deleteMany({ queue_id: id });
    await db.collection('slot_audits').deleteOne({ _id: id as any });
    res.status(204).send();
  })
);

export { assertQueueAccess };
export default router;
