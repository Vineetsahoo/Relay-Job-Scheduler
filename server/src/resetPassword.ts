import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import dotenv from 'dotenv';
import { Db } from 'mongodb';
import { connectDb, closeDb } from './db/client';

dotenv.config();

/**
 * Password recovery for a self-hosted install. Relay sends no email, so whoever can reach the
 * server resets the password from there:
 *
 *   npm run reset-password -- ada@example.com
 *   docker compose run --rm api dist/resetPassword.js ada@example.com
 *
 * Sets a random password, prints it once, and ends every session of the account.
 */
export async function resetPassword(db: Db, email: string): Promise<string | null> {
  const users = db.collection('users');
  const user = (await users.findOne({ email })) ?? (await users.findOne({ email: email.toLowerCase() }));
  if (!user) return null;
  const password = crypto.randomBytes(15).toString('base64url');
  await users.updateOne({ id: user.id }, { $set: { password_hash: await bcrypt.hash(password, 10) } });
  await db.collection('sessions').deleteMany({ user_id: user.id });
  return password;
}

async function main(): Promise<number> {
  const email = process.argv[2]?.trim();
  if (!email) {
    console.error('Usage: npm run reset-password -- <email>');
    return 1;
  }
  const db = await connectDb(
    process.env.MONGODB_URI || 'mongodb://localhost:27017',
    process.env.MONGODB_DB || 'job_scheduler'
  );
  const password = await resetPassword(db, email);
  await closeDb();
  if (!password) {
    console.error(`No user with the email ${email}`);
    return 1;
  }
  console.log(`New password for ${email} (shown once): ${password}`);
  console.log('Sign in with it, then change it in Settings.');
  return 0;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error('[reset-password] failed:', err instanceof Error ? err.message : err);
      process.exit(1);
    }
  );
}
