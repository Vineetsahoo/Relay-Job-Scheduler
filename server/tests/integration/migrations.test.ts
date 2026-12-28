import { Db } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import { startTestDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';
import { ensureIndexes, INDEX_SPECS } from '../../src/db/indexes';
import { RelayWorker } from '../../src/core/runner';
import { decryptString } from '../../src/security/crypto';
import { runMigrations, assertSchemaVersion, SCHEMA_VERSION } from '../../src/db/migrations';

jest.setTimeout(60000); // index builds on Mongo 7 can be slow on shared CI runners

describe('indexes and migrations', () => {
  let db: Db;

  beforeAll(async () => {
    db = await startTestDb();
  }, 120000); // cold mongod download can exceed the 30s default
  afterAll(async () => {
    await stopTestDb();
  });
  // resetDb keeps indexes; these tests need a pristine (index-free) database.
  beforeEach(async () => {
    await db.dropDatabase();
  }, 60000);

  const indexByKey = async (collection: string, key: Record<string, number>) => {
    // A collection that does not exist yet has no indexes (listIndexes throws NamespaceNotFound, code 26).
    const all = await db
      .collection(collection)
      .listIndexes()
      .toArray()
      .catch((err: { code?: number; codeName?: string }) => {
        if (err?.code === 26 || err?.codeName === 'NamespaceNotFound') return [];
        throw err;
      });
    return all.find((ix) => JSON.stringify(ix.key) === JSON.stringify(key));
  };
  const idempotencyKey = { queue_id: 1, idempotency_key: 1 };

  it('creates the idempotency index with a $type filter', async () => {
    await ensureIndexes(db);
    const ix = await indexByKey('jobs', idempotencyKey);
    expect(ix?.unique).toBe(true);
    expect(ix?.partialFilterExpression).toEqual({ idempotency_key: { $type: 'string' } });
  });

  it('replaces a legacy index', async () => {
    await db.collection('jobs').createIndex(idempotencyKey, {
      unique: true,
      partialFilterExpression: { idempotency_key: { $exists: true } },
    });
    await runMigrations(db);
    const ix = await indexByKey('jobs', idempotencyKey);
    expect(ix?.unique).toBe(true);
    expect(ix?.partialFilterExpression).toEqual({ idempotency_key: { $type: 'string' } });
  });

  it('drops the stale v1 claim index', async () => {
    await db.collection('jobs').createIndex(
      { queue_id: 1, status: 1, run_at: 1, priority: -1 },
      { partialFilterExpression: { status: { $in: ['queued', 'retrying'] } } }
    );
    await runMigrations(db);
    expect(await indexByKey('jobs', { queue_id: 1, status: 1, run_at: 1, priority: -1 })).toBeUndefined();
    expect(await indexByKey('jobs', { queue_id: 1, status: 1, priority: -1, run_at: 1 })).toBeDefined();
  });

  it('creates TTL and partial-filter indexes exactly as declared', async () => {
    await ensureIndexes(db);
    const checked = INDEX_SPECS.filter(
      (s) => s.options?.expireAfterSeconds !== undefined || s.options?.partialFilterExpression
    );
    expect(checked.length).toBeGreaterThan(0);
    for (const spec of checked) {
      const ix = await indexByKey(spec.collection, spec.key as Record<string, number>);
      expect(ix).toBeDefined();
      expect(ix?.expireAfterSeconds).toBe(spec.options?.expireAfterSeconds);
      expect(ix?.partialFilterExpression).toEqual(spec.options?.partialFilterExpression);
    }
    expect((await indexByKey('worker_heartbeats', { created_at: 1 }))?.expireAfterSeconds).toBe(86400);
    expect((await indexByKey('rate_windows', { expires_at: 1 }))?.expireAfterSeconds).toBe(0);
  });

  it('clears duplicate idempotency keys before building the unique index', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const older = await makeJob(db, queue.id, { idempotency_key: 'k1', created_at: new Date(1000) });
    const newer = await makeJob(db, queue.id, { idempotency_key: 'k1', created_at: new Date(2000) });
    const report = await runMigrations(db);
    expect(report.duplicatesCleared).toBe(1);
    expect((await db.collection('jobs').findOne({ id: older.id }))?.idempotency_key).toBe('k1');
    expect((await db.collection('jobs').findOne({ id: newer.id }))?.idempotency_key).toBeNull();
    expect((await indexByKey('jobs', idempotencyKey))?.unique).toBe(true);
  });

  it('backfills v2 fields', async () => {
    const withPolicy = await makeOrgProjectQueue(db, { queue: { retry_policy_id: 'rp1' } });
    await db.collection('retry_policies').insertOne({
      id: 'rp1',
      strategy: 'exponential',
      base_delay_seconds: 10,
      max_delay_seconds: 600,
      max_attempts: 7,
    });
    const noPolicy = await makeOrgProjectQueue(db);
    const a = await makeJob(db, withPolicy.queue.id);
    const b = await makeJob(db, noPolicy.queue.id);

    const report = await runMigrations(db);
    expect(report.jobsBackfilled).toBe(2);

    const ja = await db.collection('jobs').findOne({ id: a.id });
    expect(ja).toMatchObject({
      fence: 0,
      release_count: 0,
      timeout_ms: 300000,
      retry: { strategy: 'exponential', base_delay_seconds: 10, max_delay_seconds: 600, max_attempts: 7 },
    });
    const jb = await db.collection('jobs').findOne({ id: b.id });
    expect(jb).toMatchObject({
      fence: 0,
      release_count: 0,
      timeout_ms: 300000,
      retry: { strategy: 'fixed', base_delay_seconds: 30, max_delay_seconds: 3600, max_attempts: 5 },
    });
  });

  it('requeues claimed jobs', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const job = await makeJob(db, queue.id, { status: 'claimed', claimed_by: 'w1', claimed_at: new Date() });
    const report = await runMigrations(db);
    expect(report.claimedRequeued).toBe(1);
    expect(await db.collection('jobs').findOne({ id: job.id })).toMatchObject({
      status: 'queued',
      claimed_by: null,
    });
  });

  it('expires running leases', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const job = await makeJob(db, queue.id, { status: 'running', started_at: new Date() });
    const report = await runMigrations(db);
    expect(report.runningLeasesExpired).toBe(1);
    const after = await db.collection('jobs').findOne({ id: job.id });
    expect(after?.lease_expires_at).toBeInstanceOf(Date);
    expect(after!.lease_expires_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('queue backfill', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    await makeJob(db, queue.id, { status: 'running' });
    await makeJob(db, queue.id, { status: 'running' });
    await makeJob(db, queue.id, { status: 'queued' });
    await runMigrations(db);
    expect(await db.collection('queues').findOne({ id: queue.id })).toMatchObject({
      running_count: 2,
      rate_limit: null,
      default_timeout_seconds: 300,
    });
  });

  it('creates a slot reservation for each v1 running job, once', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    const job = await makeJob(db, queue.id, { status: 'running', claimed_by: 'w-old' });
    await runMigrations(db);
    await runMigrations(db);
    const res = await db.collection('queue_slot_reservations').find({ queue_id: queue.id }).toArray();
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ job_id: job.id, worker_id: 'w-old' });
    expect((await db.collection('queues').findOne({ id: queue.id }))?.running_count).toBe(1);
  });

  it('leaves a live v2 running job and its reservation untouched', async () => {
    const { queue } = await makeOrgProjectQueue(db, { queue: { running_count: 1 } });
    const job = await makeJob(db, queue.id, {
      status: 'running',
      fence: 1,
      lease_owner: 'w-v2',
      lease_expires_at: new Date(Date.now() + 60_000),
    });
    await db.collection('queue_slot_reservations').insertOne({
      id: 'res-v2',
      queue_id: queue.id,
      worker_id: 'w-v2',
      job_id: job.id,
      reserved_at: new Date(),
    });
    await runMigrations(db);
    const res = await db.collection('queue_slot_reservations').find({ queue_id: queue.id }).toArray();
    expect(res.map((r) => r.id)).toEqual(['res-v2']);
    expect((await db.collection('queues').findOne({ id: queue.id }))?.running_count).toBe(1);
  });

  it('project key reset (spec 6.8)', async () => {
    // Two projects: unsetting api_key while the unique index existed would collide on null.
    const one = await makeOrgProjectQueue(db);
    const two = await makeOrgProjectQueue(db);
    // Factory projects are v2-shaped; give them the v1 plaintext key.
    await db.collection('projects').updateOne({ id: one.project.id }, { $set: { api_key: 'legacy-key-1' } });
    await db.collection('projects').updateOne({ id: two.project.id }, { $set: { api_key: 'legacy-key-2' } });
    await db.collection('projects').createIndex({ api_key: 1 }, { unique: true });
    await runMigrations(db);

    expect(await db.collection('projects').countDocuments({ api_key: { $exists: true } })).toBe(0);
    expect(await indexByKey('projects', { api_key: 1 })).toBeUndefined();
    const hashIx = await indexByKey('projects', { api_key_hash: 1 });
    expect(hashIx?.unique).toBe(true);
    expect(hashIx?.partialFilterExpression).toEqual({ api_key_hash: { $type: 'string' } });
    expect(await db.collection('projects').findOne({ id: one.project.id })).not.toHaveProperty('api_key');
  });

  /** A project as v1 left it: no signing_secret field at all. */
  const makeV1Project = async () => {
    const made = await makeOrgProjectQueue(db);
    await db.collection('projects').updateOne({ id: made.project.id }, { $unset: { signing_secret: '' } });
    return made;
  };

  it('backfills a signing secret for v1 projects, once, and keeps existing ones', async () => {
    const key = Buffer.alloc(32, 7);
    const v1 = await makeV1Project();
    const v2 = await makeOrgProjectQueue(db);
    const before = (await db.collection('projects').findOne({ id: v2.project.id }))!.signing_secret;
    expect(await db.collection('projects').findOne({ id: v1.project.id })).not.toHaveProperty('signing_secret');

    expect((await runMigrations(db, { encryptionKey: key })).signingSecretsGenerated).toBe(1);
    const stored = (await db.collection('projects').findOne({ id: v1.project.id }))!.signing_secret as string;
    expect(stored).toMatch(/^v1:/);
    expect(decryptString(stored, key)).toMatch(/^whsec_/);
    expect((await db.collection('projects').findOne({ id: v2.project.id }))!.signing_secret).toBe(before);

    expect((await runMigrations(db, { encryptionKey: key })).signingSecretsGenerated).toBe(0);
    expect((await db.collection('projects').findOne({ id: v1.project.id }))!.signing_secret).toBe(stored);
  });

  it('skips the signing secret backfill when no encryption key is given', async () => {
    const v1 = await makeV1Project();
    expect((await runMigrations(db)).signingSecretsGenerated).toBe(0);
    expect(await db.collection('projects').findOne({ id: v1.project.id })).not.toHaveProperty('signing_secret');
  });

  it('is idempotent', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    await makeJob(db, queue.id, { status: 'running' });
    await makeJob(db, queue.id, { status: 'claimed' });
    await makeJob(db, queue.id, { idempotency_key: 'dup' });
    await makeJob(db, queue.id, { idempotency_key: 'dup' });

    await runMigrations(db);
    const snapshot = async () => ({
      jobs: await db.collection('jobs').find({}, { projection: { _id: 0 } }).sort({ id: 1 }).toArray(),
      queues: await db.collection('queues').find({}, { projection: { _id: 0 } }).toArray(),
      projects: await db.collection('projects').find({}, { projection: { _id: 0 } }).toArray(),
    });
    const first = await snapshot();
    const second = await runMigrations(db);
    expect(second).toEqual({
      duplicatesCleared: 0,
      jobsBackfilled: 0,
      claimedRequeued: 0,
      runningLeasesExpired: 0,
      signingSecretsGenerated: 0,
    });
    expect(await snapshot()).toEqual(first);
  });

  it('writes meta.schema_version = 4', async () => {
    expect(SCHEMA_VERSION).toBe(4);
    await expect(assertSchemaVersion(db)).rejects.toThrow(
      'Database schema is v1 but this build needs v4; run "npm run migrate" first (stop all workers from older builds before migrating)'
    );
    await runMigrations(db);
    await expect(assertSchemaVersion(db)).resolves.toBeUndefined();
    expect(await db.collection('meta').findOne({ key: 'schema_version' })).toMatchObject({ value: 4 });
  });

  it('a v2 database is refused until migrate builds the newer indexes (rate_windows unique, id lookups)', async () => {
    await db.collection('meta').insertOne({ key: 'schema_version', value: 2 });
    await expect(assertSchemaVersion(db)).rejects.toThrow(/schema is v2 but this build needs v4; run "npm run migrate"/);
    expect(await indexByKey('rate_windows', { key_hash: 1, window: 1 })).toBeUndefined();

    await runMigrations(db);
    await expect(assertSchemaVersion(db)).resolves.toBeUndefined();
    expect((await indexByKey('rate_windows', { key_hash: 1, window: 1 }))?.unique).toBe(true);
    for (const c of ['jobs', 'queues', 'projects', 'organizations', 'scheduled_jobs', 'job_executions', 'workers', 'dead_letter_entries', 'retry_policies']) {
      expect(await indexByKey(c, { id: 1 })).toBeDefined();
    }
    expect((await indexByKey('queue_slot_reservations', { id: 1 }))?.unique).toBe(true);
    expect(await indexByKey('jobs', { queue_id: 1, created_at: -1 })).toBeDefined();
    expect(await indexByKey('jobs', { queue_id: 1, status: 1, created_at: -1 })).toBeDefined();
    // Running it again changes nothing.
    await runMigrations(db);
    expect(await db.collection('meta').findOne({ key: 'schema_version' })).toMatchObject({ value: 4 });
  });

  it('duplicate legacy ids cannot fail the migration (the id indexes are not unique)', async () => {
    await db.collection('queues').insertMany([
      { id: 'dup', project_id: 'p', name: 'a' },
      { id: 'dup', project_id: 'p', name: 'b' },
    ]);
    await db.collection('jobs').insertMany([{ id: 'dupj', queue_id: 'dup', status: 'queued' }, { id: 'dupj', queue_id: 'dup', status: 'queued' }]);
    await expect(runMigrations(db)).resolves.toBeDefined();
    expect((await indexByKey('queues', { id: 1 }))?.unique).toBeFalsy();
  });

  it('v1 dataset migrates and is fully processed by v2 workers', async () => {
    // v1-shaped data: no fence/lease/retry/timeout fields, no running_count on the queue.
    await db.collection('retry_policies').insertOne({
      id: 'rp-fast',
      strategy: 'fixed',
      base_delay_seconds: 1,
      max_delay_seconds: 5,
      max_attempts: 5,
    });
    const { queue } = await makeOrgProjectQueue(db, {
      queue: { retry_policy_id: 'rp-fast' },
    });
    const past = new Date(Date.now() - 60_000);
    const v1Job = (status: string, extra: Record<string, unknown> = {}) => ({
      id: uuidv4(),
      queue_id: queue.id,
      scheduled_job_id: null,
      batch_id: null,
      idempotency_key: null,
      type: 'log_message',
      payload: { message: 'v1' },
      priority: 0,
      status,
      run_at: past,
      attempt_count: 0,
      max_attempts: 3,
      claimed_by: null,
      claimed_at: null,
      started_at: null,
      completed_at: null,
      result: null,
      error: null,
      created_at: past,
      updated_at: past,
      ...extra,
    });
    const docs = [
      v1Job('claimed', { claimed_by: 'old-worker', claimed_at: past }),
      v1Job('running', {
        claimed_by: 'old-worker',
        claimed_at: past,
        started_at: past,
        attempt_count: 1,
      }),
      v1Job('scheduled'),
    ];
    await db.collection('jobs').insertMany(docs);
    expect(
      await db.collection('queues').findOne({ id: queue.id }),
    ).not.toHaveProperty('running_count');

    await runMigrations(db);

    const worker = new RelayWorker(db, {
      name: 'upgrade',
      concurrency: 5,
      pollIntervalMs: 20,
      heartbeatIntervalMs: 100,
      reaperIntervalMs: 100,
      renewIntervalMs: 100,
      shutdownDeadlineMs: 500,
    });
    await worker.start();
    const until = async (cond: () => Promise<boolean>, ms: number) => {
      const end = Date.now() + ms;
      while (Date.now() < end && !(await cond()))
        await new Promise((r) => setTimeout(r, 50));
    };
    try {
      const ids = docs.map((d) => d.id);
      const allDone = async () =>
        (await db
          .collection('jobs')
          .countDocuments({ id: { $in: ids }, status: 'completed' })) ===
        ids.length;
      await until(allDone, 30000);
      expect(await allDone()).toBe(true);
      // Slot release runs after the fenced write; give it time before asserting.
      await until(
        async () =>
          (await db.collection('queues').findOne({ id: queue.id }))
            ?.running_count === 0,
        10000,
      );
    } finally {
      await worker.stop();
    }
    // The migrated queue's counter must return to 0, with no reservations left over.
    expect((await db.collection('queues').findOne({ id: queue.id }))?.running_count).toBe(0);
    expect(await db.collection('queue_slot_reservations').countDocuments({})).toBe(0);
  });
});
