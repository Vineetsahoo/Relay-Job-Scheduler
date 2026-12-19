import { Router } from 'express';
import { requireApiKey } from '../../middleware/apiKeyAuth';
import { rateLimitPerKey, RateLimitOptions } from '../../middleware/rateLimit';
import { createJobsRouter } from './jobs';
import { createSchedulesRouter } from './schedules';

/**
 * The public /v1 API, mounted by createApp ahead of the dashboard stack (spec G4, S5, S10).
 *
 * Order matters. Authentication and the per-key rate limit run before any body is parsed, so an
 * unauthenticated caller cannot make the server buffer a 5 MB body. Each route then brings its
 * own express.json limit (300 KB for one job or schedule, 5 MB for a batch). Responses are
 * `Cache-Control: no-store`. Errors, including the 413 from the JSON parser, fall through to
 * the app's errorHandler so every failure has the same `{ error }` shape. CORS is not enabled:
 * /v1 is for servers, not browsers.
 */
export function createV1Router(limitPerSec: number, rateOpts: RateLimitOptions = {}): Router {
  const router = Router();
  router.use(requireApiKey, rateLimitPerKey(limitPerSec, rateOpts));
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  router.use(createJobsRouter());
  router.use('/schedules', createSchedulesRouter());
  return router;
}
