import { MongoClient, Db } from 'mongodb';
import { config } from '../config';

// Singleton client and db instances.
let client: MongoClient | undefined;
let db: Db | undefined;

export async function connectDb(uri?: string, dbName?: string): Promise<Db> {
  if (client && db) return db; // already connected
  const name = dbName ?? config.mongoDb;
  const c = new MongoClient(uri ?? config.mongoUri);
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
