import { FormEvent, useId, useState } from 'react';
import { api, ApiRequestError } from '../api/client';
import { Queue } from '../api/types';
import { Modal } from './Modal';

const DEFAULT_TIMEOUT_SECONDS = 300;

function intInRange(raw: string, min: number, max: number): number | null {
  if (raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

export function QueueSettingsModal({
  queue,
  onClose,
  onSaved,
}: {
  queue: Queue;
  onClose: () => void;
  onSaved: (q: Partial<Queue>) => void;
}) {
  const uid = useId();
  const [limitOn, setLimitOn] = useState(!!queue.rate_limit);
  const [max, setMax] = useState(String(queue.rate_limit?.max ?? 100));
  const [per, setPer] = useState(String(queue.rate_limit?.per_seconds ?? 60));
  const [timeout, setTimeoutValue] = useState(String(queue.default_timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS));
  const [touched, setTouched] = useState(false);
  const [serverIssues, setServerIssues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const errors: Record<string, string> = {};
  if (limitOn) {
    if (intInRange(max, 1, 10000) === null) errors.max = 'Enter a whole number from 1 to 10,000.';
    if (intInRange(per, 1, 3600) === null) errors.per = 'Enter a whole number of seconds from 1 to 3,600.';
  }
  if (intInRange(timeout, 1, 900) === null) errors.timeout = 'Enter a whole number of seconds from 1 to 900.';

  const shown = (k: string) => (touched ? errors[k] : undefined) ?? serverIssues[k];
  const keyFor = (path: string) =>
    path.startsWith('rate_limit.max') ? 'max' : path.startsWith('rate_limit.per_seconds') ? 'per' : path === 'default_timeout_seconds' ? 'timeout' : null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTouched(true);
    setError(null);
    setServerIssues({});
    if (Object.keys(errors).length > 0) return;
    const body = {
      rate_limit: limitOn ? { max: Number(max), per_seconds: Number(per) } : null,
      default_timeout_seconds: Number(timeout),
    };
    setSaving(true);
    try {
      await api.patch(`/api/queues/${queue.id}`, body);
      onSaved(body);
      onClose();
    } catch (err) {
      if (err instanceof ApiRequestError && err.details.length > 0) {
        const next: Record<string, string> = {};
        const rest: string[] = [];
        for (const d of err.details) {
          const k = keyFor(d.path);
          if (k) next[k] = d.message;
          else rest.push(d.message);
        }
        setServerIssues(next);
        if (rest.length) setError(rest.join(' '));
      } else {
        setError(err instanceof Error ? err.message : 'Could not save the settings. Try again.');
      }
    } finally {
      setSaving(false);
    }
  }

  const field = (k: string) => ({
    'aria-invalid': shown(k) ? (true as const) : undefined,
    'aria-describedby': shown(k) ? `${uid}-${k}-err` : undefined,
  });
  const fieldError = (k: string) =>
    shown(k) ? <div id={`${uid}-${k}-err`} className="error-text field-error" role="alert">{shown(k)}</div> : null;

  return (
    <Modal title="Queue settings" onClose={onClose}>
      <form onSubmit={submit} noValidate>
        <div className="field">
          <span className="label-text" id={`${uid}-rl`}>Rate limit</span>
          <div className="pill-toggle" role="group" aria-labelledby={`${uid}-rl`} style={{ marginBottom: 12 }}>
            <button type="button" className={!limitOn ? 'active' : ''} aria-pressed={!limitOn} onClick={() => setLimitOn(false)}>Off</button>
            <button type="button" className={limitOn ? 'active' : ''} aria-pressed={limitOn} onClick={() => setLimitOn(true)}>On</button>
          </div>
          {limitOn ? (
            <div className="rate-row">
              <span>Max</span>
              <div>
                <input {...field('max')} aria-label="Maximum jobs" type="number" inputMode="numeric" min={1} max={10000} autoComplete="off"
                  value={max} onChange={(e) => { setMax(e.target.value); setServerIssues({}); }} onBlur={() => setTouched(true)} />
              </div>
              <span>per</span>
              <div>
                <input {...field('per')} aria-label="Window in seconds" type="number" inputMode="numeric" min={1} max={3600} autoComplete="off"
                  value={per} onChange={(e) => { setPer(e.target.value); setServerIssues({}); }} onBlur={() => setTouched(true)} />
              </div>
              <span>seconds</span>
            </div>
          ) : (
            <div className="field-hint">Jobs start as soon as a concurrency slot is free.</div>
          )}
          {limitOn && fieldError('max')}
          {limitOn && fieldError('per')}
          {limitOn && <div className="field-hint">Starts at most {max || 'N'} jobs every {per || 'M'} seconds.</div>}
        </div>

        <div className="field">
          <label htmlFor={`${uid}-timeout`}>Default timeout (seconds)</label>
          <input id={`${uid}-timeout`} {...field('timeout')} type="number" inputMode="numeric" min={1} max={900} autoComplete="off"
            value={timeout} onChange={(e) => { setTimeoutValue(e.target.value); setServerIssues({}); }} onBlur={() => setTouched(true)} />
          <div className="field-hint">Applies to jobs that don&apos;t set their own timeout.</div>
          {fieldError('timeout')}
        </div>

        {error && <div className="error-text" role="alert">{error}</div>}
        <div className="row spacer-top">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button>
        </div>
      </form>
    </Modal>
  );
}
