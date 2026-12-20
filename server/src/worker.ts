import dotenv from 'dotenv';
import { connectDb, closeDb } from './db/client';
import { loadConfigOrExit } from './config';
import { RelayWorker } from './core/runner';
import { startWorkerMetricsServer, WorkerMetricsServer } from './core/metricsServer';

dotenv.config();
const cfg = loadConfigOrExit();

async function main() {
  const db = await connectDb();
  const worker = new RelayWorker(db, {
    name: cfg.workerName,
    concurrency: cfg.concurrency,
    pollIntervalMs: cfg.pollIntervalMs,
    heartbeatIntervalMs: cfg.heartbeatIntervalMs,
  });
  await worker.start();
  let metricsServer: WorkerMetricsServer | undefined;
  try {
    metricsServer = await startWorkerMetricsServer(db, {
      port: cfg.workerMetricsPort,
      token: cfg.metricsToken,
      isRunning: () => worker.isRunning,
    });
    console.log(`[worker] metrics and health on port ${metricsServer.port}`);
  } catch (err) {
    // Observability must not stop job processing; the orchestrator sees the missing /health.
    console.error('[worker] could not start metrics server', err);
  }
  let shuttingDown = false;
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`[worker] received ${sig}, draining (${worker.activeCount} active job(s))...`);
      worker
        .stop()
        .then(() => metricsServer?.close())
        .then(() => closeDb())
        .then(() => process.exit(0));
    });
  }
}

main().catch((err) => {
  console.error('[worker] fatal startup error', err);
  process.exit(1);
});
