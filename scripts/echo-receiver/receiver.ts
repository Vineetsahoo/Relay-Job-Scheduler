import http from 'http';
import { verifySignature } from './verify';

export interface Delivery {
  job_id: string;
  attempt: number;
  queue: string;
  signature_valid: boolean;
  status: number;
  bytes: number;
}

export interface ReceiverOptions {
  secret: string;
  failRate: number;
  /** Called once per delivery, after the status is decided. Default: one JSON line on stdout. */
  onDelivery?: (d: Delivery) => void;
  random?: () => number;
  /** Uniform random response delay in ms [min, max]; default none. Lets a chaos test kill in-flight attempts. */
  latencyMs?: [number, number];
}

const MAX_BODY = 1024 * 1024;

/**
 * POST /hook: 401 on a bad or missing signature, 500 with probability failRate, 200 otherwise.
 * GET /health: unauthenticated liveness for the container healthcheck.
 */
export function createEchoServer(opts: ReceiverOptions): http.Server {
  const rand = opts.random ?? Math.random;
  const log = opts.onDelivery ?? ((d: Delivery) => console.log(JSON.stringify({ time: new Date().toISOString(), ...d })));
  return http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.end('ok');
      return;
    }
    if (req.method !== 'POST' || !(req.url ?? '').startsWith('/hook')) {
      res.statusCode = 404;
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const h = req.headers;
      const valid = size <= MAX_BODY && verifySignature(h['relay-signature'] as string | undefined, opts.secret, h['relay-timestamp'] as string | undefined, body);
      const status = !valid ? 401 : rand() < opts.failRate ? 500 : 200;
      log({
        job_id: String(h['relay-job-id'] ?? ''),
        attempt: Number(h['relay-attempt'] ?? 0),
        queue: String(h['relay-queue'] ?? ''),
        signature_valid: valid,
        status,
        bytes: size,
      });
      const [lo, hi] = opts.latencyMs ?? [0, 0];
      const delay = hi > lo ? lo + rand() * (hi - lo) : lo;
      setTimeout(() => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: status === 200 }));
      }, delay);
    });
  });
}
