import { Request, Router } from 'express';
import { getDb } from '../db/client';
import { asyncHandler, ApiError } from '../middleware/errors';
import { assertQueueAccess } from './queues';
import { toPublicDeadLetterEntry } from '../security/publicShapes';
import { requiredQueryString } from '../utils/query';

export const DEAD_LETTER_DEFAULT_LIMIT = 50;
export const DEAD_LETTER_MAX_LIMIT = 200;

/** ?page= (default 1) and ?limit= (default 50, max 200). */
export function deadLetterPage(req: Request): { page: number; limit: number; offset: number } {
  const int = (raw: unknown, def: number, min: number, max: number) => {
    const n = parseInt(String(raw ?? def), 10);
    return Math.min(max, Math.max(min, Number.isNaN(n) ? def : n));
  };
  const page = int(req.query.page, 1, 1, Number.MAX_SAFE_INTEGER);
  const limit = int(req.query.limit, DEAD_LETTER_DEFAULT_LIMIT, 1, DEAD_LETTER_MAX_LIMIT);
  return { page, limit, offset: (page - 1) * limit };
}

const router = Router();

// GET /api/dead-letter?queue_id=...
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const queueId = requiredQueryString(req, 'queue_id');
    await assertQueueAccess(req.user!.id, queueId);

    const db = getDb();
    const { page, limit, offset } = deadLetterPage(req);
    const [entries, total] = await Promise.all([
      db.collection('dead_letter_entries').find({ queue_id: queueId }).sort({ moved_at: -1 }).skip(offset).limit(limit).toArray(),
      db.collection('dead_letter_entries').countDocuments({ queue_id: queueId }),
    ]);

    // Attach the current status of the original job so the UI knows if it was already retried
    // (status will be 'queued'/'running'/'completed' etc.). One batched lookup for the page.
    const jobs = entries.length
      ? await db
          .collection('jobs')
          .find({ id: { $in: entries.map((e) => e.original_job_id) } }, { projection: { id: 1, status: 1 } })
          .toArray()
      : [];
    const statusById = new Map(jobs.map((j) => [j.id as string, j.status as string]));
    const enriched = entries.map((entry) => ({
      ...toPublicDeadLetterEntry(entry),
      current_job_status: statusById.get(entry.original_job_id as string) ?? 'unknown',
    }));

    res.json({ data: enriched, pagination: { page, limit, total, total_pages: Math.ceil(total / limit) } });
  })
);

// DELETE /api/dead-letter/:id — purge a single DLQ entry (no retry, just discard)
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const entry = await db.collection('dead_letter_entries').findOne({ id: req.params.id });
    if (!entry) throw new ApiError(404, 'Dead letter entry not found');

    await assertQueueAccess(req.user!.id, entry.queue_id as string);
    await db.collection('dead_letter_entries').deleteOne({ id: req.params.id });
    res.status(204).send();
  })
);

// DELETE /api/dead-letter?queue_id=... — purge ALL entries for a queue
router.delete(
  '/',
  asyncHandler(async (req, res) => {
    const queueId = requiredQueryString(req, 'queue_id');
    await assertQueueAccess(req.user!.id, queueId);

    const db = getDb();
    const result = await db.collection('dead_letter_entries').deleteMany({ queue_id: queueId });
    res.json({ deleted: result.deletedCount });
  })
);

export default router;
