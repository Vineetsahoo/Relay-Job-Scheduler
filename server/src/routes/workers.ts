import { Router } from 'express';
import { getDb } from '../db/client';
import { asyncHandler, ApiError } from '../middleware/errors';
import { ADMIN_ROLES, hasAnyOrgRole } from '../security/roles';
import { toPublicHeartbeat, toPublicWorker } from '../security/publicShapes';

const router = Router();

// Workers are install-wide (not owned by an organization), so these routes need owner or admin
// in at least one organization (spec S8). A plain member gets 403.
router.use(
  asyncHandler(async (req, _res, next) => {
    if (!(await hasAnyOrgRole(getDb(), req.user!.id, ADMIN_ROLES))) {
      throw new ApiError(403, 'Owner or admin role required');
    }
    next();
  })
);

// GET /api/workers — all workers, with an "is_stale" flag if no heartbeat in 15s
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const staleThreshold = new Date(Date.now() - 15_000);

    const workers = await db.collection('workers').find().sort({ last_heartbeat_at: -1 }).toArray();

    const data = workers.map((w) => toPublicWorker(w, (w.last_heartbeat_at as Date) < staleThreshold));

    res.json({ data });
  })
);

// GET /api/workers/:id/heartbeats — recent heartbeat history, for a sparkline
router.get(
  '/:id/heartbeats',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const heartbeats = await db
      .collection('worker_heartbeats')
      .find({ worker_id: req.params.id })
      .sort({ created_at: -1 })
      .limit(50)
      .toArray();

    res.json({ data: heartbeats.reverse().map(toPublicHeartbeat) });
  })
);

export default router;
