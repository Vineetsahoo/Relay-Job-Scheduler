import request from 'supertest';
import { Db } from 'mongodb';
import { startTestDb, resetDb, stopTestDb, testDbConnection } from '../helpers/db';
import { createApp, AppConfig } from '../../src/app';
import { connectDb, closeDb } from '../../src/db/client';
import { ensureIndexes } from '../../src/db/indexes';
import { resetPassword } from '../../src/resetPassword';

const cfg = (over: Partial<AppConfig> = {}): AppConfig => ({
  dashboardOrigin: 'http://localhost:5173',
  trustProxy: false,
  allowRegistration: 'always',
  ...over,
});
const ADA = { name: 'Ada', email: 'Ada@Example.com', password: 'correct horse', organization_name: 'Engines' };
const CSRF = { 'X-Relay-Client': 'dashboard' };
const cookieOf = (res: request.Response) => String(res.headers['set-cookie'][0]).split(';')[0];

describe('dashboard sessions', () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    db = await startTestDb();
    await ensureIndexes(db);
    const { uri, name } = testDbConnection();
    await connectDb(uri, name);
  }, 120000);
  afterAll(async () => {
    await closeDb();
    await stopTestDb();
  });
  beforeEach(async () => {
    await resetDb(db);
    app = createApp(cfg()); // fresh rate-limit buckets
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const register = (over = {}) => request(app).post('/api/auth/register').send({ ...ADA, ...over });
  const login = (email: string, password: string) => request(app).post('/api/auth/login').send({ email, password });
  const me = (cookie: string) => request(app).get('/api/auth/me').set('Cookie', cookie);

  it('sign-up sets an HttpOnly SameSite cookie that /me accepts, and stores the email lower-case', async () => {
    const res = await register();
    expect(res.status).toBe(201);
    const raw = res.headers['set-cookie'][0];
    expect(raw).toMatch(/^relay_session=.+HttpOnly/);
    expect(raw).toMatch(/SameSite=Lax/);
    expect(raw).not.toMatch(/Secure/); // plain http here
    const who = await me(cookieOf(res));
    expect(who.status).toBe(200);
    expect(who.body.user).toMatchObject({ name: 'Ada', email: 'ada@example.com' });
    expect(JSON.stringify(who.body)).not.toContain('password');
  });

  it('the cookie is Secure when the trusted proxy says the visitor used https', async () => {
    app = createApp(cfg({ trustProxy: 1 }));
    const res = await request(app).post('/api/auth/register').set('X-Forwarded-Proto', 'https').send(ADA);
    expect(res.headers['set-cookie'][0]).toMatch(/Secure/);
  });

  it('login ignores email case; a wrong password and an unknown email look the same', async () => {
    await register();
    expect((await login('ADA@example.com', ADA.password)).status).toBe(200);
    const wrong = await login('ada@example.com', 'nope-nope');
    const unknown = await login('nobody@example.com', 'nope-nope');
    expect([wrong.status, unknown.status]).toEqual([401, 401]);
    expect(wrong.body).toEqual(unknown.body);
  });

  it('an account stored with a mixed-case email before v5 can still sign in', async () => {
    await register();
    await db.collection('users').updateOne({}, { $set: { email: 'Ada@Example.com' } });
    expect((await login('Ada@Example.com', ADA.password)).status).toBe(200);
  });

  it('a write with only the cookie needs X-Relay-Client; a Bearer write does not', async () => {
    const reg = await register();
    const cookie = cookieOf(reg);
    const body = { name: 'P', organization_id: reg.body.organization.id };
    expect((await request(app).post('/api/projects').set('Cookie', cookie).send(body)).status).toBe(403);
    expect((await request(app).post('/api/projects').set('Cookie', cookie).set(CSRF).send(body)).status).toBe(201);
    expect((await request(app).post('/api/projects').set('Authorization', `Bearer ${reg.body.token}`).send(body)).status).toBe(201);
  });

  it('signing out ends the session on the server, for the cookie and any copy of the token', async () => {
    const reg = await register();
    const cookie = cookieOf(reg);
    const out = await request(app).post('/api/auth/logout').set('Cookie', cookie).set(CSRF);
    expect(out.status).toBe(204);
    expect(out.headers['set-cookie'][0]).toMatch(/relay_session=;/);
    expect((await me(cookie)).status).toBe(401);
    expect((await request(app).get('/api/organizations').set('Authorization', `Bearer ${reg.body.token}`)).status).toBe(401);
  });

  it('changing the password needs the current one, ends other sessions and keeps this one', async () => {
    const here = cookieOf(await register());
    const there = cookieOf(await login(ADA.email, ADA.password));
    const change = (current_password: string, new_password: string) =>
      request(app).post('/api/auth/password').set('Cookie', here).set(CSRF).send({ current_password, new_password });
    expect((await change('wrong-one', 'a brand new one')).status).toBe(403);
    expect((await change(ADA.password, 'short')).status).toBe(400);
    expect((await change(ADA.password, 'a brand new one')).body).toEqual({ ended: 1 });
    expect((await me(here)).status).toBe(200);
    expect((await me(there)).status).toBe(401);
    expect((await login(ADA.email, ADA.password)).status).toBe(401);
    expect((await login(ADA.email, 'a brand new one')).status).toBe(200);
  });

  it('lists only my sessions, marks the current one, and can end the others', async () => {
    const mine = cookieOf(await register());
    await login(ADA.email, ADA.password);
    const bob = cookieOf(await register({ email: 'bob@example.com' }));
    const list = await request(app).get('/api/auth/sessions').set('Cookie', mine);
    expect(list.body.data).toHaveLength(2);
    expect(list.body.data.filter((s: any) => s.current)).toHaveLength(1);
    expect((await request(app).post('/api/auth/logout-others').set('Cookie', mine).set(CSRF)).body).toEqual({ ended: 1 });
    expect((await me(mine)).status).toBe(200);
    expect((await me(bob)).status).toBe(200);
  });

  it('/config follows ALLOW_REGISTRATION', async () => {
    const state = async (allowRegistration: AppConfig['allowRegistration']) =>
      (await request(createApp(cfg({ allowRegistration }))).get('/api/auth/config')).body.registration;
    expect(await state('true')).toBe('open');
    expect(await state('false')).toBe('closed');
    await register();
    expect(await state('true')).toBe('closed');
    expect(await state('always')).toBe('open');
  });

  it('refuses a password longer than bcrypt reads, and one equal to the email', async () => {
    expect((await register({ password: 'x'.repeat(73) })).body.details[0].path).toBe('password');
    expect((await register({ password: 'ada@example.com' })).body.details[0].path).toBe('password');
  });

  it('two simultaneous sign-ups for one address: one 201, one 409', async () => {
    const res = await Promise.all([register(), register()]);
    expect(res.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('the reset script sets a working password and ends every session', async () => {
    const cookie = cookieOf(await register());
    expect(await resetPassword(db, 'nobody@example.com')).toBeNull();
    const pw = await resetPassword(db, 'ADA@example.com');
    expect((await me(cookie)).status).toBe(401);
    expect((await login(ADA.email, pw!)).status).toBe(200);
  });
});
