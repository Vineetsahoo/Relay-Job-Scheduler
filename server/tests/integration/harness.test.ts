import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb } from '../helpers/db';
import { makeOrgProjectQueue, makeJob } from '../helpers/factories';

describe('integration harness', () => {
  let db: Db;

  beforeAll(async () => {
    db = await startTestDb();
  }, 120000); // cold mongod download can exceed the 30s default
  afterAll(async () => {
    await stopTestDb();
  });

  it('makeOrgProjectQueue creates one doc in each collection', async () => {
    const { org, user } = await makeOrgProjectQueue(db);
    expect(await db.collection('organizations').countDocuments()).toBe(1);
    expect(await db.collection('organization_members').countDocuments()).toBe(1);
    expect(await db.collection('projects').countDocuments()).toBe(1);
    expect(await db.collection('queues').countDocuments()).toBe(1);
    const member = await db.collection('organization_members').findOne({});
    expect(member).toMatchObject({ organization_id: org.id, user_id: user.id, role: 'owner' });
  });

  it('resetDb empties every collection', async () => {
    const { queue } = await makeOrgProjectQueue(db);
    await makeJob(db, queue.id);
    await resetDb(db);
    const cols = await db.listCollections().toArray();
    expect(cols.length).toBeGreaterThan(0);
    for (const c of cols) {
      expect(await db.collection(c.name).countDocuments()).toBe(0);
    }
  });
});
