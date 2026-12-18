import { timingSafeEqual } from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { getDb } from '../db/client';
import { API_KEY_PREFIX, hashApiKey } from '../security/apiKeys';
import { asyncHandler } from './errors';

/**
 * Project API key authentication for /v1 (spec S5).
 *
 * The key arrives as `Authorization: Bearer rk_live_...`. Only sha256(key) is stored, so the
 * presented key is hashed and the project is found by an indexed lookup on `api_key_hash`; the
 * key is never compared as plaintext and no per-character comparison of a secret can leak timing.
 * The hashes are still compared with timingSafeEqual as a second line, in case the lookup is ever
 * replaced by something that matches loosely. A missing header, a wrong shape, an unknown key and
 * a revoked key are all the same 401, which says nothing about why. On success `req.project`
 * carries the project and organization ids, and every /v1 query is scoped by `req.project.id`.
 */

const KEY_SHAPE = /^rk_live_[0-9A-Za-z]{43}$/;
const INVALID = { error: 'Invalid API key' };

function equalHashes(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

export const requireApiKey = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  const header = req.headers.authorization;
  const key = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!key.startsWith(API_KEY_PREFIX) || !KEY_SHAPE.test(key)) {
    res.status(401).json(INVALID);
    return;
  }
  const hash = hashApiKey(key);
  const project = await getDb()
    .collection('projects')
    .findOne({ api_key_hash: hash }, { projection: { id: 1, organization_id: 1, api_key_hash: 1 } });
  if (!project || typeof project.api_key_hash !== 'string' || !equalHashes(project.api_key_hash, hash)) {
    res.status(401).json(INVALID);
    return;
  }
  req.project = { id: project.id as string, organization_id: project.organization_id as string };
  req.apiKeyHash = hash;
  next();
});
