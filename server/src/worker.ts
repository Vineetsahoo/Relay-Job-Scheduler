import dotenv from 'dotenv';
import { connectDb, closeDb } from './db/client';
import { loadConfigOrExit } from './config';
import { RelayWorker } from './core/runner';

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
  let shuttingDown = false;
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`[worker] received ${sig}, draining (${worker.activeCount} active job(s))...`);
      worker
        .stop()
        .then(() => closeDb())
        .then(() => process.exit(0));
    });
  }
}

main().catch((err) => {
  console.error('[worker] fatal startup error', err);
  process.exit(1);
});
