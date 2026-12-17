import dotenv from 'dotenv';
import { createApp } from './app';
import { connectDb, closeDb } from './db/client';
import { assertSchemaVersion } from './db/migrations';
import { config, loadConfigOrExit } from './config';

dotenv.config();
loadConfigOrExit();

async function main() {
  const db = await connectDb();
  await assertSchemaVersion(db); // refuses to serve a database that has not been migrated
  const server = createApp().listen(config.port, () => console.log(`API server listening on port ${config.port}`));

  let shuttingDown = false;
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`[api] received ${sig}, closing`);
      server.close(() => {
        closeDb().then(() => process.exit(0));
      });
      server.closeIdleConnections();
    });
  }
}

main().catch((err) => {
  console.error('[startup] failed to start', err);
  process.exit(1);
});
