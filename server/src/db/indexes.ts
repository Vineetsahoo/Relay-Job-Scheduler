import { Db, CreateIndexesOptions, Document, IndexDirection } from 'mongodb';

type KeySpec = Record<string, IndexDirection>;

interface IndexSpec {
  collection: string;
  key: KeySpec;
  options?: Pick<CreateIndexesOptions, 'unique' | 'partialFilterExpression' | 'expireAfterSeconds'>;
}

// Partial filters may only use $type, $exists:true and comparison operators.
// $ne is rejected by MongoDB (B12), so string-ness is expressed with $type.
const STRING_KEY = (field: string): Document => ({ [field]: { $type: 'string' } });

// Every route and worker write looks documents up by their string `id`; without an index each of
// those is a collection scan. These are deliberately NOT unique: ids are app-generated uuid v4s,
// but v1 never enforced it, and a unique build over imported or hand-edited legacy data would fail
// and abort the migration half way. A plain index gives the same lookup speed.
const ID_INDEXED = [
  'jobs',
  'queues',
  'projects',
  'organizations',
  'scheduled_jobs',
  'job_executions',
  'workers',
  'dead_letter_entries',
  'retry_policies',
];

export const INDEX_SPECS: IndexSpec[] = [
  ...ID_INDEXED.map((collection): IndexSpec => ({ collection, key: { id: 1 } })),
  { collection: 'users', key: { email: 1 }, options: { unique: true } },
  // Dashboard sessions: looked up by id on every request, by user on "sign out other devices",
  // and removed by the TTL monitor once expired.
  { collection: 'sessions', key: { id: 1 }, options: { unique: true } },
  { collection: 'sessions', key: { user_id: 1, created_at: -1 } },
  { collection: 'sessions', key: { expires_at: 1 }, options: { expireAfterSeconds: 0 } },
  { collection: 'organizations', key: { created_by: 1 } },
  { collection: 'organization_members', key: { organization_id: 1, user_id: 1 }, options: { unique: true } },
  { collection: 'organization_members', key: { user_id: 1 } },

  { collection: 'projects', key: { organization_id: 1 } },
  {
    collection: 'projects',
    key: { api_key_hash: 1 },
    options: { unique: true, partialFilterExpression: STRING_KEY('api_key_hash') },
  },

  { collection: 'queues', key: { project_id: 1 } },
  { collection: 'queues', key: { project_id: 1, name: 1 }, options: { unique: true } },

  { collection: 'workers', key: { last_heartbeat_at: -1 } },
  { collection: 'workers', key: { status: 1 } },

  { collection: 'worker_heartbeats', key: { worker_id: 1, created_at: -1 } },
  { collection: 'worker_heartbeats', key: { created_at: 1 }, options: { expireAfterSeconds: 86400 } }, // B10

  { collection: 'scheduled_jobs', key: { is_active: 1, next_run_at: 1 } },
  { collection: 'scheduled_jobs', key: { queue_id: 1 } },

  // Claim index used by the worker's claim query.
  {
    collection: 'jobs',
    key: { queue_id: 1, status: 1, priority: -1, run_at: 1 },
    options: { partialFilterExpression: { status: { $in: ['queued', 'scheduled', 'retrying'] } } },
  },
  {
    collection: 'jobs',
    key: { status: 1, lease_expires_at: 1 },
    options: { partialFilterExpression: { status: 'running' } },
  },
  { collection: 'jobs', key: { status: 1 } },
  // Scrape-time gauges (relay_jobs, relay_slot_drift) group by queue and status from this index alone.
  { collection: 'jobs', key: { queue_id: 1, status: 1 } },
  // The dashboard job list: newest first within a queue, optionally within a status.
  { collection: 'jobs', key: { queue_id: 1, created_at: -1 } },
  { collection: 'jobs', key: { queue_id: 1, status: 1, created_at: -1 } },
  { collection: 'jobs', key: { batch_id: 1 }, options: { partialFilterExpression: STRING_KEY('batch_id') } },
  {
    collection: 'jobs',
    key: { queue_id: 1, idempotency_key: 1 },
    options: { unique: true, partialFilterExpression: STRING_KEY('idempotency_key') },
  },
  { collection: 'jobs', key: { queue_id: 1, completed_at: -1 } },
  { collection: 'jobs', key: { scheduled_job_id: 1 } },

  { collection: 'job_executions', key: { job_id: 1, attempt_number: 1 } },
  { collection: 'job_logs', key: { job_id: 1, created_at: 1 } },
  { collection: 'dead_letter_entries', key: { queue_id: 1, moved_at: -1 } },
  { collection: 'dead_letter_entries', key: { original_job_id: 1 } },

  {
    collection: 'queue_slot_reservations',
    key: { job_id: 1 },
    options: { unique: true, partialFilterExpression: STRING_KEY('job_id') },
  },
  { collection: 'queue_slot_reservations', key: { worker_id: 1, reserved_at: 1 } },
  // Per-queue reservation counts (slot reconcile, repairs). Non-unique.
  { collection: 'queue_slot_reservations', key: { queue_id: 1 } },
  // Reservation ids are minted only by reserveSlot (one upsert each), so uniqueness is safe here.
  { collection: 'queue_slot_reservations', key: { id: 1 }, options: { unique: true } },

  { collection: 'rate_windows', key: { expires_at: 1 }, options: { expireAfterSeconds: 0 } },
  // One counter per API key per second; uniqueness makes concurrent upserts converge on one document.
  { collection: 'rate_windows', key: { key_hash: 1, window: 1 }, options: { unique: true } },
  { collection: 'meta', key: { key: 1 }, options: { unique: true } },
];

const NAMESPACE_NOT_FOUND = 26;
const INDEX_NOT_FOUND = 27;
const OPTIONS_CONFLICT = 85;
const KEY_SPECS_CONFLICT = 86;

function errCode(err: unknown): number | undefined {
  return (err as { code?: number } | null)?.code;
}

/** Deterministic JSON with sorted object keys (arrays keep their order). */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Key order is significant for indexes, so it is kept as-is. */
function keyString(key: Document): string {
  return JSON.stringify(Object.entries(key));
}

export function defaultIndexName(key: KeySpec): string {
  return Object.entries(key)
    .map(([k, v]) => `${k}_${v}`)
    .join('_');
}

function optionSignature(o: Document | undefined): string {
  return stable({
    unique: o?.unique === true,
    sparse: o?.sparse === true,
    partial: o?.partialFilterExpression ?? null,
    ttl: o?.expireAfterSeconds ?? null,
  });
}

/** Lists indexes, treating a missing collection as having none. */
async function listIndexes(db: Db, collection: string): Promise<Document[]> {
  try {
    return await db.collection(collection).listIndexes().toArray();
  } catch (err) {
    if (errCode(err) === NAMESPACE_NOT_FOUND) return [];
    throw err;
  }
}

/** Drops an index by name; a missing index or collection is not an error. */
export async function dropIndexIfExists(db: Db, collection: string, name: string): Promise<boolean> {
  try {
    await db.collection(collection).dropIndex(name);
    return true;
  } catch (err) {
    const code = errCode(err);
    if (code === INDEX_NOT_FOUND || code === NAMESPACE_NOT_FOUND) return false;
    throw err;
  }
}

async function ensureOne(db: Db, spec: IndexSpec): Promise<void> {
  const name = defaultIndexName(spec.key);
  const create = () => db.collection(spec.collection).createIndex(spec.key, { ...spec.options, name });

  const existing = (await listIndexes(db, spec.collection)).filter(
    (ix) => keyString(ix.key) === keyString(spec.key)
  );
  const wanted = optionSignature(spec.options);
  const upToDate = existing.some((ix) => ix.name === name && optionSignature(ix) === wanted);
  if (upToDate) return;

  // NOTE: drop-then-create leaves a brief window with no index. This is safe
  // only because all v1 workers must be stopped before migrating (R2).
  // Same key pattern with different options (or a different name) makes
  // createIndex fail with 85/86, so drop the stale index(es) first.
  for (const ix of existing) await dropIndexIfExists(db, spec.collection, ix.name);
  try {
    await create();
  } catch (err) {
    const code = errCode(err);
    if (code !== OPTIONS_CONFLICT && code !== KEY_SPECS_CONFLICT) throw err;
    // Lost a race with another creator: drop whatever is there and retry once.
    for (const ix of await listIndexes(db, spec.collection)) {
      if (keyString(ix.key) === keyString(spec.key)) await dropIndexIfExists(db, spec.collection, ix.name);
    }
    await create();
  }
}

/** Creates every index, replacing any whose options differ. Idempotent. */
export async function ensureIndexes(db: Db): Promise<void> {
  for (const spec of INDEX_SPECS) await ensureOne(db, spec);
}
