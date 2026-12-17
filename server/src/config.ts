import os from 'os';

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

export interface Config {
  jwtSecret: string;
  encryptionKey: Buffer;
  allowedHosts: string[];
  allowPrivateTargets: boolean;
  dashboardOrigin: string;
  metricsToken: string;
  workerMetricsPort: number;
  allowRegistration: 'true' | 'false' | 'always';
  v1RateLimitPerSec: number;
  /** Express `trust proxy`: false (default), true, or the number of proxy hops in front of the API. */
  trustProxy: boolean | number;
  mongoUri: string;
  mongoDb: string;
  port: number;
  workerName: string;
  concurrency: number;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
}

// Deterministic secrets used only when NODE_ENV=test and none are supplied.
const TEST_JWT_SECRET = 'test-jwt-secret-0123456789-abcdefghijklmnop';
const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 0x42).toString('base64');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const isTest = env.NODE_ENV === 'test';

  const int = (name: string, def: number, min = 0): number => {
    const raw = env[name];
    if (raw === undefined || raw === '') return def;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) {
      problems.push(`${name} must be an integer >= ${min}`);
      return def;
    }
    return n;
  };

  // JWT_SECRET
  let jwtSecret = env.JWT_SECRET || (isTest ? TEST_JWT_SECRET : '');
  if (!jwtSecret) {
    problems.push('JWT_SECRET is required');
  } else if (Buffer.byteLength(jwtSecret) < 32) {
    problems.push('JWT_SECRET must be at least 32 bytes');
    jwtSecret = '';
  }

  // RELAY_ENCRYPTION_KEY
  let encryptionKey = Buffer.alloc(0);
  const rawKey = env.RELAY_ENCRYPTION_KEY || (isTest ? TEST_ENCRYPTION_KEY : '');
  if (!rawKey) {
    problems.push('RELAY_ENCRYPTION_KEY is required');
  } else {
    encryptionKey = Buffer.from(rawKey, 'base64');
    if (encryptionKey.length !== 32) {
      problems.push('RELAY_ENCRYPTION_KEY must be base64 decoding to exactly 32 bytes');
    }
  }

  const allowRegistration = env.ALLOW_REGISTRATION || 'true';
  if (!['true', 'false', 'always'].includes(allowRegistration)) {
    problems.push('ALLOW_REGISTRATION must be one of true, false, always');
  }

  const allowPrivate = env.RELAY_ALLOW_PRIVATE_TARGETS || 'false';
  if (!['true', 'false'].includes(allowPrivate)) {
    problems.push('RELAY_ALLOW_PRIVATE_TARGETS must be true or false');
  }

  // TRUST_PROXY decides whether X-Forwarded-For is believed (it feeds req.ip and the login rate limit).
  let trustProxy: boolean | number = false;
  const rawTrust = (env.TRUST_PROXY ?? '').trim().toLowerCase();
  if (rawTrust === 'true') trustProxy = true;
  else if (rawTrust !== '' && rawTrust !== 'false') {
    const hops = Number(rawTrust);
    if (Number.isInteger(hops) && hops >= 0) trustProxy = hops === 0 ? false : hops;
    else problems.push('TRUST_PROXY must be true, false or a number of proxy hops');
  }

  const config: Config = {
    jwtSecret,
    encryptionKey,
    allowedHosts: (env.RELAY_ALLOWED_HOSTS ?? '')
      .split(',')
      .map((h) => h.trim())
      .filter(Boolean),
    allowPrivateTargets: allowPrivate === 'true',
    dashboardOrigin: env.DASHBOARD_ORIGIN || 'http://localhost:5173',
    metricsToken: env.METRICS_TOKEN ?? '',
    workerMetricsPort: int('WORKER_METRICS_PORT', 9464),
    allowRegistration: allowRegistration as Config['allowRegistration'],
    v1RateLimitPerSec: int('V1_RATE_LIMIT_PER_SEC', 50, 1),
    trustProxy,
    mongoUri: env.MONGODB_URI || 'mongodb://localhost:27017',
    mongoDb: env.MONGODB_DB || 'job_scheduler',
    port: int('PORT', 4000),
    workerName: env.WORKER_NAME || `worker-${os.hostname()}-${process.pid}`,
    concurrency: int('WORKER_CONCURRENCY', 5, 1),
    pollIntervalMs: int('POLL_INTERVAL_MS', 2000, 1),
    heartbeatIntervalMs: int('HEARTBEAT_INTERVAL_MS', 5000, 1),
  };

  if (problems.length) throw new ConfigError(problems);
  return config;
}

let cached: Config | undefined;

/** Lazily loaded singleton: loadConfig() runs on first property access. */
export const config: Config = new Proxy({} as Config, {
  get(_t, prop) {
    cached ??= loadConfig();
    return cached[prop as keyof Config];
  },
  has(_t, prop) {
    cached ??= loadConfig();
    return prop in cached;
  },
  ownKeys() {
    cached ??= loadConfig();
    return Reflect.ownKeys(cached);
  },
  getOwnPropertyDescriptor(_t, prop) {
    cached ??= loadConfig();
    return Object.getOwnPropertyDescriptor(cached, prop);
  },
});

/** For entrypoints: validate config now and exit with a readable message on failure. */
export function loadConfigOrExit(): Config {
  try {
    cached ??= loadConfig();
    return cached;
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(`[config] ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}
