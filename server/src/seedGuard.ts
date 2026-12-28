/**
 * The demo seed wipes (with --force) and fills collections with fake data and a well-known login
 * (admin@demo.com / demo1234). It must never run against a production deployment by accident,
 * so under NODE_ENV=production it needs an explicit RELAY_ALLOW_SEED=1.
 */
export function seedRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.NODE_ENV === 'production' && env.RELAY_ALLOW_SEED !== '1') {
    return 'Refusing to seed: NODE_ENV=production. Set RELAY_ALLOW_SEED=1 if you really mean it (it creates the demo login admin@demo.com / demo1234).';
  }
  return null;
}
