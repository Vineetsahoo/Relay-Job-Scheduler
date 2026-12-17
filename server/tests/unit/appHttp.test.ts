import request from 'supertest';
import { createApp, AppConfig } from '../../src/app';
import { forgeToken } from '../helpers/api';
import { createIpRateLimiter } from '../../src/middleware/ipRateLimit';

// These need no database: every request is refused before a collection is touched.
const ORIGIN = 'http://localhost:5173';
const cfg = (over: Partial<AppConfig> = {}): AppConfig => ({
  dashboardOrigin: ORIGIN,
  trustProxy: false,
  allowRegistration: 'true',
  ...over,
});
const badLogin = (app: any, ip?: string) => {
  const r = request(app).post('/api/auth/login').send({});
  return ip ? r.set('X-Forwarded-For', ip) : r;
};

describe('createApp without a database', () => {
  it('sets helmet headers and hides x-powered-by', async () => {
    const res = await request(createApp(cfg())).get('/nope');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('/health and /ready answer 503 when the db is not connected', async () => {
    const app = createApp(cfg());
    expect((await request(app).get('/health')).status).toBe(503);
    expect((await request(app).get('/ready')).status).toBe(503);
  });

  it('CORS: only DASHBOARD_ORIGIN gets Access-Control-Allow-Origin', async () => {
    const app = createApp(cfg());
    const bad = await request(app).get('/api/organizations').set('Origin', 'https://evil.example');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
    const good = await request(app).get('/api/organizations').set('Origin', ORIGIN);
    expect(good.headers['access-control-allow-origin']).toBe(ORIGIN);
    const pre = await request(app)
      .options('/api/jobs')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(pre.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('requireAuth: HS256 with expiry passes; HS512, alg none, no exp, wrong secret and expired are 401', async () => {
    const app = createApp(cfg());
    const status = async (t: string) => (await request(app).get('/api/organizations').set('Authorization', `Bearer ${t}`)).status;
    // A valid token gets past auth and then fails on the missing db (500), never 401.
    expect(await status(forgeToken({ algorithm: 'HS256', expiresIn: '1h' }))).not.toBe(401);
    expect(await status(forgeToken({ algorithm: 'HS512', expiresIn: '1h' }))).toBe(401);
    expect(await status(forgeToken({ algorithm: 'HS256' }))).toBe(401); // no exp
    expect(await status(forgeToken({ algorithm: 'HS256', expiresIn: '1h', secret: 'z'.repeat(40) }))).toBe(401);
    expect(await status(forgeToken({ algorithm: 'HS256', expiresIn: -10 }))).toBe(401);
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(
      JSON.stringify({ id: 'u', email: 'u@example.com', exp: Math.floor(Date.now() / 1000) + 3600 })
    ).toString('base64url')}.`;
    expect(await status(none)).toBe(401);
  });

  it('rejects a body over 1 MB with 413 and bad JSON with 400', async () => {
    const app = createApp(cfg());
    const big = await request(app).post('/api/auth/login').send({ email: 'a@b.co', password: 'x'.repeat(1_100_000) });
    expect(big.status).toBe(413);
    expect(big.body).toEqual({ error: 'Request body too large' });
    const bad = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{nope');
    expect(bad.status).toBe(400);
  });

  it('login is limited to 10 per minute per IP: the 11th is 429 with Retry-After', async () => {
    const app = createApp(cfg());
    for (let i = 0; i < 10; i++) expect((await badLogin(app)).status).toBe(400);
    const res = await badLogin(app);
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('login and register have separate buckets', async () => {
    const app = createApp(cfg());
    for (let i = 0; i < 11; i++) await badLogin(app);
    expect((await request(app).post('/api/auth/register').send({})).status).toBe(400);
  });

  it('a spoofed X-Forwarded-For does not escape the limit when TRUST_PROXY is off', async () => {
    const app = createApp(cfg());
    for (let i = 0; i < 10; i++) await badLogin(app, `10.0.0.${i}`);
    expect((await badLogin(app, '10.0.0.99')).status).toBe(429);
  });

  it('with TRUST_PROXY=1 the forwarded address picks the bucket', async () => {
    const app = createApp(cfg({ trustProxy: 1 }));
    for (let i = 0; i < 10; i++) await badLogin(app, '203.0.113.7');
    expect((await badLogin(app, '203.0.113.7')).status).toBe(429);
    expect((await badLogin(app, '203.0.113.8')).status).toBe(400);
  });
});

describe('createIpRateLimiter', () => {
  const run = (limiter: any, ip: string) => {
    let out: { status?: number } = {};
    const res: any = { setHeader: () => undefined, status: (c: number) => ((out.status = c), { json: () => undefined }) };
    let nexted = false;
    limiter({ ip }, res, () => (nexted = true));
    return { nexted, status: out.status };
  };

  it('resets after the window and bounds memory', () => {
    let t = 0;
    const l = createIpRateLimiter({ max: 2, windowMs: 1000, now: () => t });
    expect(run(l, 'a').nexted).toBe(true);
    expect(run(l, 'a').nexted).toBe(true);
    expect(run(l, 'a').status).toBe(429);
    expect(run(l, 'b').nexted).toBe(true);
    t = 1000;
    expect(run(l, 'a').nexted).toBe(true);
    for (let i = 0; i < 12_000; i++) run(l, `ip${i}`); // must not throw or grow unbounded
  });
});
