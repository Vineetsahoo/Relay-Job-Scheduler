/**
 * Job handler registry.
 *
 * A real deployment would map `job.type` to real business logic (send an
 * email, process a video, call a webhook, etc). For this project, a small
 * set of demo handlers is provided so the whole lifecycle can be exercised
 * end-to-end without external dependencies. Add new handlers here and they
 * become immediately available as a `type` when creating jobs via the API.
 */

export interface JobContext {
  jobId: string;
  /** 1-based number of the attempt being run. */
  attempt: number;
  queueName: string;
  projectId: string;
  payload: Record<string, any>;
  /** Aborted on timeout ('timeout'), shutdown ('shutdown') or lost lease ('fenced_out'). */
  signal: AbortSignal;
  log: (message: string, level?: 'info' | 'warn' | 'error') => Promise<void>;
}

export type HandlerResult = { result?: unknown; httpStatus?: number } | void;
export type JobHandler = (ctx: JobContext) => Promise<HandlerResult>;

/** Permanent failure: no retry, the job goes straight to the dead letter queue. */
export class NonRetryableError extends Error {
  reason: string;
  httpStatus?: number;
  constructor(message: string, opts: { reason?: string; httpStatus?: number } = {}) {
    super(message);
    this.name = 'NonRetryableError';
    this.reason = opts.reason ?? 'non_retryable';
    this.httpStatus = opts.httpStatus;
  }
}

/** Transient failure; `retryAfterSeconds` overrides the policy delay (capped by max_delay). */
export class RetryableError extends Error {
  retryAfterSeconds?: number;
  httpStatus?: number;
  constructor(message: string, opts: { retryAfterSeconds?: number; httpStatus?: number } = {}) {
    super(message);
    this.name = 'RetryableError';
    this.retryAfterSeconds = opts.retryAfterSeconds;
    this.httpStatus = opts.httpStatus;
  }
}

/** Resolves after `ms`, or rejects with an AbortError as soon as `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abortError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export const handlers: Record<string, JobHandler> = {
  // Waits `payload.ms` (default 1000) then completes. Good for testing delays/concurrency.
  sleep: async (ctx) => {
    const ms = ctx.payload.ms ?? 1000;
    await ctx.log(`Sleeping for ${ms}ms`);
    await sleep(ms, ctx.signal);
    return { result: { slept_ms: ms } };
  },

  // Writes payload.message to the job log. Trivial smoke-test handler.
  log_message: async (ctx) => {
    await ctx.log(String(ctx.payload.message ?? '(no message provided)'));
    return { result: { logged: true } };
  },

  // Legacy demo job: GET by default, any non-2xx (4xx included) is retried. It now goes through
  // the SSRF guard (initial URL, every redirect, pinned DNS) and honours the abort signal.
  http_request: async (ctx) => {
    const url = ctx.payload.url;
    if (!url) throw new Error('payload.url is required for http_request jobs');
    // Loaded lazily: delivery/ssrf imports NonRetryableError from this module.
    const { legacyHttpRequest } = await import('../delivery/http');
    await ctx.log(`Requesting ${url}`);
    return legacyHttpRequest(ctx);
  },

  // Fails a configurable fraction of the time — used to demonstrate
  // retries / DLQ behavior in demos and tests.
  fail_randomly: async (ctx) => {
    const failRate = ctx.payload.fail_rate ?? 0.7;
    await ctx.log(`Rolling dice with fail_rate=${failRate}`);
    if (Math.random() < failRate) {
      throw new Error('Simulated random failure');
    }
    return { result: { succeeded: true } };
  },
};

export function getHandler(type: string): JobHandler | undefined {
  return handlers[type];
}

/** Adds or replaces a handler (used by tests; `http` is registered below). */
export function registerHandler(type: string, h: JobHandler): void {
  handlers[type] = h;
}

// The `http` job type, wired to the real signing secrets and the config-derived SSRF guard.
// delivery/http is imported on first use to avoid a load-time cycle with delivery/ssrf.
registerHandler('http', async (ctx) => {
  const { deliverHttp } = await import('../delivery/http');
  const { getSigningSecrets } = await import('../security/apiKeys');
  const { config } = await import('../config');
  const { getDb } = await import('../db/client');
  return deliverHttp(ctx, {
    getSigningSecrets: (projectId) => getSigningSecrets(getDb(), projectId),
    guard: { allowedHosts: config.allowedHosts, allowPrivate: config.allowPrivateTargets },
  });
});
