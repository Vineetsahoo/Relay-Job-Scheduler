import { Request, Response, NextFunction, CookieOptions } from 'express';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/client';
import { config } from '../config';

/**
 * Dashboard sessions (spec S9).
 *
 * A session is a row in `sessions` plus a signed token that names it (`sid`). The browser gets the
 * token in an HttpOnly cookie, so page scripts cannot read it; command-line callers can send the
 * same token as a Bearer header. The row is what makes sign-out real: deleting it ends the session
 * on the next request, wherever the token has been copied to.
 *
 * Tokens are HS256 JWTs signed with JWT_SECRET (at least 32 bytes, enforced by config). The
 * algorithm is pinned on both sides, and a token without `exp` or `sid` is refused even if its
 * signature is valid. Every token failure is the same 401 and says nothing about why.
 *
 * CSRF: the cookie is SameSite=Lax, and a request that changes something with the cookie must also
 * carry X-Relay-Client. A cross-site form cannot set a custom header, and cross-origin scripts are
 * stopped by the CORS preflight. Bearer requests do not need it: browsers never attach them alone.
 */

const ALGORITHM = 'HS256';
export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
export const SESSION_COOKIE = 'relay_session';
export const CSRF_HEADER = 'x-relay-client';
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function cookieOptions(req: Request): CookieOptions {
  // req.secure honours X-Forwarded-Proto only when TRUST_PROXY is set.
  return { httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/api' };
}

/** One named cookie from the raw header; undefined when absent or not decodable. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function tokenFrom(req: Request): { token: string; viaCookie: boolean } | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return { token: header.slice('Bearer '.length), viaCookie: false };
  const cookie = readCookie(req.headers.cookie, SESSION_COOKIE);
  return cookie ? { token: cookie, viaCookie: true } : null;
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const found = tokenFrom(req);
  if (!found) return res.status(401).json({ error: 'Sign in to continue' });
  if (found.viaCookie && !SAFE_METHODS.has(req.method) && !req.headers[CSRF_HEADER]) {
    return res.status(403).json({ error: 'Missing X-Relay-Client header' });
  }

  let claims: { id: string; email: string; sid: string };
  try {
    const decoded = jwt.verify(found.token, config.jwtSecret, { algorithms: [ALGORITHM] }) as jwt.JwtPayload;
    if (typeof decoded.exp !== 'number' || typeof decoded.id !== 'string' || typeof decoded.email !== 'string' || typeof decoded.sid !== 'string') {
      throw new Error('incomplete claims');
    }
    claims = { id: decoded.id, email: decoded.email, sid: decoded.sid };
  } catch (_err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  try {
    const session = await getDb()
      .collection('sessions')
      .findOne({ id: claims.sid, user_id: claims.id, expires_at: { $gt: new Date() } }, { projection: { id: 1 } });
    if (!session) return res.status(401).json({ error: 'Invalid or expired token' });
  } catch (err) {
    return next(err);
  }
  req.user = { id: claims.id, email: claims.email };
  req.sessionId = claims.sid;
  next();
}

export function signToken(payload: { id: string; email: string; sid: string }): string {
  return jwt.sign({ id: payload.id, email: payload.email, sid: payload.sid }, config.jwtSecret, {
    algorithm: ALGORITHM,
    expiresIn: SESSION_TTL_MS / 1000,
  });
}

/** Records a session for the user and returns its token. */
export async function createSession(user: { id: string; email: string }, userAgent?: string): Promise<string> {
  const now = new Date();
  const sid = uuidv4();
  await getDb().collection('sessions').insertOne({
    id: sid,
    user_id: user.id,
    user_agent: (userAgent ?? '').slice(0, 200),
    created_at: now,
    expires_at: new Date(now.getTime() + SESSION_TTL_MS),
  });
  return signToken({ ...user, sid });
}

/** Starts a session, sets the cookie, and returns the token for callers that keep it themselves. */
export async function startSession(req: Request, res: Response, user: { id: string; email: string }): Promise<string> {
  const token = await createSession(user, req.headers['user-agent']);
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions(req), maxAge: SESSION_TTL_MS });
  return token;
}

export function clearSessionCookie(req: Request, res: Response): void {
  res.clearCookie(SESSION_COOKIE, cookieOptions(req));
}
