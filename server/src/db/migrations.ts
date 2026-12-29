import { v4 as uuidv4 } from 'uuid';
import { Db } from 'mongodb';
import { dropIndexIfExists, ensureIndexes } from './indexes';
import { encryptString } from '../security/crypto';
import { generateSigningSecret } from '../security/apiKeys';

/**
 * v2: leases, fences, slots, signing secrets. v3: the indexes the /v1 API relies on (the unique
 * rate_windows {key_hash, window} counter and the `id` lookups). v4: `id` indexes on
 * job_executions, queue_slot_reservations (unique), workers, dead_letter_entries and retry_policies,
 * the per-queue reservation index, and the job-list indexes {queue_id, created_at} and
 * {queue_id, status, created_at}. v5: the `sessions` indexes. Every step after v2 is ensureIndexes, which
 * runMigrations always runs, so a database stamped with an older version is refused by
 * assertSchemaVersion (and /ready) until `npm run migrate` has built them.
 */
export const SCHEMA_VERSION = 5;

export interface MigrationReport {
  duplicatesCleared: number;
  jobsBackfilled: number;
  claimedRequeued: number;
  runningLeasesExpired: number;
  signingSecretsGenerated: number;
}

export interface MigrationOptions {
  /** 32-byte RELAY_ENCRYPTION_KEY. Without it the signing secret backfill is skipped (re-run with it). */
  encryptionKey?: Buffer;
}

const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_TIMEOUT_SECONDS = 300;
// Mirrors the v1 worker's built-in default policy.
const DEFAULT_RETRY = {
  strategy: 'fixed',
  base_delay_seconds: 30,
  max_delay_seconds: 3600,
  max_attempts: 5,
};

type RetrySnapshot = typeof DEFAULT_RETRY;

export async function assertSchemaVersion(db: Db): Promise<void> {
  const doc = await db.collection('meta').findOne({ key: 'schema_version' });
  const version = typeof doc?.value === 'number' ? doc.value : 1;
  if (version < SCHEMA_VERSION) {
    throw new Error(
      `Database schema is v${version} but this build needs v${SCHEMA_VERSION}; run "npm run migrate" first ` +
        '(stop all workers from older builds before migrating)'
    );
  }
}

/**
 * Keeps the oldest job per (queue_id, idempotency_key) and nulls the key on
 * the rest, so the unique index can be built. Returns how many were cleared.
 */
async function clearDuplicateIdempotencyKeys(db: Db): Promise<number> {
  const jobs = db.collection('jobs');
  // Only ids are collected per group (a huge group must not hit the 16MB doc limit).
  const groups = await jobs
    .aggregate(
      [
        { $match: { idempotency_key: { $type: 'string' } } },
        {
          $group: {
            _id: { q: '$queue_id', k: '$idempotency_key' },
            n: { $sum: 1 },
            ids: { $push: '$id' },
          },
        },
        { $match: { n: { $gt: 1 } } },
      ],
      { allowDiskUse: true }
    )
    .toArray();

  let cleared = 0;
  for (const g of groups) {
    // Oldest first; the oldest keeps its key.
    const ordered = await jobs
      .find({ queue_id: g._id.q, idempotency_key: g._id.k }, { projection: { id: 1, created_at: 1 } })
      .sort({ created_at: 1, id: 1 })
      .toArray();
    const newer = ordered.slice(1).map((d) => d.id);
    const res = await jobs.updateMany(
      { id: { $in: newer }, queue_id: g._id.q, idempotency_key: g._id.k },
      { $set: { idempotency_key: null } }
    );
    cleared += res.modifiedCount;
  }
  return cleared;
}

async function retrySnapshotFor(db: Db, queue: Record<string, any>): Promise<RetrySnapshot> {
  if (!queue.retry_policy_id) return DEFAULT_RETRY;
  const p = await db.collection('retry_policies').findOne({ id: queue.retry_policy_id });
  if (!p) return DEFAULT_RETRY;
  return {
    strategy: p.strategy,
    base_delay_seconds: p.base_delay_seconds,
    max_delay_seconds: p.max_delay_seconds,
    max_attempts: p.max_attempts,
  };
}

/** Fills fence, release_count, timeout_ms and retry on v1 jobs. */
async function backfillJobs(db: Db): Promise<number> {
  const jobs = db.collection('jobs');
  // `field: null` matches both missing and null, consistent with $ifNull below.
  const needsBackfill = {
    $or: [{ fence: null }, { release_count: null }, { timeout_ms: null }, { retry: null }],
  };
  const pipeline = (retry: RetrySnapshot) => [
    {
      $set: {
        fence: { $ifNull: ['$fence', 0] },
        release_count: { $ifNull: ['$release_count', 0] },
        timeout_ms: { $ifNull: ['$timeout_ms', DEFAULT_TIMEOUT_MS] },
        retry: { $ifNull: ['$retry', { $literal: retry }] },
      },
    },
  ];

  let modified = 0;
  const queues = await db.collection('queues').find({}).toArray();
  for (const q of queues) {
    const res = await jobs.updateMany(
      { queue_id: q.id, ...needsBackfill },
      pipeline(await retrySnapshotFor(db, q))
    );
    modified += res.modifiedCount;
  }
  // Jobs whose queue is missing get the default policy.
  const rest = await jobs.updateMany(needsBackfill, pipeline(DEFAULT_RETRY));
  return modified + rest.modifiedCount;
}

async function backfillQueues(db: Db): Promise<void> {
  const queues = db.collection('queues');
  const actual = await db
    .collection('jobs')
    .aggregate([{ $match: { status: 'running' } }, { $group: { _id: '$queue_id', n: { $sum: 1 } } }])
    .toArray();
  const byQueue = new Map<string, number>(actual.map((a) => [a._id as string, a.n as number]));

  // Only queues that have no counter yet: re-running must not clobber a live v2 counter.
  const missing = await queues.find({ running_count: null }, { projection: { id: 1 } }).toArray();
  for (const q of missing) {
    await queues.updateOne({ id: q.id, running_count: null }, { $set: { running_count: byQueue.get(q.id) ?? 0 } });
  }
  // Slot invariant (slots.ts): every unit of running_count is backed by one reservation.
  // v1 running jobs have none, so the reaper's release (delete-then-decrement) would
  // never decrement and the counter would leak. Idempotent: keyed by job and queue.
  const running = await db
    .collection('jobs')
    // Only v1-origin jobs (no lease yet). A live v2 job is 'running' too, possibly before its
    // reservation is attached; it must not get a second one. Must run before the lease-expiry
    // step in runMigrations, which gives v1 jobs a lease.
    .find({ status: 'running', lease_expires_at: null }, { projection: { id: 1, queue_id: 1, claimed_by: 1 } })
    .toArray();
  for (const j of running) {
    await db.collection('queue_slot_reservations').updateOne(
      { job_id: j.id, queue_id: j.queue_id },
      [
        {
          $set: {
            id: { $ifNull: ['$id', { $literal: uuidv4() }] },
            worker_id: { $ifNull: ['$worker_id', { $literal: j.claimed_by ?? 'v1-migrated' }] },
            reserved_at: { $ifNull: ['$reserved_at', '$$NOW'] },
          },
        },
      ],
      { upsert: true }
    );
  }
  await queues.updateMany({ rate_limit: { $exists: false } }, { $set: { rate_limit: null } });
  await queues.updateMany(
    { default_timeout_seconds: { $exists: false } },
    { $set: { default_timeout_seconds: DEFAULT_TIMEOUT_SECONDS } }
  );
}

/** Spec 6.8: v1 keys are discarded. The unique index goes first, otherwise
 *  unsetting api_key on several projects would collide on null. */
async function resetProjectKeys(db: Db): Promise<void> {
  await dropIndexIfExists(db, 'projects', 'api_key_1');
  await db.collection('projects').updateMany({ api_key: { $exists: true } }, { $unset: { api_key: '' } });
}

/**
 * v1 projects have no signing secret, so `http` jobs would dead-letter with no_signing_secret.
 * Generates and stores an encrypted one for each. The filter on `signing_secret: null` makes
 * it idempotent and safe against a concurrent rotation. Returns how many were written.
 */
async function backfillSigningSecrets(db: Db, key: Buffer): Promise<number> {
  const projects = db.collection('projects');
  const missing = await projects.find({ signing_secret: null }, { projection: { id: 1 } }).toArray();
  let written = 0;
  for (const p of missing) {
    const res = await projects.updateOne(
      { id: p.id, signing_secret: null },
      { $set: { signing_secret: encryptString(generateSigningSecret(), key) } }
    );
    written += res.modifiedCount;
  }
  return written;
}

/**
 * Upgrades a database to the current schema (v1 to v2 data steps, v2 to v5 indexes). Idempotent. All v1 workers must be
 * stopped first (R2). No multi-document transactions are used: every step is
 * safe to repeat.
 */
export async function runMigrations(db: Db, opts: MigrationOptions = {}): Promise<MigrationReport> {
  const report: MigrationReport = {
    duplicatesCleared: 0,
    jobsBackfilled: 0,
    claimedRequeued: 0,
    runningLeasesExpired: 0,
    signingSecretsGenerated: 0,
  };

  // Must precede the unique idempotency index build.
  report.duplicatesCleared = await clearDuplicateIdempotencyKeys(db);
  await resetProjectKeys(db);
  if (opts.encryptionKey) report.signingSecretsGenerated = await backfillSigningSecrets(db, opts.encryptionKey);
  // v1 claim index (superseded by the priority-first one in ensureIndexes).
  await dropIndexIfExists(db, 'jobs', 'queue_id_1_status_1_run_at_1_priority_-1');
  await ensureIndexes(db);

  report.jobsBackfilled = await backfillJobs(db);
  await backfillQueues(db);

  const jobs = db.collection('jobs');
  const requeued = await jobs.updateMany(
    { status: 'claimed' },
    { $set: { status: 'queued', claimed_by: null, claimed_at: null } }
  );
  report.claimedRequeued = requeued.modifiedCount;

  // Running jobs from v1 have no lease: expire them now so the reaper picks them up (R2).
  const expired = await jobs.updateMany({ status: 'running', lease_expires_at: null }, [
    { $set: { lease_expires_at: '$$NOW' } },
  ]);
  report.runningLeasesExpired = expired.modifiedCount;

  await db.collection('meta').updateOne(
    { key: 'schema_version' },
    { $max: { value: SCHEMA_VERSION }, $set: { updated_at: new Date() } },
    { upsert: true }
  );
  return report;
}
