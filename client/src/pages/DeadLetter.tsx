import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import { DeadLetterEntry, Queue } from '../api/types';
import { useBase, usePoll } from '../app/base';
import { Empty, PageHead, Waiting } from '../app/Layout';
import { Modal } from '../components/Modal';
import { JobStatusBadge, relativeTime } from '../components/StatusUI';
import { useProjects } from '../ProjectContext';

const PAGE_SIZE = 50;

export function DeadLetterPage() {
  const { activeProject } = useProjects();
  const base = useBase();
  const [params, setParams] = useSearchParams();
  const [page, setPage] = useState(1);
  const [purge, setPurge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const projectId = activeProject?.id;
  const queueList = usePoll<{ data: Queue[] }>(() => (projectId ? api.get(`/api/queues?project_id=${projectId}`) : null), 15_000, [projectId]);
  const queues = queueList.data?.data ?? [];
  // The queue in the address, else the one with the most to look at.
  const queue = queues.find((q) => q.id === params.get('queue')) ?? [...queues].sort((a, b) => (b.dead_letter_count ?? 0) - (a.dead_letter_count ?? 0))[0];
  const [pinned, setPinned] = useState<string>();
  useEffect(() => { if (queue && !queues.some((q) => q.id === pinned)) setPinned(queue.id); }, [queue, queues, pinned]);
  const queueId = params.get('queue') ?? pinned;
  const current = queues.find((q) => q.id === queueId);

  const { data, error, reload } = usePoll<{ data: DeadLetterEntry[]; pagination?: { total: number } }>(
    () => (queueId ? api.get(`/api/dead-letter?queue_id=${queueId}&page=${page}&limit=${PAGE_SIZE}`) : null),
    5000,
    [queueId, page]
  );
  const entries = data?.data ?? [];
  const total = data?.pagination?.total ?? entries.length;
  // The last entry of the last page is gone: step back to a page that exists.
  useEffect(() => { if (data && data.data.length === 0 && page > 1) setPage(page - 1); }, [data, page]);

  async function run(action: () => Promise<unknown>) {
    setFailed(null);
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setFailed(err instanceof Error ? err.message : 'That did not work. Try again.');
    } finally {
      setBusy(false);
      reload();
      queueList.reload();
    }
  }

  if (!activeProject) return <Empty title="Create a project first" text="Dead letters belong to a queue in a project." />;
  if (!queueList.data) return <Waiting error={queueList.error} retry={queueList.reload} />;
  if (!queues.length) return <Empty title="No queues, no dead letters" text="Jobs that use every attempt will wait here for you." />;

  return (
    <>
      <PageHead title="Dead letter" sub={`Jobs that used every attempt${current?.max_attempts ? `. This queue allows ${current.max_attempts}.` : '.'}`}>
        <select aria-label="Queue" value={queueId ?? ''} onChange={(e) => { setPage(1); setParams({ queue: e.target.value }, { replace: true }); }}>
          {queues.map((q) => <option key={q.id} value={q.id}>{q.name} ({q.dead_letter_count ?? 0})</option>)}
        </select>
        {total > 0 && <button className="btn btn-danger" disabled={busy} onClick={() => setPurge(true)}>Delete all {total}</button>}
      </PageHead>
      {failed && <p className="alert" role="alert">{failed}</p>}

      {!data ? <Waiting error={error} retry={reload} /> : entries.length === 0 ? (
        <Empty title="Nothing here" text={<>No job in {current?.name ?? 'this queue'} has run out of attempts. To see how it works, send a <code>fail_randomly</code> job with <code>{'{"fail_rate": 1}'}</code>.</>} />
      ) : (
        <section className="card table-wrap">
          <table>
            <thead><tr><th>Job</th><th>Attempts</th><th>Last error</th><th>Moved here</th><th>Now</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {entries.map((e) => {
                const retried = !!e.current_job_status && !['dead_letter', 'failed'].includes(e.current_job_status);
                return (
                  <tr key={e.id}>
                    <td><Link className="mono strong" to={`${base}/jobs/${e.original_job_id}`}>{e.type}</Link></td>
                    <td className="num">{e.attempt_count}</td>
                    <td className="err-cell" title={e.last_error}>{e.last_error}</td>
                    <td className="text-secondary">{relativeTime(e.moved_at)}</td>
                    <td><JobStatusBadge status={retried ? e.current_job_status! : 'dead_letter'} /></td>
                    <td className="right">
                      {!retried && <button className="btn btn-sm" disabled={busy} onClick={() => run(() => api.post(`/api/jobs/${e.original_job_id}/retry`))}>Retry</button>}{' '}
                      <button className="btn btn-sm btn-quiet" disabled={busy} onClick={() => run(() => api.del(`/api/dead-letter/${e.id}`))}>Discard</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      )}

      {total > PAGE_SIZE && (
        <div className="pager">
          <button className="btn btn-sm" onClick={() => setPage(page - 1)} disabled={page <= 1}>Previous</button>
          <span className="text-secondary">Page {page} of {Math.ceil(total / PAGE_SIZE)}</span>
          <button className="btn btn-sm" onClick={() => setPage(page + 1)} disabled={page >= Math.ceil(total / PAGE_SIZE)}>Next</button>
        </div>
      )}

      {purge && (
        <Modal title={`Delete all ${total} dead letters?`} onClose={() => setPurge(false)}>
          <p className="confirm-text">This deletes every dead letter in {current?.name}, on all pages. It cannot be undone.</p>
          <div className="row spacer-top">
            <button className="btn" onClick={() => setPurge(false)}>Keep them</button>
            <button className="btn btn-danger" onClick={() => { setPurge(false); setPage(1); run(() => api.del(`/api/dead-letter?queue_id=${queueId}`)); }}>Delete all {total}</button>
          </div>
        </Modal>
      )}
    </>
  );
}
