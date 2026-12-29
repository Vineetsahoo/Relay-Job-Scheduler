import { Router } from 'express';
import { getDb } from '../db/client';
import { asyncHandler } from '../middleware/errors';
import { assertProjectAccess } from './projects';
import { requiredQueryString } from '../utils/query';

const router = Router();

// GET /api/dashboard/summary?project_id=...
router.get(
  '/summary',
  asyncHandler(async (req, res) => {
    const projectId = requiredQueryString(req, 'project_id');
    await assertProjectAccess(req.user!.id, projectId);

    const db = getDb();

    // Get all queue IDs for this project
    const queues = await db.collection('queues').find({ project_id: projectId }, { projection: { id: 1 } }).toArray();
    const queueIds = queues.map((q) => q.id as string);

    // Job counts grouped by status
    const jobCountsPipeline = await db
      .collection('jobs')
      .aggregate([
        { $match: { queue_id: { $in: queueIds } } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ])
      .toArray();

    const jobs_by_status = jobCountsPipeline.map((r) => ({ status: r._id, count: r.count }));

    const staleThreshold = new Date(Date.now() - 15_000);

    const [queueCount, activeWorkerCount] = await Promise.all([
      db.collection('queues').countDocuments({ project_id: projectId }),
      db.collection('workers').countDocuments({
        status: 'online',
        last_heartbeat_at: { $gt: staleThreshold },
      }),
    ]);

    res.json({
      jobs_by_status,
      queue_count: queueCount,
      active_worker_count: activeWorkerCount,
    });
  })
);

// GET /api/dashboard/throughput?project_id=...&hours=24
// Completed/failed job counts bucketed by hour.
router.get(
  '/throughput',
  asyncHandler(async (req, res) => {
    const projectId = requiredQueryString(req, 'project_id');
    await assertProjectAccess(req.user!.id, projectId);

    const hours = Math.min(168, Math.max(1, parseInt(String(req.query.hours ?? '24'), 10) || 24));

    const db = getDb();
    const queues = await db.collection('queues').find({ project_id: projectId }, { projection: { id: 1 } }).toArray();
    const queueIds = queues.map((q) => q.id as string);

    const since = new Date(Date.now() - hours * 3600 * 1000);

    const pipeline = await db
      .collection('jobs')
      .aggregate([
        {
          $match: {
            queue_id: { $in: queueIds },
            completed_at: { $ne: null, $gt: since },
          },
        },
        {
          $group: {
            _id: {
              $dateTrunc: { date: '$completed_at', unit: 'hour' },
            },
            completed: {
              $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] },
            },
            failed: {
              $sum: {
                $cond: [{ $in: ['$status', ['failed', 'dead_letter']] }, 1, 0],
              },
            },
          },
        },
        { $sort: { _id: 1 } },
      ])
      .toArray();

    const data = pipeline.map((r) => ({
      bucket: r._id,
      completed: r.completed,
      failed: r.failed,
    }));

    res.json({ data });
  })
);

const RECENT_LIMIT = 8;

// GET /api/dashboard/recent?project_id=...
// The newest jobs across the project's queues. Each queue is read through its {queue_id, created_at}
// index and capped, so the cost depends on the number of queues, not on the number of jobs.
router.get(
  '/recent',
  asyncHandler(async (req, res) => {
    const projectId = requiredQueryString(req, 'project_id');
    await assertProjectAccess(req.user!.id, projectId);

    const db = getDb();
    const queues = await db.collection('queues').find({ project_id: projectId }, { projection: { id: 1, name: 1 } }).toArray();
    const perQueue = await Promise.all(
      queues.map(async (q) => {
        const jobs = await db
          .collection('jobs')
          .find(
            { queue_id: q.id },
            { projection: { id: 1, type: 1, status: 1, attempt_count: 1, max_attempts: 1, created_at: 1, started_at: 1, completed_at: 1 } }
          )
          .sort({ created_at: -1 })
          .limit(RECENT_LIMIT)
          .toArray();
        return jobs.map((j) => ({
          id: j.id as string,
          queue_id: q.id as string,
          queue_name: q.name as string,
          type: j.type as string,
          status: j.status as string,
          attempt_count: j.attempt_count as number,
          max_attempts: j.max_attempts as number,
          created_at: j.created_at as Date,
          started_at: (j.started_at ?? null) as Date | null,
          completed_at: (j.completed_at ?? null) as Date | null,
        }));
      })
    );
    const data = perQueue
      .flat()
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .slice(0, RECENT_LIMIT);
    res.json({ data });
  })
);

export default router;
