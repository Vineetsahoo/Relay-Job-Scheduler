/**
 * Race-free idempotent job creation (B6, R8).
 *
 * Invariant: for a non-null idempotency_key there is at most one job per
 * {queue_id, idempotency_key}, enforced by the unique partial index, never by
 * a check-then-insert. A duplicate-key error (11000) is not a failure: it
 * means the job already exists, so we return it flagged `deduplicated`.
 * Batches use unordered insertMany; docs that did not appear in writeErrors
 * were inserted, 11000 errors resolve to the existing job (which includes
 * an earlier item of the same batch), and any other error code is re-thrown.
 * Results always keep the input order.
 */
import { Db, MongoBulkWriteError, MongoServerError, WriteError } from 'mongodb';
import { JobDoc } from '../types';

export interface CreateResult {
  job: JobDoc;
  deduplicated: boolean;
}

const DUPLICATE_KEY = 11000;

function findExisting(db: Db, doc: JobDoc): Promise<JobDoc | null> {
  return db
    .collection('jobs')
    .findOne({ queue_id: doc.queue_id, idempotency_key: doc.idempotency_key }, { projection: { _id: 0 } }) as Promise<JobDoc | null>;
}

/** Inserts one job; on a duplicate idempotency key returns the existing job. */
export async function insertJob(db: Db, doc: JobDoc): Promise<CreateResult> {
  try {
    await db.collection('jobs').insertOne(doc as any);
    return { job: doc, deduplicated: false };
  } catch (err) {
    if (err instanceof MongoServerError && err.code === DUPLICATE_KEY && doc.idempotency_key != null) {
      const existing = await findExisting(db, doc);
      if (existing) return { job: existing, deduplicated: true };
    }
    throw err;
  }
}

/** Inserts many jobs (unordered); returns one result per input doc, in order. */
export async function insertJobs(db: Db, docs: JobDoc[]): Promise<CreateResult[]> {
  if (docs.length === 0) return [];
  try {
    await db.collection('jobs').insertMany(docs as any[], { ordered: false });
    return docs.map((job) => ({ job, deduplicated: false }));
  } catch (err) {
    if (!(err instanceof MongoBulkWriteError)) throw err;
    const raw = err.writeErrors;
    const writeErrors: WriteError[] = Array.isArray(raw) ? raw : [raw];
    const failed = new Map<number, WriteError>();
    for (const we of writeErrors) {
      const doc = docs[we.index];
      if (we.code !== DUPLICATE_KEY || !doc || doc.idempotency_key == null) throw err;
      failed.set(we.index, we);
    }
    return Promise.all(
      docs.map(async (job, i): Promise<CreateResult> => {
        if (!failed.has(i)) return { job, deduplicated: false };
        const existing = await findExisting(db, job);
        if (!existing) throw err;
        return { job: existing, deduplicated: true };
      })
    );
  }
}
