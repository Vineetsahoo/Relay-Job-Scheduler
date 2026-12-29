import { beforeEach, describe, expect, it } from 'vitest';
import { createSampleApi } from './sampleApi';

let time = 0;
let call: ReturnType<typeof createSampleApi>;
let project: string;
beforeEach(async () => {
  time = Date.UTC(2026, 11, 29, 10);
  call = createSampleApi({ now: () => time, seed: 1 });
  project = (await call('GET', '/api/projects')).data[0].id;
});
const queues = async () => (await call('GET', `/api/queues?project_id=${project}`)).data;

describe('the sample API', () => {
  it('opens with believable data', async () => {
    const list = await queues();
    expect(list).toHaveLength(7);
    for (const q of list) expect(q.running_count).toBeLessThanOrEqual(q.concurrency_limit);
    expect((await call('GET', `/api/dashboard/throughput?project_id=${project}&hours=24`)).data.length).toBeGreaterThan(12);
    expect((await call('GET', `/api/dashboard/recent?project_id=${project}`)).data).toHaveLength(8);
    expect(list.some((q: any) => q.dead_letter_count > 0)).toBe(true);
  });

  it('moves with time, keeps within the concurrency limits, and leaves paused queues alone', async () => {
    const before = await queues();
    for (let i = 0; i < 60; i++) {
      time += 5000;
      for (const q of await queues()) expect(q.running_count).toBeLessThanOrEqual(q.concurrency_limit);
    }
    const after = await queues();
    const done = (l: any[]) => l.reduce((n, q) => n + q.completed_count, 0);
    expect(done(after)).toBeGreaterThan(done(before));
    const paused = (l: any[]) => l.find((q) => q.is_paused);
    expect(paused(after).completed_count).toBe(paused(before).completed_count);
  });

  it('retrying a dead letter queues the job again and empties its entry', async () => {
    const q = (await queues()).find((x: any) => x.dead_letter_count > 0);
    const entry = (await call('GET', `/api/dead-letter?queue_id=${q.id}`)).data[0];
    const job = await call('POST', `/api/jobs/${entry.original_job_id}/retry`, {});
    expect(job).toMatchObject({ status: 'queued', attempt_count: 0 });
    expect((await call('GET', `/api/dead-letter?queue_id=${q.id}`)).pagination.total).toBe(q.dead_letter_count - 1);
  });

  it('runs a job that was sent by hand, and shows its attempts', async () => {
    const q = (await queues())[0];
    const made = await call('POST', '/api/jobs', { queue_id: q.id, type: 'http', payload: { url: 'https://example.com' } });
    time += 110_000;
    const seen = await call('GET', `/api/jobs/${made.id}`);
    expect(seen.executions.length).toBeGreaterThan(0);
    await expect(call('POST', '/api/jobs', { queue_id: q.id, type: 'http', payload: { url: 'nope' } })).rejects.toMatchObject({ status: 400 });
    await expect(call('GET', '/api/jobs/missing')).rejects.toMatchObject({ status: 404 });
  });

  it('hands out copies, so a screen cannot change the sample by accident', async () => {
    const [first] = (await call('GET', `/api/dashboard/recent?project_id=${project}`)).data;
    first.status = 'edited';
    expect((await call('GET', `/api/jobs/${first.id}`)).status).not.toBe('edited');
  });
});
