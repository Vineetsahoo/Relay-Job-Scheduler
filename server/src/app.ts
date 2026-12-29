import express, { Express, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';

import { createAuthRouter } from './routes/auth';
import projectRoutes from './routes/projects';
import queueRoutes from './routes/queues';
import jobRoutes from './routes/jobs';
import workerRoutes from './routes/workers';
import deadLetterRoutes from './routes/deadLetter';
import dashboardRoutes from './routes/dashboard';
import { requireAuth } from './middleware/auth';
import { errorHandler } from './middleware/errors';
import { createEmailRateLimiter, createIpRateLimiter, createRateLimiter } from './middleware/ipRateLimit';
import { getDb } from './db/client';
import { assertSchemaVersion, SCHEMA_VERSION } from './db/migrations';
import { createV1Router } from './api/v1';
import { config, Config } from './config';
import { metricsHandler } from './core/metrics';

/**
 * The API application, built without listening (spec S10), so tests drive it with supertest
 * and index.ts only has to connect, check the schema and listen.
 *
 * Order matters: helmet and request logging first, then the unauthenticated probes
 * (/health, /ready), then the machine-facing mounts (/metrics, /v1) which bring their own
 * body parsers and auth, and last the dashboard API under /api with CORS limited to
 * DASHBOARD_ORIGIN, a 1 MB JSON limit, `Cache-Control: no-store` (responses are per user,
 * and some carry a credential shown once), and requireAuth on everything but /api/auth.
 * The 404 and error handlers close the stack.
 */

export type AppConfig = Pick<Config, 'dashboardOrigin' | 'trustProxy' | 'allowRegistration'> &
  Partial<Pick<Config, 'v1RateLimitPerSec' | 'metricsToken'>> & {
    /** Test seam: fixes the clock of the /v1 rate limit (ms). */
    v1Now?: () => number;
  };

const AUTH_ATTEMPTS_PER_MINUTE = 10;

// A probe must answer before the orchestrator's own timeout. With Mongo unreachable the driver
// would otherwise wait out its 30 s server selection, so every probe is bounded.
export const PROBE_TIMEOUT_MS = 2000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('probe timed out')), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** 200 when Mongo answers a ping within PROBE_TIMEOUT_MS, 503 otherwise. The body never says why. */
async function health(_req: Request, res: Response) {
  try {
    await withTimeout(getDb().command({ ping: 1 }), PROBE_TIMEOUT_MS);
    res.json({ status: 'ok', time: new Date().toISOString() });
  } catch {
    res.status(503).json({ status: 'unavailable' });
  }
}

/** 200 only when Mongo answers and the schema is migrated to this build's version. */
async function ready(_req: Request, res: Response) {
  try {
    const db = getDb();
    await withTimeout(db.command({ ping: 1 }).then(() => assertSchemaVersion(db)), PROBE_TIMEOUT_MS);
    res.json({ status: 'ready', schema_version: SCHEMA_VERSION });
  } catch {
    res.status(503).json({ status: 'not_ready' });
  }
}

export function createApp(cfg: AppConfig = config): Express {
  const app = express();
  // Off unless TRUST_PROXY says so: otherwise a client could send its own X-Forwarded-For
  // and choose which rate-limit bucket it lands in.
  app.set('trust proxy', cfg.trustProxy);
  // "simple" (node querystring) never builds nested objects, so `?id[$ne]=x` cannot become a Mongo
  // operator; utils/query.ts is the second layer.
  app.set('query parser', 'simple');
  app.use(helmet());

  // Simple structured request logging
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      console.log(
        JSON.stringify({
          method: req.method,
          path: req.path,
          status: res.statusCode,
          duration_ms: Date.now() - start,
        })
      );
    });
    next();
  });

  app.get('/health', health);
  app.get('/ready', ready);

  // Bearer METRICS_TOKEN when set, loopback peers only otherwise (never X-Forwarded-For).
  app.get('/metrics', metricsHandler('api', { token: cfg.metricsToken }));
  // Before the /api stack: /v1 has its own body limits (300 KB single job, 5 MB batch) and
  // API-key auth, not cors/JWT.
  app.use('/v1', createV1Router(cfg.v1RateLimitPerSec ?? config.v1RateLimitPerSec, { now: cfg.v1Now }));

  // Origin is matched exactly. With a plain string `cors` would send the configured origin back to
  // every caller; the function form sends no Access-Control-Allow-Origin at all to other origins.
  app.use(
    '/api',
    // credentials: the dashboard may be served from another port in development and still send its cookie.
    cors({ origin: (origin, cb) => cb(null, origin === cfg.dashboardOrigin), credentials: true }),
    express.json({ limit: '1mb', inflate: false }),
    (_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    }
  );

  const authRouter = createAuthRouter({
    allowRegistration: cfg.allowRegistration,
    // Separate buckets: failed logins must not use up registrations, and the reverse.
    // Per IP, and per account so one email cannot be hammered from many addresses. (Cost: someone
    // can burn an account's budget for a minute; the login stays available after the window.)
    loginLimiter: [
      createIpRateLimiter({ max: AUTH_ATTEMPTS_PER_MINUTE, windowMs: 60_000 }),
      createEmailRateLimiter({ max: AUTH_ATTEMPTS_PER_MINUTE, windowMs: 60_000 }),
    ],
    registerLimiter: createIpRateLimiter({ max: AUTH_ATTEMPTS_PER_MINUTE, windowMs: 60_000 }),
    passwordLimiter: createRateLimiter({ max: AUTH_ATTEMPTS_PER_MINUTE, windowMs: 60_000, key: (req) => req.user?.id }),
  });
  app.use('/api/auth', authRouter);
  app.use('/api', requireAuth, projectRoutes);
  app.use('/api/queues', requireAuth, queueRoutes);
  app.use('/api/jobs', requireAuth, jobRoutes);
  app.use('/api/workers', requireAuth, workerRoutes);
  app.use('/api/dead-letter', requireAuth, deadLetterRoutes);
  app.use('/api/dashboard', requireAuth, dashboardRoutes);

  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use(errorHandler);
  return app;
}
