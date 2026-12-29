import { Router, RequestHandler } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/client';
import { clearSessionCookie, requireAuth, startSession } from '../middleware/auth';
import { asyncHandler, ApiError } from '../middleware/errors';
import { Config } from '../config';
import { toPublicSession, toPublicUser } from '../security/publicShapes';

/**
 * Auth routes (spec S8, S10). Registration is gated by ALLOW_REGISTRATION: `always` is open,
 * `true` is open only while the install has no users (the first user bootstraps it), `false`
 * is closed. The count-then-insert is not atomic, so two simultaneous first registrations
 * can both pass; that needs two requests in the same millisecond on an empty install.
 * Login and registration each get their own per-IP limiter from the app factory.
 *
 * Emails are stored lower-case. Accounts created before that rule keep working: login tries the
 * address as typed first, then its lower-case form.
 */

// bcrypt reads only the first 72 bytes, so a longer password would be silently shortened.
const MAX_PASSWORD_BYTES = 72;
const newPassword = z
  .string()
  .min(8, 'Use at least 8 characters')
  .refine((p) => Buffer.byteLength(p) <= MAX_PASSWORD_BYTES, `Use at most ${MAX_PASSWORD_BYTES} bytes`);

const DUPLICATE_KEY = 11000;

// Compared against when the email is unknown, so a miss costs the same as a wrong password.
const DUMMY_HASH = bcrypt.hashSync('relay-dummy-password', 10);

export interface AuthRouterOptions {
  allowRegistration: Config['allowRegistration'];
  /** Run in order before the login handler (per IP, then per account). */
  loginLimiter: RequestHandler[];
  registerLimiter: RequestHandler;
  passwordLimiter: RequestHandler;
}

export function createAuthRouter(opts: AuthRouterOptions): Router {
  const router = Router();

  const registerSchema = z
    .object({
      name: z.string().trim().min(1, 'Enter your name').max(255),
      email: z.string().trim().toLowerCase().email().max(254),
      password: newPassword,
      organization_name: z.string().trim().min(1, 'Enter an organization name').max(255),
    })
    .refine((b) => b.password.toLowerCase() !== b.email, { path: ['password'], message: 'Do not use your email as the password' });

  async function registrationOpen(): Promise<boolean> {
    if (opts.allowRegistration === 'always') return true;
    if (opts.allowRegistration === 'false') return false;
    return (await getDb().collection('users').countDocuments({}, { limit: 1 })) === 0;
  }

  // GET /api/auth/config: what the sign-in page needs before anyone is signed in.
  router.get(
    '/config',
    asyncHandler(async (_req, res) => {
      res.json({ registration: (await registrationOpen()) ? 'open' : 'closed' });
    })
  );

  // POST /api/auth/register — creates a user AND their first organization.
  router.post(
    '/register',
    opts.registerLimiter,
    asyncHandler(async (req, res) => {
      const body = registerSchema.parse(req.body);
      const db = getDb();

      if (!(await registrationOpen())) throw new ApiError(403, 'Registration is closed');

      const existing = await db.collection('users').findOne({ email: body.email });
      if (existing) {
        throw new ApiError(409, 'A user with that email already exists');
      }

      const passwordHash = await bcrypt.hash(body.password, 10);
      const now = new Date();

      const userId = uuidv4();
      const orgId = uuidv4();

      const user = { id: userId, name: body.name, email: body.email, password_hash: passwordHash, created_at: now };
      const org = { id: orgId, name: body.organization_name, created_by: userId, created_at: now };
      const member = { organization_id: orgId, user_id: userId, role: 'owner', joined_at: now };

      // MongoDB doesn't have cross-collection transactions without a replica set,
      // but these are independent inserts — if one fails the error propagates.
      try {
        await db.collection('users').insertOne(user);
      } catch (err) {
        // Two sign-ups for one address at the same moment: the unique index lets one through.
        if ((err as { code?: number }).code === DUPLICATE_KEY) throw new ApiError(409, 'A user with that email already exists');
        throw err;
      }
      await db.collection('organizations').insertOne(org);
      await db.collection('organization_members').insertOne(member);

      const token = await startSession(req, res, { id: userId, email: body.email });
      res.status(201).json({
        user: toPublicUser(user),
        organization: { id: org.id, name: org.name },
        token,
      });
    })
  );

  const loginSchema = z.object({
    email: z.string().trim().email(),
    password: z.string().min(1),
  });

  // POST /api/auth/login
  router.post(
    '/login',
    opts.loginLimiter,
    asyncHandler(async (req, res) => {
      const body = loginSchema.parse(req.body);
      const db = getDb();

      const users = db.collection('users');
      const user = (await users.findOne({ email: body.email })) ?? (await users.findOne({ email: body.email.toLowerCase() }));
      const valid = await bcrypt.compare(body.password, (user?.password_hash as string | undefined) ?? DUMMY_HASH);
      if (!user) throw new ApiError(401, 'Invalid email or password');
      if (!valid) throw new ApiError(401, 'Invalid email or password');

      const token = await startSession(req, res, { id: user.id as string, email: user.email as string });
      res.json({
        user: toPublicUser(user),
        token,
      });
    })
  );

  // GET /api/auth/me: who the session belongs to. The dashboard calls it once on load.
  router.get(
    '/me',
    requireAuth,
    asyncHandler(async (req, res) => {
      const user = await getDb().collection('users').findOne({ id: req.user!.id });
      if (!user) throw new ApiError(401, 'Invalid or expired token');
      res.json({ user: toPublicUser(user) });
    })
  );

  // POST /api/auth/logout: ends this session on the server, then drops the cookie.
  router.post(
    '/logout',
    requireAuth,
    asyncHandler(async (req, res) => {
      await getDb().collection('sessions').deleteOne({ id: req.sessionId, user_id: req.user!.id });
      clearSessionCookie(req, res);
      res.status(204).end();
    })
  );

  // GET /api/auth/sessions: where this account is signed in, newest first.
  router.get(
    '/sessions',
    requireAuth,
    asyncHandler(async (req, res) => {
      const rows = await getDb()
        .collection('sessions')
        .find({ user_id: req.user!.id, expires_at: { $gt: new Date() } })
        .sort({ created_at: -1 })
        .limit(50)
        .toArray();
      res.json({ data: rows.map((s) => toPublicSession(s, req.sessionId)) });
    })
  );

  // POST /api/auth/logout-others: ends every session of this account except the caller's.
  router.post(
    '/logout-others',
    requireAuth,
    asyncHandler(async (req, res) => {
      const out = await getDb().collection('sessions').deleteMany({ user_id: req.user!.id, id: { $ne: req.sessionId } });
      res.json({ ended: out.deletedCount });
    })
  );

  const passwordSchema = z.object({ current_password: z.string().min(1), new_password: newPassword });

  // POST /api/auth/password: needs the current password, and ends every other session.
  router.post(
    '/password',
    requireAuth,
    opts.passwordLimiter,
    asyncHandler(async (req, res) => {
      const body = passwordSchema.parse(req.body);
      const db = getDb();
      const user = await db.collection('users').findOne({ id: req.user!.id });
      if (!user || !(await bcrypt.compare(body.current_password, user.password_hash as string))) {
        throw new ApiError(403, 'Current password is wrong');
      }
      await db.collection('users').updateOne({ id: user.id }, { $set: { password_hash: await bcrypt.hash(body.new_password, 10) } });
      const out = await db.collection('sessions').deleteMany({ user_id: user.id, id: { $ne: req.sessionId } });
      res.json({ ended: out.deletedCount });
    })
  );

  return router;
}
