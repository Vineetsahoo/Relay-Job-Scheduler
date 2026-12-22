import { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { ExecutionStatus, Job, JobExecution } from '../api/types';
import { JobStatusBadge, relativeTime } from '../components/StatusUI';

export function JobDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [job, setJob] = useState<Job | null>(null);

  async function load() {
    if (!id) return;
    const res = await api.get(`/api/jobs/${id}`);
    setJob(res);
  }

  useEffect(() => {
    load();
    const interval = setInterval(load, 3000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  async function retry() {
    await api.post(`/api/jobs/${id}/retry`);
    load();
  }

  async function cancel() {
    await api.post(`/api/jobs/${id}/cancel`);
    load();
  }

  if (!job) return <div className="empty-state">Loading…</div>;

  return (
    <div className="fade-in">
      <div className="topbar">
        <div>
          <button className="btn btn-sm" onClick={() => navigate(-1)} style={{ marginBottom: 10, gap: 4 }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="15 18 9 12 15 6"/>
            </svg>
            Back
          </button>
          <h1 className="page-title mono" style={{ fontSize: 18 }}>{job.type}</h1>
          <div className="page-subtitle mono" style={{ fontSize: 11.5 }}>{job.id}</div>
        </div>
        <div className="row" style={{ flex: 'none', gap: 8 }}>
          {['failed', 'dead_letter', 'cancelled'].includes(job.status) && (
            <button className="btn btn-primary" onClick={retry}>Retry job</button>
          )}
          {['queued', 'scheduled', 'retrying'].includes(job.status) && (
            <button className="btn" style={{ color: 'var(--danger)' }} onClick={cancel}>Cancel job</button>
          )}
        </div>
      </div>

      <div className="card-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))' }}>
        <div className="metric-card">
          <div style={{ marginBottom: 2 }}><JobStatusBadge status={job.status} /></div>
          <div className="metric-label">Status</div>
        </div>
        <div className="metric-card">
          <div className="metric-value" style={{ fontSize: 18 }}>{job.attempt_count} / {job.max_attempts}</div>
          <div className="metric-label">Attempts</div>
        </div>
        <div className="metric-card">
          <div className="metric-value" style={{ fontSize: 18 }}>{job.priority}</div>
          <div className="metric-label">Priority</div>
        </div>
        <div className="metric-card">
          <div className="metric-value mono" style={{ fontSize: 13 }}>{relativeTime(job.run_at)}</div>
          <div className="metric-label">Run at</div>
        </div>
      </div>

      {job.error && (
        <div className="panel" style={{ borderColor: 'var(--danger)', marginBottom: 24 }}>
          <div className="section-heading" style={{ marginTop: 0, color: 'var(--danger)' }}>Last error</div>
          <div className="mono" style={{ fontSize: 12.5, whiteSpace: 'pre-wrap' }}>{job.error}</div>
        </div>
      )}

      {job.result && (
        <div className="panel" style={{ marginBottom: 24 }}>
          <div className="section-heading" style={{ marginTop: 0 }}>Result</div>
          <pre className="mono" style={{ fontSize: 12.5, margin: 0, whiteSpace: 'pre-wrap' }}>
            {JSON.stringify(job.result, null, 2)}
          </pre>
        </div>
      )}

      <div className="section-heading">Payload</div>
      <div className="panel" style={{ marginBottom: 8 }}>
        <pre className="mono" style={{ fontSize: 12.5, margin: 0, whiteSpace: 'pre-wrap' }}>
          {JSON.stringify(job.payload, null, 2)}
        </pre>
      </div>

      <div className="section-heading">Attempt history</div>
      <AttemptTimeline job={job} />

      <div className="section-heading">Execution logs</div>
      <div className="panel mono" style={{ fontSize: 12.5, lineHeight: 1.7 }}>
        {(job.logs ?? []).length === 0 ? (
          <span className="text-secondary">No logs yet.</span>
        ) : (
          job.logs!.map((l) => (
            <div key={l.id} style={{ color: l.level === 'error' ? 'var(--danger)' : l.level === 'warn' ? 'var(--accent)' : 'var(--text-primary)' }}>
              <span className="text-faint">{new Date(l.created_at).toLocaleTimeString()}</span>{'  '}
              <span className="text-faint">[{l.level}]</span>{'  '}
              {l.message}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

const STATUS_HINT: Partial<Record<ExecutionStatus, string>> = {
  lost: 'Worker stopped responding; Relay retried this job on another worker.',
  released: 'Worker shut down before finishing; job was returned to the queue.',
};
const STATUS_BADGE: Record<ExecutionStatus, string> = {
  running: 'running',
  completed: 'completed',
  failed: 'failed',
  lost: 'dead_letter',
  released: 'cancelled',
};

function httpTone(code: number): string {
  return code >= 200 && code < 300 ? 'var(--success)' : code >= 400 ? 'var(--danger)' : 'var(--warning)';
}

/** What the receiver answered: the job result for the attempt that produced it, else the error. */
function snippetFor(ex: JobExecution, job: Job): { text: string; isResponse: boolean } | null {
  // Relay keeps only the final response (on the job); earlier attempts have just their error.
  const isFinal = ex.status === 'completed' && ex.attempt_number === job.attempt_count;
  const body = isFinal ? job.result?.body : undefined;
  if (typeof body === 'string' && body !== '') return { text: body.slice(0, 2000), isResponse: true };
  return ex.error ? { text: ex.error, isResponse: false } : null;
}

function AttemptTimeline({ job }: { job: Job }) {
  const executions = job.executions ?? [];
  if (executions.length === 0) return <div className="empty-state">No attempts yet.</div>;
  return (
    <ol className="attempt-list" aria-label="Attempts">
      {executions.map((ex) => {
        const snippet = snippetFor(ex, job);
        const hint = STATUS_HINT[ex.status];
        return (
          <li key={ex.id} className="attempt">
            <div className="attempt-head">
              <span className="attempt-num mono">#{ex.attempt_number}</span>
              <span className={`badge badge-${STATUS_BADGE[ex.status] ?? 'cancelled'}`} title={hint} tabIndex={hint ? 0 : undefined}>
                {ex.status}
              </span>
              <span className="attempt-stat mono" style={{ color: ex.http_status != null ? httpTone(ex.http_status) : undefined }}>
                {ex.http_status != null ? `HTTP ${ex.http_status}` : 'no response'}
              </span>
              <span className="attempt-stat mono">{ex.duration_ms != null ? `${ex.duration_ms}ms` : '—'}</span>
              <span className="attempt-stat mono text-secondary" title="Fencing token: a higher fence means a newer claim of the job">fence {ex.fence ?? '—'}</span>
              <span className="attempt-stat text-secondary">{ex.worker_id?.slice(0, 8) ?? '—'} · {relativeTime(ex.started_at)}</span>
            </div>
            {hint && <div className="attempt-hint">{hint}</div>}
            {snippet && (
              <details className="attempt-snippet">
                <summary>{snippet.isResponse ? 'Response (final attempt)' : 'Error'}</summary>
                <pre className="mono">{snippet.text}</pre>
              </details>
            )}
          </li>
        );
      })}
    </ol>
  );
}
