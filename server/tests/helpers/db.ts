import { MongoClient, Db } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { randomBytes } from 'crypto';

let replSet: MongoMemoryReplSet | undefined;
let client: MongoClient | undefined;
let db: Db | undefined;

/**
 * Starts a fresh, randomly named test database. Uses MONGO_URL when set
 * (e.g. CI service container or a local replica set), otherwise a
 * single-node MongoMemoryReplSet.
 */
export async function startTestDb(): Promise<Db> {
  let uri = process.env.MONGO_URL;
  if (!uri) {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    uri = replSet.getUri();
  }
  client = new MongoClient(uri);
  await client.connect();
  db = client.db(`relay_test_${randomBytes(6).toString('hex')}`);
  return db;
}

/** Deletes all documents from every collection, keeping indexes. */
export async function resetDb(target: Db): Promise<void> {
  const cols = await target.listCollections({}, { nameOnly: true }).toArray();
  await Promise.all(cols.map((c) => target.collection(c.name).deleteMany({})));
}

export async function stopTestDb(): Promise<void> {
  if (db && process.env.MONGO_URL) {
    // Don't leave random databases behind on a shared server.
    await db.dropDatabase().catch(() => undefined);
  }
  await client?.close();
  await replSet?.stop();
  client = undefined;
  replSet = undefined;
  db = undefined;
}
