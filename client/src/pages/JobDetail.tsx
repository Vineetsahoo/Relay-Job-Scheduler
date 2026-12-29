import { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { PageHead, Waiting } from '../app/Layout';
import { Icon } from '../ui/icons';
import { api } from '../api/client';
import { ExecutionStatus, Job, JobExecution } from '../api/types';
import { duration, JobStatusBadge, relativeTime } from '../components/StatusUI';

export function JobDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    if (!id) return;
    try {
      setJob(await api.get(`/api/jobs/${id}`));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the job.');
    }
  }

  async function act(what: 'retry' | 'cancel') {
    try {
      await api.post(`/api/jobs/${id}/${what}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Could not ${what} the job.`);
      return;
    }
    load();
  }

  useEffect(() => {
    load();
    const interval = setInterval(load, 3000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (!job) return <Waiting error={error} retry={load} />;

  return (
    <>
      <PageHead title={job.type.replace(/_/g, ' ')} sub={<span className="mono">{job.id}</span>}>
        <button className="btn" onClick={() => navigate(-1)}><Icon name="back" size={18} />Back</button>
        {['queued', 'scheduled', 'retrying'].includes(job.status) && <button className="btn btn-danger" onClick={() => act('cancel')}>Cancel job</button>}
        {['failed', 'dead_letter', 'cancelled'].includes(job.status) && <button className="btn btn-primary" onClick={() => act('retry')}>Retry job</button>}
      </PageHead>
      {error && <p className="alert" role="alert">{error}</p>}

      <div className="split is-job">
        <section className="card">
          <h2>Attempts</h2>
          <AttemptTimeline job={job} />
        </section>
        <div className="stack">
          <dl className="card facts">
            <div><dt>Status</dt><dd><JobStatusBadge status={job.status} /></dd></div>
            <div><dt>Attempts used</dt><dd>{job.attempt_count} of {job.max_attempts}</dd></div>
            <div><dt>Priority</dt><dd>{job.priority}</dd></div>
            <div><dt>Runs</dt><dd>{relativeTime(job.run_at)}</dd></div>
          </dl>
          <section className="card is-ink">
            <h2>Payload</h2>
            <pre tabIndex={0}>{JSON.stringify(job.payload, null, 2)}</pre>
          </section>
          {job.result && (
            <section className="card is-lime">
              <h2>Result</h2>
              <pre tabIndex={0}>{JSON.stringify(job.result, null, 2)}</pre>
            </section>
          )}
          {job.error && (
            <section className="card is-red">
              <h2>Last error</h2>
              <pre tabIndex={0}>{job.error}</pre>
            </section>
          )}
        </div>
      </div>

      <section className="card">
        <h2>Log</h2>
        {(job.logs ?? []).length === 0 ? <p className="text-secondary">Workers write here while they handle the job.</p> : (
          <ol className="log">
            {job.logs!.map((l) => (
              <li key={l.id} className={`is-${l.level}`}><time>{new Date(l.created_at).toLocaleTimeString()}</time><b>{l.level}</b><span>{l.message}</span></li>
            ))}
          </ol>
        )}
      </section>
    </>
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
  return code >= 200 && code < 300 ? '#3f5a00' : code >= 400 ? 'var(--red-ink)' : 'var(--ink)';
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
  if (executions.length === 0) return <p className="text-secondary">No worker has claimed this job yet.</p>;
  return (
    <ol className="attempt-list" aria-label="Attempts">
      {executions.map((ex) => {
        const snippet = snippetFor(ex, job);
        const hint = STATUS_HINT[ex.status];
        return (
          <li key={ex.id} className="attempt">
            <div className="attempt-head">
              <span className="attempt-num mono">{ex.attempt_number}</span>
              <span className={`badge badge-${STATUS_BADGE[ex.status] ?? 'cancelled'}`} title={hint} tabIndex={hint ? 0 : undefined}>
                {ex.status.charAt(0).toUpperCase() + ex.status.slice(1)}
              </span>
              {ex.http_status != null
                ? <span className="attempt-stat mono" style={{ color: httpTone(ex.http_status) }}>HTTP {ex.http_status}</span>
                : job.type === 'http' && ex.status !== 'running' && <span className="attempt-stat">no response</span>}
              <span className="attempt-stat mono">{duration(ex.duration_ms)}</span>
              <span className="attempt-stat mono text-secondary" title="Fencing token: a higher fence means a newer claim of the job">fence {ex.fence ?? '–'}</span>
              <span className="attempt-stat text-secondary">worker {ex.worker_id?.slice(0, 8) ?? '–'}, {relativeTime(ex.started_at)}</span>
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
