import dotenv from 'dotenv';
import { connectDb, closeDb } from './db/client';
import { runMigrations } from './db/migrations';

dotenv.config();

async function main(): Promise<void> {
  // Pass the connection settings explicitly: migrating must not require the
  // JWT secret that config validation insists on.
  const db = await connectDb(
    process.env.MONGODB_URI || 'mongodb://localhost:27017',
    process.env.MONGODB_DB || 'job_scheduler',
    // Index builds and backfills on a large database can run far longer than the API's 30 s socket
    // timeout; the migration must not be cut off half way.
    { socketTimeoutMS: 0 }
  );
  // The signing secret backfill needs RELAY_ENCRYPTION_KEY; it is the only secret migrating uses.
  const rawKey = process.env.RELAY_ENCRYPTION_KEY;
  const encryptionKey = rawKey ? Buffer.from(rawKey, 'base64') : undefined;
  if (encryptionKey && encryptionKey.length !== 32) {
    throw new Error('RELAY_ENCRYPTION_KEY must be base64 decoding to exactly 32 bytes');
  }
  if (!encryptionKey) {
    console.warn('[migrate] RELAY_ENCRYPTION_KEY not set: skipping the signing secret backfill (re-run with it set)');
  }
  const report = await runMigrations(db, { encryptionKey });
  console.log(JSON.stringify(report, null, 2));
  await closeDb();
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error('[migrate] failed:', err);
    process.exit(1);
  }
);
