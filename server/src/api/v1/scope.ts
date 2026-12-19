import { Db } from 'mongodb';
import { ApiError } from '../../middleware/errors';

/**
 * Tenant scoping for /v1 (spec S5). An id is never trusted on its own: it is resolved through
 * its queue to `project_id`, and a mismatch is indistinguishable from a missing id, 404
 * `{ error: 'Not found' }`, never 403, so a key cannot probe which ids exist in other projects.
 * Queue names are resolved by { project_id, name }, which has a unique index.
 */

type Doc = Record<string, any>;

export const notFound = () => new ApiError(404, 'Not found');

export async function findProjectQueue(db: Db, projectId: string, name: string): Promise<Doc> {
  const queue = await db.collection('queues').findOne({ project_id: projectId, name });
  if (!queue) throw new ApiError(404, `Queue "${name}" not found in this project`);
  return queue;
}

/** The job, only if its queue belongs to the project. */
export async function findProjectJob(db: Db, projectId: string, jobId: string): Promise<Doc> {
  const job = await db.collection('jobs').findOne({ id: jobId });
  if (!job) throw notFound();
  const queue = await db.collection('queues').findOne({ id: job.queue_id, project_id: projectId }, { projection: { id: 1 } });
  if (!queue) throw notFound();
  return job;
}

/** The cron template and its queue, only if the queue belongs to the project. */
export async function findProjectSchedule(db: Db, projectId: string, id: string): Promise<{ schedule: Doc; queue: Doc }> {
  const schedule = await db.collection('scheduled_jobs').findOne({ id });
  if (!schedule) throw notFound();
  const queue = await db.collection('queues').findOne({ id: schedule.queue_id, project_id: projectId });
  if (!queue) throw notFound();
  return { schedule, queue };
}
