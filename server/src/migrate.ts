import dotenv from 'dotenv';
import { connectDb, closeDb } from './db/client';
import { runMigrations } from './db/migrations';

dotenv.config();

async function main(): Promise<void> {
  // Pass the connection settings explicitly: migrating must not require the
  // JWT/encryption secrets that config validation insists on.
  const db = await connectDb(
    process.env.MONGODB_URI || 'mongodb://localhost:27017',
    process.env.MONGODB_DB || 'job_scheduler'
  );
  const report = await runMigrations(db);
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
