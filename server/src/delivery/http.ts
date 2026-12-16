import { z } from 'zod';
import { fetch, Agent } from 'undici';
import { Db } from 'mongodb';
import { JobContext, HandlerResult, NonRetryableError, RetryableError } from '../jobs/handlers';
import { assertUrlAllowed, createGuardedDispatcher, GuardOptions, SsrfBlockedError } from './ssrf';
import { buildSignatureHeader } from './signing';
import { mergeHeaders, userHeadersSchema } from './headers';
import { readCapped, parseRetryAfter } from './body';
import { decryptString } from '../security/crypto';
import { config } from '../config';

/**
 * The `http` job type: one signed delivery attempt (spec 6.6, R4, S2, S3, S6, S9).
 *
 * Invariants: (1) assertUrlAllowed runs on the initial URL and on every redirect
 * target before any I/O, and every request goes through the guarded dispatcher
 * (IP-literal hosts skip its lookup, so both layers are needed). Redirects are
 * never followed by fetch; at most 3 are followed here. (2) Stored headers are
 * untrusted: they are decrypted and re-validated with userHeadersSchema at
 * delivery time. They are dropped on a cross-origin redirect. (3) The signature
 * covers the exact Buffer that is sent. (4) The response is read through
 * readCapped, so memory is bounded. (5) The dispatcher is destroyed in `finally`
 * and the only timer is the runner's, so an attempt leaves no socket or timer.
 * (6) An abort is rethrown untouched so the runner classifies it as timeout,
 * shutdown or fenced_out.
 */

const MAX_REDIRECTS = 3;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

export const httpPayloadSchema = z.object({
  url: z
    .string()
    .max(2048)
    .refine((u) => {
      try {
        const p = new URL(u).protocol;
        return p === 'http:' || p === 'https:';
      } catch {
        return false;
      }
    }, 'url must be an http or https URL'),
  method: z.enum(METHODS).default('POST'),
  headers: userHeadersSchema.optional(),
  body: z.unknown().optional(),
  timeout_seconds: z.number().int().min(1).max(900).optional(),
});

export interface HttpDeps {
  getSigningSecrets(projectId: string): Promise<string[]>;
  guard: GuardOptions;
}

function findCause<T extends Error>(err: unknown, ctor: new (...a: any[]) => T): T | undefined {
  for (let e: any = err, i = 0; e && i < 5; e = e.cause, i++) if (e instanceof ctor) return e;
  return undefined;
}

function loadUserHeaders(payload: Record<string, any>): Record<string, string> {
  const enc = payload.headers_enc;
  if (enc === undefined || enc === null) return {};
  try {
    if (typeof enc !== 'string') throw new Error('headers_enc is not a string');
    const parsed = userHeadersSchema.safeParse(JSON.parse(decryptString(enc)));
    if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? 'invalid');
    return parsed.data;
  } catch (err: any) {
    throw new NonRetryableError(`Stored headers are invalid: ${err?.message ?? err}`, { reason: 'invalid_headers' });
  }
}

function isAbort(err: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (err as any)?.name === 'AbortError' || (err as any)?.cause?.name === 'AbortError';
}

export async function deliverHttp(ctx: JobContext, deps: HttpDeps): Promise<HandlerResult> {
  const { payload, signal } = ctx;
  const method = String(payload.method ?? 'POST').toUpperCase();
  if (!(METHODS as readonly string[]).includes(method)) {
    throw new NonRetryableError(`Unsupported method ${method}`, { reason: 'invalid_payload' });
  }
  let url: URL;
  try {
    if (typeof payload.url !== 'string') throw new Error('missing');
    url = new URL(payload.url);
  } catch {
    throw new NonRetryableError('payload.url is not a valid URL', { reason: 'invalid_payload' });
  }
  const userHeaders = loadUserHeaders(payload);
  const secrets = await deps.getSigningSecrets(ctx.projectId);
  if (!secrets || secrets.length === 0) {
    throw new NonRetryableError('Project has no active signing secret', { reason: 'no_signing_secret' });
  }

  const hasBody = payload.body !== undefined && method !== 'GET' && method !== 'DELETE';
  const initialBody = Buffer.from(hasBody ? (JSON.stringify(payload.body) ?? '') : '');

  const dispatcher: Agent = createGuardedDispatcher(deps.guard);
  try {
    let current = url;
    let curMethod = method;
    let curBody = initialBody;
    let curUser = userHeaders;
    for (let hop = 0; ; hop++) {
      assertUrlAllowed(current, deps.guard);
      const ts = Math.floor(Date.now() / 1000);
      const relay: Record<string, string> = {
        'Relay-Job-Id': ctx.jobId,
        'Relay-Attempt': String(ctx.attempt),
        'Relay-Queue': ctx.queueName,
        'Relay-Timestamp': String(ts),
        'Relay-Signature': buildSignatureHeader(secrets, ts, curBody),
      };
      if (curBody.length > 0) relay['Content-Type'] = 'application/json';
      await ctx.log(`${curMethod} ${current.origin}${hop ? ` (redirect ${hop})` : ''}`);

      let res;
      try {
        res = await fetch(current, {
          method: curMethod,
          headers: mergeHeaders(curUser, relay),
          body: curBody.length > 0 ? curBody : undefined,
          dispatcher,
          redirect: 'manual',
          signal,
        });
      } catch (err) {
        if (isAbort(err, signal)) throw err;
        const blocked = findCause(err, SsrfBlockedError);
        if (blocked) throw blocked;
        throw new RetryableError(`Network error: ${(err as any)?.cause?.message ?? (err as any)?.message ?? err}`);
      }

      const status = res.status;
      const location = res.headers.get('location');
      if (status >= 300 && status < 400 && location) {
        await res.body?.cancel().catch(() => undefined);
        if (hop >= MAX_REDIRECTS) {
          throw new NonRetryableError(`More than ${MAX_REDIRECTS} redirects`, { reason: 'too_many_redirects' });
        }
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new NonRetryableError('Redirect Location is not a valid URL', { reason: 'non_retryable_status', httpStatus: status });
        }
        if (next.origin !== current.origin) curUser = {}; // never forward user headers (auth) cross-origin
        if (status === 303 || ((status === 301 || status === 302) && curMethod !== 'GET')) {
          curMethod = 'GET';
          curBody = Buffer.alloc(0);
        }
        current = next;
        continue;
      }

      let text = '';
      let truncated = false;
      try {
        ({ text, truncated } = await readCapped(res.body as ReadableStream<Uint8Array> | null));
      } catch (err) {
        if (isAbort(err, signal)) throw err;
        throw new RetryableError(`Network error reading response: ${(err as any)?.message ?? err}`, { httpStatus: status });
      }

      if (status >= 200 && status < 300) {
        await ctx.log(`Response status: ${status}`);
        return { result: { status, body: text, truncated }, httpStatus: status };
      }
      await ctx.log(`Response status: ${status}`);
      if (res.headers.get('relay-no-retry')?.trim().toLowerCase() === 'true') {
        throw new NonRetryableError(`Receiver refused retries (status ${status})`, { reason: 'non_retryable_status', httpStatus: status });
      }
      if (status === 429 || status === 503) {
        throw new RetryableError(`HTTP ${status}`, {
          retryAfterSeconds: parseRetryAfter(res.headers.get('retry-after')),
          httpStatus: status,
        });
      }
      if (status >= 500) throw new RetryableError(`HTTP ${status}`, { httpStatus: status });
      throw new NonRetryableError(`HTTP ${status}`, { reason: 'non_retryable_status', httpStatus: status });
    }
  } finally {
    // destroy (not close): drop sockets now, including any still held by an aborted request.
    await dispatcher.destroy().catch(() => undefined);
  }
}

/**
 * Production signing secrets: the project's `signing_secrets` array, newest first, each
 * `{ secret_enc, created_at, expires_at? }`. During a rotation the old entry keeps an
 * `expires_at` 24 h out and is sent alongside the new one; expired entries are skipped.
 * Task 5.x owns creating and rotating them.
 */
export async function getProjectSigningSecrets(db: Db, projectId: string, now: Date = new Date()): Promise<string[]> {
  const project = await db.collection('projects').findOne({ id: projectId }, { projection: { signing_secrets: 1 } });
  const entries: any[] = Array.isArray(project?.signing_secrets) ? project!.signing_secrets : [];
  const secrets: string[] = [];
  for (const e of entries) {
    if (e?.expires_at && new Date(e.expires_at).getTime() <= now.getTime()) continue;
    if (typeof e?.secret_enc !== 'string') continue;
    secrets.push(decryptString(e.secret_enc));
  }
  return secrets;
}

/** The legacy `http_request` demo handler: guarded and abortable, but GET + any non-2xx retries. */
export async function legacyHttpRequest(ctx: JobContext): Promise<HandlerResult> {
  return legacyWithGuard(ctx, guardOverride ?? { allowedHosts: config.allowedHosts, allowPrivate: config.allowPrivateTargets });
}

let guardOverride: GuardOptions | null = null;
/** Test seam only: lets runner-level tests reach a local receiver; null restores the config-derived guard. */
export function setLegacyGuardForTests(g: GuardOptions | null): void {
  guardOverride = g;
}

export async function legacyWithGuard(ctx: JobContext, guard: GuardOptions): Promise<HandlerResult> {
  let current: URL;
  try {
    current = new URL(String(ctx.payload.url));
  } catch {
    throw new NonRetryableError('payload.url is not a valid URL', { reason: 'invalid_payload' });
  }
  const dispatcher = createGuardedDispatcher(guard);
  try {
    for (let hop = 0; ; hop++) {
      assertUrlAllowed(current, guard);
      let res;
      try {
        res = await fetch(current, {
          method: ctx.payload.method ?? 'GET',
          dispatcher,
          redirect: 'manual',
          signal: ctx.signal,
        });
      } catch (err) {
        if (isAbort(err, ctx.signal)) throw err;
        const blocked = findCause(err, SsrfBlockedError);
        if (blocked) throw blocked;
        throw err;
      }
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        await res.body?.cancel().catch(() => undefined);
        if (hop >= MAX_REDIRECTS) throw new NonRetryableError(`More than ${MAX_REDIRECTS} redirects`, { reason: 'too_many_redirects' });
        current = new URL(loc, current);
        continue;
      }
      await res.body?.cancel().catch(() => undefined);
      await ctx.log(`Response status: ${res.status}`);
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP request failed with status ${res.status}`);
      return { result: { status: res.status }, httpStatus: res.status };
    }
  } finally {
    await dispatcher.destroy().catch(() => undefined);
  }
}
