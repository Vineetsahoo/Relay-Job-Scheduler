/**
 * The worker's own HTTP surface: /metrics and /health on WORKER_METRICS_PORT (spec 7).
 *
 * Invariants:
 *   - It binds 0.0.0.0 by default (a container's orchestrator must reach it), so access
 *     control lives in the handler: Bearer METRICS_TOKEN when set, loopback peers only
 *     otherwise (same rule as the API, see metrics.ts). /health is a bare liveness answer
 *     that reveals nothing but ok/unavailable, so it is not gated.
 *   - Worker scope serves process-local counters only; it never queries Mongo for gauges.
 *   - /health is 200 only while the worker is running (started, not stopping) AND Mongo
 *     answers a ping within the probe timeout; 503 otherwise, with no detail in the body.
 *   - Port 0 picks a free port (tests); close() stops accepting and ends idle connections.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import type { Db } from 'mongodb';
import { metricsHandler } from './metrics';
import { safeError } from './jobLog';

const PROBE_TIMEOUT_MS = 2000;

export interface WorkerMetricsServer {
  port: number;
  close(): Promise<void>;
}

export interface WorkerMetricsOptions {
  port: number;
  host?: string;
  token?: string;
  isRunning: () => boolean;
}

async function ping(db: Db): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      db.command({ ping: 1 }),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error('probe timed out')), PROBE_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function startWorkerMetricsServer(db: Db, opts: WorkerMetricsOptions): Promise<WorkerMetricsServer> {
  const handleMetrics = metricsHandler('worker', { token: opts.token });
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === '/metrics') {
      void handleMetrics(req, res);
    } else if (req.method === 'GET' && path === '/health') {
      void (async () => {
        const ok = opts.isRunning() && (await ping(db));
        res.statusCode = ok ? 200 : 503;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: ok ? 'ok' : 'unavailable' }));
      })();
    } else {
      res.statusCode = 404;
      res.end('not found');
    }
  });
  return new Promise((resolve, reject) => {
    // Permanent listener: a late server error (after listen) is logged, never an uncaught 'error'
    // event that would crash the worker. Before listen succeeds it also rejects the start.
    let listening = false;
    server.on('error', (err) => {
      console.error(JSON.stringify({ level: 'error', event: 'metrics_server_error', error: safeError(err) }));
      if (!listening) reject(err);
    });
    server.listen(opts.port, opts.host ?? '0.0.0.0', () => {
      listening = true;
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r());
            server.closeIdleConnections();
          }),
      });
    });
  });
}
