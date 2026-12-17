import { Db } from 'mongodb';
import { v4 as uuidv4 } from 'uuid';
import jwt from 'jsonwebtoken';
import { signToken } from '../../src/middleware/auth';
import { config } from '../../src/config';

/** Inserts a user who is a member of `orgId` with `role`, and returns a valid bearer token. */
export async function addMember(db: Db, orgId: string, role: 'owner' | 'admin' | 'member') {
  const user = {
    id: uuidv4(),
    name: `${role} user`,
    email: `${role}-${uuidv4()}@example.com`,
    password_hash: 'x',
    created_at: new Date(),
  };
  await db.collection('users').insertOne(user);
  await db.collection('organization_members').insertOne({
    organization_id: orgId,
    user_id: user.id,
    role,
    joined_at: new Date(),
  });
  return { user, token: signToken({ id: user.id, email: user.email }) };
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** A token signed by hand, to test what requireAuth refuses. */
export function forgeToken(opts: jwt.SignOptions & { payload?: object; secret?: string }): string {
  const { payload = { id: 'u', email: 'u@example.com' }, secret = config.jwtSecret, ...rest } = opts;
  return jwt.sign(payload, secret, rest);
}
