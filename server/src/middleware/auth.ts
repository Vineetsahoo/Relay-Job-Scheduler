import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';

/**
 * Dashboard session tokens (spec S9).
 *
 * Tokens are HS256 JWTs signed with JWT_SECRET (at least 32 bytes, enforced by config).
 * The algorithm is pinned on both sides: signToken always writes HS256, and verify only
 * accepts ['HS256'], so `alg: none` and a different HMAC size cannot be negotiated by the
 * client. A token without an `exp` claim is rejected even if its signature is valid, so a
 * leaked token cannot live forever. Every failure is the same 401 and says nothing about why.
 */

const ALGORITHM = 'HS256';
const TOKEN_TTL = '7d';

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or malformed Authorization header' });
  }

  const token = header.slice('Bearer '.length);
  try {
    const decoded = jwt.verify(token, config.jwtSecret, { algorithms: [ALGORITHM] }) as jwt.JwtPayload;
    if (typeof decoded.exp !== 'number' || typeof decoded.id !== 'string' || typeof decoded.email !== 'string') {
      throw new Error('incomplete claims');
    }
    req.user = { id: decoded.id, email: decoded.email };
    next();
  } catch (_err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

export function signToken(payload: { id: string; email: string }): string {
  return jwt.sign({ id: payload.id, email: payload.email }, config.jwtSecret, {
    algorithm: ALGORITHM,
    expiresIn: TOKEN_TTL,
  });
}
