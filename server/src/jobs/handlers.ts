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

  // Performs a real outbound HTTP request — demonstrates a realistic job type.
  http_request: async (ctx) => {
    const url = ctx.payload.url;
    if (!url) throw new Error('payload.url is required for http_request jobs');
    await ctx.log(`Requesting ${url}`);
    const res = await fetch(url, { method: ctx.payload.method ?? 'GET', signal: ctx.signal });
    await ctx.log(`Response status: ${res.status}`);
    if (!res.ok) throw new Error(`HTTP request failed with status ${res.status}`);
    return { result: { status: res.status }, httpStatus: res.status };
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

/** Adds or replaces a handler (used by `http` in Phase 4 and by tests). */
export function registerHandler(type: string, h: JobHandler): void {
  handlers[type] = h;
}
