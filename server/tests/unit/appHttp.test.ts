import request from 'supertest';
import { createApp, AppConfig } from '../../src/app';
import { forgeToken } from '../helpers/api';
import { createIpRateLimiter, createEmailRateLimiter, clientKey } from '../../src/middleware/ipRateLimit';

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
    expect(await status(forgeToken({ algorithm: 'HS256', expiresIn: '1h', payload: { id: 'u', email: 'u@example.com' } }))).toBe(401); // no session
    expect(await status(forgeToken({ algorithm: 'HS256', expiresIn: '1h', secret: 'z'.repeat(40) }))).toBe(401);
    expect(await status(forgeToken({ algorithm: 'HS256', expiresIn: -10 }))).toBe(401);
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(
      JSON.stringify({ id: 'u', email: 'u@example.com', sid: 's', exp: Math.floor(Date.now() / 1000) + 3600 })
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

  it('login and register have separate buckets, and register is limited too', async () => {
    const app = createApp(cfg());
    for (let i = 0; i < 11; i++) await badLogin(app); // login is now exhausted
    // Register still answers (400 for the empty body), so it has its own bucket...
    for (let i = 0; i < 10; i++) expect((await request(app).post('/api/auth/register').send({})).status).toBe(400);
    // ...and it has a limiter of its own: this fails if register were unlimited.
    expect((await request(app).post('/api/auth/register').send({})).status).toBe(429);
  });

  it('login is also limited per email across IPs (case-insensitive)', async () => {
    const app = createApp(cfg({ trustProxy: 1 }));
    const attempt = (ip: string, email: string) =>
      request(app).post('/api/auth/login').set('X-Forwarded-For', ip).send({ email, password: '' });
    for (let i = 0; i < 10; i++) expect((await attempt(`198.51.100.${i}`, i % 2 ? 'Victim@Example.com' : 'victim@example.com')).status).toBe(400);
    expect((await attempt('198.51.100.200', 'VICTIM@example.com')).status).toBe(429);
    expect((await attempt('198.51.100.201', 'other@example.com')).status).toBe(400);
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

describe('clientKey', () => {
  it('uses IPv4 as is and unwraps IPv4-mapped IPv6', () => {
    expect(clientKey('1.2.3.4')).toBe('1.2.3.4');
    expect(clientKey('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(clientKey('::ffff:102:304')).toBe('1.2.3.4');
  });
  it('maps every IPv6 address in one /64 to the same key, and different /64s apart', () => {
    const a = clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    expect(clientKey('2001:db8:1:2::1')).toBe(a);
    expect(clientKey('2001:0db8:0001:0002:ffff:ffff:ffff:ffff')).toBe(a);
    expect(clientKey('2001:db8:1:3::1')).not.toBe(a);
  });
  it('falls back to the raw string or "unknown"', () => {
    expect(clientKey('not-an-ip')).toBe('not-an-ip');
    expect(clientKey(undefined)).toBe('unknown');
  });
});

describe('createEmailRateLimiter', () => {
  it('ignores requests without an email', () => {
    let nexted = 0;
    const l = createEmailRateLimiter({ max: 1, windowMs: 1000 });
    for (let i = 0; i < 3; i++) l({ body: {} } as any, {} as any, () => nexted++);
    l.stop();
    expect(nexted).toBe(3);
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
    l.stop();
  });

  it('shares one bucket across an IPv6 /64 and across mapped/plain IPv4', () => {
    const l = createIpRateLimiter({ max: 2, windowMs: 1000, now: () => 0 });
    expect(run(l, '2001:db8:1:2::1').nexted).toBe(true);
    expect(run(l, '2001:db8:1:2::2').nexted).toBe(true);
    expect(run(l, '2001:db8:1:2:ffff::9').status).toBe(429);
    expect(run(l, '1.2.3.4').nexted).toBe(true);
    expect(run(l, '::ffff:1.2.3.4').nexted).toBe(true);
    expect(run(l, '1.2.3.4').status).toBe(429);
    l.stop();
  });

  it('at the cap evicts the soonest-ending window, not a live attacker key picked at random', () => {
    let t = 0;
    const l = createIpRateLimiter({ max: 1, windowMs: 1000, now: () => t });
    run(l, '9.9.9.9');
    expect(run(l, '9.9.9.9').status).toBe(429);
    for (let i = 0; i < 10_000; i++) {
      t = 1; // all later windows end after 9.9.9.9's, which is the earliest and so the one evicted
      run(l, `ip${i}`);
    }
    expect(run(l, '9.9.9.9').nexted).toBe(true); // evicted: its window was the soonest to end
    l.stop();
  });
});
