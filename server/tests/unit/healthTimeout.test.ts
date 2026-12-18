import request from 'supertest';
import { createApp, PROBE_TIMEOUT_MS } from '../../src/app';
import * as client from '../../src/db/client';

describe('probes with an unreachable Mongo', () => {
  afterEach(() => jest.restoreAllMocks());

  it('/health and /ready return 503 within the probe timeout when the ping never answers', async () => {
    jest.spyOn(client, 'getDb').mockReturnValue({ command: () => new Promise(() => undefined) } as any);
    const app = createApp({ dashboardOrigin: 'http://localhost:5173', trustProxy: false, allowRegistration: 'true' });
    for (const path of ['/health', '/ready']) {
      const start = Date.now();
      const res = await request(app).get(path);
      expect(res.status).toBe(503);
      expect(Date.now() - start).toBeLessThan(PROBE_TIMEOUT_MS + 1500);
    }
  });

  it('/health is 200 when the ping answers', async () => {
    jest.spyOn(client, 'getDb').mockReturnValue({ command: async () => ({ ok: 1 }) } as any);
    const app = createApp({ dashboardOrigin: 'http://localhost:5173', trustProxy: false, allowRegistration: 'true' });
    expect((await request(app).get('/health')).status).toBe(200);
  });
});
