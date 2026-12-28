import { MongoClient, Db } from 'mongodb';
import { config } from '../config';

/**
 * Explicit driver timeouts. The driver default for socketTimeoutMS is none and serverSelection is 30 s,
 * so a stalled worker could sit inside one write for a long time. The slot reconcile window
 * (core/reaper.ts RECONCILE_PERSIST_MS, 120 s) must stay at least 4x the longest of these.
 */
export const MONGO_TIMEOUTS = { serverSelectionTimeoutMS: 10_000, connectTimeoutMS: 10_000, socketTimeoutMS: 30_000 } as const;

// Singleton client and db instances.
let client: MongoClient | undefined;
let db: Db | undefined;

export async function connectDb(uri?: string, dbName?: string, options: { socketTimeoutMS?: number } = {}): Promise<Db> {
  if (client && db) return db; // already connected
  const name = dbName ?? config.mongoDb;
  const c = new MongoClient(uri ?? config.mongoUri, { ...MONGO_TIMEOUTS, ...options });
  await c.connect();
  client = c;
  db = c.db(name);
  console.log(`[db] connected to MongoDB (db=${name})`);
  return db;
}

export function getDb(): Db {
  if (!db) throw new Error('Database not connected — call connectDb() first');
  return db;
}

export async function closeDb(): Promise<void> {
  const c = client;
  client = undefined;
  db = undefined;
  if (c) await c.close();
}
