import { FormEvent, useId, useMemo, useRef, useState } from 'react';
import { FieldIssue } from '../api/client';
import {
  MAX_HEADERS,
  headerNameError,
  headerValueError,
} from '../lib/headerRules';

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
type Method = (typeof HTTP_METHODS)[number];

const MAX_BODY_BYTES = 262144;
const MAX_DELAY_SECONDS = 365 * 24 * 3600;

type FieldName = 'url' | 'headers' | 'body' | 'delay' | 'runAt' | 'timeout' | 'idempotency';
type Timing = 'now' | 'delay' | 'at';
interface HeaderRow {
  id: number;
  name: string;
  value: string;
}

/** The request body for POST /api/jobs, minus queue_id. */
export interface HttpJobRequest {
  type: 'http';
  payload: { url: string; method: Method; headers?: Record<string, string>; body?: unknown };
  delay_seconds?: number;
  run_at?: string;
  timeout_seconds?: number;
  idempotency_key?: string;
}

/** Maps a server validation path (`payload.headers.X-Foo`, `timeout_seconds`, ...) to a form field. */
export function fieldForServerPath(path: string): FieldName | null {
  if (path === 'payload.url') return 'url';
  if (path === 'payload.headers' || path.startsWith('payload.headers.')) return 'headers';
  if (path === 'payload.body') return 'body';
  if (path === 'delay_seconds') return 'delay';
  if (path === 'run_at') return 'runAt';
  if (path === 'timeout_seconds' || path === 'payload.timeout_seconds') return 'timeout';
  if (path === 'idempotency_key') return 'idempotency';
  return null;
}

function urlError(raw: string): string | null {
  const u = raw.trim();
  if (u === '') return 'Enter the URL to call.';
  if (u.length > 2048) return 'URLs can be at most 2048 characters.';
  try {
    const p = new URL(u).protocol;
    if (p !== 'http:' && p !== 'https:') return 'Use an http:// or https:// URL.';
  } catch {
    return 'Enter a full URL, like https://example.com/webhooks/relay.';
  }
  return null;
}

function bodyError(raw: string): string | null {
  if (raw.trim() === '') return null;
  try {
    JSON.parse(raw);
  } catch (err) {
    return `Body is not valid JSON: ${err instanceof Error ? err.message : 'parse error'}.`;
  }
  const bytes = new TextEncoder().encode(raw).length;
  if (bytes > MAX_BODY_BYTES) return `Body is ${bytes.toLocaleString()} bytes; the limit is ${MAX_BODY_BYTES.toLocaleString()}.`;
  return null;
}

let rowSeq = 0;
const newRow = (): HeaderRow => ({ id: ++rowSeq, name: '', value: '' });

export function HttpJobForm({
  submitting,
  serverError,
  serverIssues,
  onSubmit,
  onCancel,
}: {
  submitting: boolean;
  /** A failure that has no field of its own (network, 403, unknown validation path). */
  serverError: string | null;
  serverIssues: FieldIssue[];
  onSubmit: (req: HttpJobRequest) => void;
  onCancel: () => void;
}) {
  const uid = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [url, setUrl] = useState('');
  const [method, setMethod] = useState<Method>('POST');
  const [rows, setRows] = useState<HeaderRow[]>([]);
  const [body, setBody] = useState('{\n  "event": "order.created"\n}');
  const [timing, setTiming] = useState<Timing>('now');
  const [delay, setDelay] = useState('60');
  const [runAt, setRunAt] = useState('');
  const [timeout, setTimeoutValue] = useState('');
  const [idempotency, setIdempotency] = useState('');
  const [touched, setTouched] = useState<Partial<Record<FieldName, boolean>>>({});
  // Server messages are cleared for a field once the person edits it.
  const [dismissed, setDismissed] = useState<Partial<Record<FieldName, boolean>>>({});

  const touch = (f: FieldName) => setTouched((t) => ({ ...t, [f]: true }));
  const edit = (f: FieldName) => setDismissed((d) => ({ ...d, [f]: true }));
  const bodyDisabled = method === 'GET' || method === 'DELETE';

  const headerErrors = useMemo(() => {
    const seen = new Map<string, number>();
    return rows.map((r) => {
      if (r.name.trim() === '' && r.value === '') return { name: null, value: null };
      let name = headerNameError(r.name);
      const lower = r.name.trim().toLowerCase();
      if (!name && seen.has(lower)) name = 'This header is already listed.';
      seen.set(lower, r.id);
      return { name, value: headerValueError(r.value) };
    });
  }, [rows]);
  const filledRows = rows.filter((r) => r.name.trim() !== '' || r.value !== '');

  const clientErrors: Partial<Record<FieldName, string>> = {};
  const u = urlError(url);
  if (u) clientErrors.url = u;
  if (!bodyDisabled) {
    const b = bodyError(body);
    if (b) clientErrors.body = b;
  }
  if (filledRows.length > MAX_HEADERS) clientErrors.headers = `Use at most ${MAX_HEADERS} headers.`;
  else if (headerErrors.some((e) => e.name || e.value)) clientErrors.headers = 'Fix the highlighted headers.';
  if (timing === 'delay') {
    const n = Number(delay);
    if (delay.trim() === '' || !Number.isInteger(n) || n < 0 || n > MAX_DELAY_SECONDS) {
      clientErrors.delay = `Enter a whole number of seconds from 0 to ${MAX_DELAY_SECONDS.toLocaleString()}.`;
    }
  }
  if (timing === 'at' && (runAt === '' || Number.isNaN(new Date(runAt).getTime()))) {
    clientErrors.runAt = 'Choose the date and time to run the job.';
  }
  if (timeout.trim() !== '') {
    const n = Number(timeout);
    if (!Number.isInteger(n) || n < 1 || n > 900) clientErrors.timeout = 'Enter a whole number of seconds from 1 to 900.';
  }
  if (idempotency.length > 255) clientErrors.idempotency = 'Keys can be at most 255 characters.';

  const serverErrors: Partial<Record<FieldName, string>> = {};
  const unplaced: string[] = [];
  for (const issue of serverIssues) {
    const f = fieldForServerPath(issue.path);
    if (f) {
      if (!serverErrors[f]) serverErrors[f] = issue.message;
    } else unplaced.push(issue.path ? `${issue.path}: ${issue.message}` : issue.message);
  }

  function errorFor(f: FieldName): string | null {
    if (touched[f] && clientErrors[f]) return clientErrors[f]!;
    if (!dismissed[f] && serverErrors[f]) return serverErrors[f]!;
    return null;
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    setDismissed({});
    const all: FieldName[] = ['url', 'headers', 'body', 'delay', 'runAt', 'timeout', 'idempotency'];
    setTouched(Object.fromEntries(all.map((f) => [f, true])));
    if (Object.keys(clientErrors).length > 0) {
      // Focus the first invalid control once the errors have rendered.
      requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
      return;
    }
    const req: HttpJobRequest = { type: 'http', payload: { url: url.trim(), method } };
    if (filledRows.length > 0) {
      req.payload.headers = Object.fromEntries(filledRows.map((r) => [r.name.trim(), r.value]));
    }
    if (!bodyDisabled && body.trim() !== '') req.payload.body = JSON.parse(body);
    if (timing === 'delay') req.delay_seconds = Number(delay);
    if (timing === 'at') req.run_at = new Date(runAt).toISOString();
    if (timeout.trim() !== '') req.timeout_seconds = Number(timeout);
    if (idempotency.trim() !== '') req.idempotency_key = idempotency.trim();
    onSubmit(req);
  }

  const id = (f: string) => `${uid}-${f}`;
  const err = (f: FieldName) => errorFor(f);
  const fieldProps = (f: FieldName) => ({
    id: id(f),
    'aria-invalid': err(f) ? (true as const) : undefined,
    'aria-describedby': err(f) ? id(`${f}-err`) : undefined,
  });
  // Per-row messages cover name and value problems; this line is for the whole list.
  const headersSummary =
    !dismissed.headers && serverErrors.headers
      ? serverErrors.headers
      : touched.headers && filledRows.length > MAX_HEADERS
        ? clientErrors.headers
        : null;
  // url and body reserve one line for their message: validating on blur must not shift the
  // buttons below, or the click that caused the blur lands on empty space.
  const renderErr = (f: FieldName) => {
    const node = err(f) ? (
      <div id={id(`${f}-err`)} className="error-text field-error" role="alert">
        {err(f)}
      </div>
    ) : null;
    return f === 'url' || f === 'body' ? <div className="error-slot">{node}</div> : node;
  };

  return (
    <form ref={formRef} onSubmit={submit} noValidate>
      <div className="field">
        <label htmlFor={id('url')}>URL</label>
        <input
          {...fieldProps('url')}
          type="url"
          inputMode="url"
          name="url"
          autoComplete="off"
          spellCheck={false}
          placeholder="https://example.com/webhooks/relay…"
          value={url}
          onChange={(e) => { setUrl(e.target.value); edit('url'); }}
          onBlur={() => touch('url')}
        />
        {renderErr('url')}
      </div>

      <div className="field">
        <label htmlFor={id('method')}>Method</label>
        <select id={id('method')} name="method" value={method} onChange={(e) => setMethod(e.target.value as Method)}>
          {HTTP_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
      </div>

      <fieldset className="field form-group" aria-describedby={headersSummary ? id('headers-err') : undefined}>
        <legend>Headers</legend>
        <p className="field-hint">Relay adds Content-Type and the signature header for you.</p>
        {rows.map((r, i) => (
          <div key={r.id} className="header-row">
            <div className="header-cell">
              <input
                aria-label={`Header ${i + 1} name`}
                aria-invalid={headerErrors[i].name ? true : undefined}
                name={`header-name-${i}`}
                autoComplete="off"
                spellCheck={false}
                placeholder="X-Source…"
                value={r.name}
                onChange={(e) => { setRows(rows.map((x) => (x.id === r.id ? { ...x, name: e.target.value } : x))); edit('headers'); }}
                onBlur={() => touch('headers')}
              />
              {touched.headers && headerErrors[i].name && <div className="error-text field-error" role="alert">{headerErrors[i].name}</div>}
            </div>
            <div className="header-cell">
              <input
                aria-label={`Header ${i + 1} value`}
                aria-invalid={headerErrors[i].value ? true : undefined}
                name={`header-value-${i}`}
                autoComplete="off"
                spellCheck={false}
                placeholder="relay…"
                value={r.value}
                onChange={(e) => { setRows(rows.map((x) => (x.id === r.id ? { ...x, value: e.target.value } : x))); edit('headers'); }}
                onBlur={() => touch('headers')}
              />
              {touched.headers && headerErrors[i].value && <div className="error-text field-error" role="alert">{headerErrors[i].value}</div>}
            </div>
            <button
              type="button"
              className="btn btn-sm btn-icon"
              aria-label={`Remove header ${i + 1}`}
              onClick={() => setRows(rows.filter((x) => x.id !== r.id))}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        ))}
        <button type="button" className="btn btn-sm" onClick={() => setRows([...rows, newRow()])} disabled={rows.length >= MAX_HEADERS}>
          Add header
        </button>
        {headersSummary && (
          <div id={id('headers-err')} className="error-text field-error" role="alert">{headersSummary}</div>
        )}
      </fieldset>

      <div className="field">
        <label htmlFor={id('body')}>JSON body</label>
        <textarea
          {...fieldProps('body')}
          name="body"
          rows={5}
          className="mono"
          spellCheck={false}
          disabled={bodyDisabled}
          value={body}
          onChange={(e) => { setBody(e.target.value); edit('body'); }}
          onBlur={() => touch('body')}
        />
        {bodyDisabled && <div className="field-hint">{method} requests are sent without a body.</div>}
        {renderErr('body')}
      </div>

      <div className="field">
        <label htmlFor={id('timing')}>Run</label>
        <select id={id('timing')} value={timing} onChange={(e) => setTiming(e.target.value as Timing)}>
          <option value="now">As soon as possible</option>
          <option value="delay">After a delay</option>
          <option value="at">At a set time</option>
        </select>
      </div>
      {timing === 'delay' && (
        <div className="field">
          <label htmlFor={id('delay')}>Delay (seconds)</label>
          <input
            {...fieldProps('delay')}
            type="number" inputMode="numeric" name="delay_seconds" min={0} autoComplete="off"
            value={delay}
            onChange={(e) => { setDelay(e.target.value); edit('delay'); }}
            onBlur={() => touch('delay')}
          />
          {renderErr('delay')}
        </div>
      )}
      {timing === 'at' && (
        <div className="field">
          <label htmlFor={id('runAt')}>Run at (your local time)</label>
          <input
            {...fieldProps('runAt')}
            type="datetime-local" name="run_at" autoComplete="off"
            value={runAt}
            onChange={(e) => { setRunAt(e.target.value); edit('runAt'); }}
            onBlur={() => touch('runAt')}
          />
          {renderErr('runAt')}
        </div>
      )}

      <div className="field-pair">
        <div className="field">
          <label htmlFor={id('timeout')}>Timeout (seconds)</label>
          <input
            {...fieldProps('timeout')}
            type="number" inputMode="numeric" name="timeout_seconds" min={1} max={900} autoComplete="off"
            placeholder="Queue default…"
            value={timeout}
            onChange={(e) => { setTimeoutValue(e.target.value); edit('timeout'); }}
            onBlur={() => touch('timeout')}
          />
          {renderErr('timeout')}
        </div>
        <div className="field">
          <label htmlFor={id('idempotency')}>Idempotency key</label>
          <input
            {...fieldProps('idempotency')}
            name="idempotency_key" autoComplete="off" spellCheck={false}
            placeholder="order-1042…"
            value={idempotency}
            onChange={(e) => { setIdempotency(e.target.value); edit('idempotency'); }}
            onBlur={() => touch('idempotency')}
          />
          {renderErr('idempotency')}
        </div>
      </div>
      <div className="field-hint" style={{ marginTop: -6 }}>
        With a key, creating the same job again returns the existing one instead of a duplicate.
      </div>

      {(serverError || unplaced.length > 0) && (
        <div className="error-text" role="alert">
          {serverError && <div>{serverError}</div>}
          {unplaced.map((m) => <div key={m}>{m}</div>)}
        </div>
      )}

      <div className="row spacer-top">
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={submitting}>
          {submitting ? 'Creating…' : 'Create job'}
        </button>
      </div>
    </form>
  );
}
