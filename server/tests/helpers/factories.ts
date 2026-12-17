import { Db } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import { encryptString } from '../../src/security/crypto';

/** The plaintext of the signing secret every factory project is created with. */
export const TEST_SIGNING_SECRET = 'whsec_factory_test_secret';

export type Doc = Record<string, any>;
export type JobDoc = Doc;

export interface OrgProjectQueue {
  org: Doc;
  user: Doc;
  project: Doc;
  queue: Doc;
}

export interface OrgProjectQueueOverrides {
  org?: Doc;
  user?: Doc;
  project?: Doc;
  queue?: Doc;
}

/** Inserts one user, org, owner membership, project and queue. */
export async function makeOrgProjectQueue(
  db: Db,
  overrides: OrgProjectQueueOverrides = {}
): Promise<OrgProjectQueue> {
  const now = new Date();
  const user = {
    id: uuidv4(),
    name: 'Test User',
    email: `user-${uuidv4()}@example.com`,
    password_hash: 'x',
    created_at: now,
    ...overrides.user,
  };
  const org = { id: uuidv4(), name: 'Test Org', created_by: user.id, created_at: now, ...overrides.org };
  const member = { organization_id: org.id, user_id: user.id, role: 'owner', joined_at: now };
  const project = {
    id: uuidv4(),
    organization_id: org.id,
    name: 'Test Project',
    api_key_hash: null,
    api_key_prefix: null,
    signing_secret: encryptString(TEST_SIGNING_SECRET),
    created_at: now,
    ...overrides.project,
  };
  const queue = {
    id: uuidv4(),
    project_id: project.id,
    name: 'default',
    priority: 0,
    concurrency_limit: 5,
    is_paused: false,
    retry_policy_id: null,
    created_at: now,
    ...overrides.queue,
  };

  await db.collection('users').insertOne(user);
  await db.collection('organizations').insertOne(org);
  await db.collection('organization_members').insertOne(member);
  await db.collection('projects').insertOne(project);
  await db.collection('queues').insertOne(queue);
  return { org, user, project, queue };
}

/** Inserts a queued job on the given queue; overrides win over defaults. */
export async function makeJob(db: Db, queueId: string, overrides: Doc = {}): Promise<JobDoc> {
  const now = new Date();
  const job = {
    id: uuidv4(),
    queue_id: queueId,
    scheduled_job_id: null,
    batch_id: null,
    idempotency_key: null,
    type: 'noop',
    payload: {},
    priority: 0,
    status: 'queued',
    run_at: now,
    attempt_count: 0,
    max_attempts: 3,
    claimed_by: null,
    claimed_at: null,
    started_at: null,
    completed_at: null,
    result: null,
    error: null,
    created_at: now,
    updated_at: now,
    fence: 0,
    lease_owner: null,
    lease_expires_at: null,
    timeout_ms: 300000,
    release_count: 0,
    ...overrides,
  };
  await db.collection('jobs').insertOne(job);
  return job;
}
