import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Worker as WorkerRow } from '../api/types';
import { usePoll } from '../app/base';
import { Empty, PageHead, Waiting } from '../app/Layout';
import { relativeTime } from '../components/StatusUI';
import { Worker } from '../ui/Worker';
import { Meter } from './Overview';

const stateOf = (w: WorkerRow) =>
  w.status === 'offline' ? 'Offline' : w.is_stale ? 'Not answering' : w.status === 'draining' ? 'Draining' : 'Online';

/** Jobs held at each recent heartbeat. */
function Pulse({ id }: { id: string }) {
  const [points, setPoints] = useState<number[]>([]);
  useEffect(() => {
    let live = true;
    api.get(`/api/workers/${id}/heartbeats`)
      .then((r) => { if (live) setPoints(r.data.map((h: { active_jobs: number }) => h.active_jobs)); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [id]);
  if (points.length < 2) return <div className="pulse" />;
  const max = Math.max(...points, 1);
  const line = points.map((v, i) => `${((i / (points.length - 1)) * 100).toFixed(2)},${(29 - (v / max) * 26).toFixed(2)}`).join(' ');
  return (
    <svg className="pulse" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={line} fill="none" stroke="currentColor" strokeWidth="2.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

export function WorkersPage() {
  const { data, error, reload } = usePoll<{ data: WorkerRow[] }>(() => api.get('/api/workers'), 4000, []);
  if (!data) return <Waiting error={error} retry={reload} />;
  const workers = data.data;
  const online = workers.filter((w) => stateOf(w) === 'Online').length;

  return (
    <>
      <PageHead title="Workers" sub={`${online} online of ${workers.length}. Shared by every project.`} />
      {workers.length === 0 ? (
        <Empty title="No workers yet" text={<>Start one with <code>npm run worker</code> in the server folder, or raise <code>WORKER_REPLICAS</code> in Docker Compose.</>} />
      ) : (
        <ul className="crew">
          {workers.map((w) => {
            const state = stateOf(w);
            const up = state === 'Online' || state === 'Draining';
            return (
              <li key={w.id} className={`crew-card is-${state === 'Online' ? 'online' : state === 'Draining' ? 'draining' : 'down'}`}>
                <div className="crew-top">
                  <Worker size={76} color={state === 'Online' ? 'var(--violet)' : 'var(--white)'} edge={state === 'Online' ? 'var(--white)' : 'var(--ink)'} mood={up ? 'idle' : 'dead'} baton={up && w.active_job_count > 0} look={{ x: 0.5, y: 0.2 }} />
                  <span className={`badge ${state === 'Online' ? 'badge-completed' : state === 'Draining' ? 'badge-queued' : 'badge-dead_letter'}`}>{state}</span>
                </div>
                <h2>{w.name}</h2>
                <p className="mono">{w.hostname}</p>
                <Pulse id={w.id} />
                <Meter value={w.active_job_count} max={w.concurrency} />
                <p>{w.active_job_count} of {w.concurrency} jobs. Heartbeat {relativeTime(w.last_heartbeat_at)}, started {relativeTime(w.started_at)}.</p>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
