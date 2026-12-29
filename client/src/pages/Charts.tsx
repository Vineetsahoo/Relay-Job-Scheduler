import { useState } from 'react';
import { api } from '../api/client';
import { Queue } from '../api/types';
import { usePoll } from '../app/base';
import { Empty, PageHead, Waiting } from '../app/Layout';
import { ThroughputChart } from '../components/ThroughputChart';
import { Bucket } from '../lib/buckets';
import { useProjects } from '../ProjectContext';

export function ChartsPage() {
  const { activeProject } = useProjects();
  const [hours, setHours] = useState<24 | 168>(24);
  const id = activeProject?.id;
  const { data, error, reload } = usePoll(
    () => !id ? null : Promise.all([
      api.get(`/api/dashboard/throughput?project_id=${id}&hours=${hours}`) as Promise<{ data: Bucket[] }>,
      api.get(`/api/queues?project_id=${id}`) as Promise<{ data: Queue[] }>,
    ]),
    10_000,
    [id, hours]
  );
  const toggle = (
    <div className="pill-toggle" role="group" aria-label="Period">
      {([24, 168] as const).map((h) => (
        <button key={h} className={hours === h ? 'active' : ''} aria-pressed={hours === h} onClick={() => setHours(h)}>{h === 24 ? '24 hours' : '7 days'}</button>
      ))}
    </div>
  );

  if (!activeProject) return <Empty title="Create a project first" text="Charts are drawn per project. Use the menu to make one." />;
  const [throughput, queues] = data ?? [];
  const done = throughput?.data.reduce((n, b) => n + b.completed, 0) ?? 0;
  const failed = throughput?.data.reduce((n, b) => n + b.failed, 0) ?? 0;
  const busiest = [...(queues?.data ?? [])].sort((a, b) => (b.completed_count ?? 0) - (a.completed_count ?? 0)).slice(0, 7);
  const top = Math.max(1, busiest[0]?.completed_count ?? 0);

  return (
    <>
      <PageHead title="Charts" sub={activeProject.name}>{toggle}</PageHead>
      {!data ? <Waiting error={error} retry={reload} /> : (
        <>
          <section className="card is-ink">
            <h2>{hours === 24 ? 'Finished jobs per hour' : 'Finished jobs per six hours'}</h2>
            <ThroughputChart data={throughput!.data} hours={hours} tall />
          </section>
          <div className="split">
            <section className="card">
              <h2>Completed by queue, all time</h2>
              <ul className="slots">
                {busiest.map((q) => (
                  <li key={q.id}><div><span>{q.name}</span><span className="meter" aria-hidden="true"><i style={{ width: `${((q.completed_count ?? 0) / top) * 100}%` }} /></span><span className="num">{q.completed_count ?? 0}</span></div></li>
                ))}
              </ul>
            </section>
            <section className="card is-violet rate">
              <h2>Success rate</h2>
              <b>{done + failed ? `${((done / (done + failed)) * 100).toFixed(1)}%` : '–'}</b>
              <p>{done + failed ? `${done.toLocaleString()} of ${(done + failed).toLocaleString()} jobs that finished in this period.` : 'Nothing finished in this period.'}</p>
            </section>
          </div>
        </>
      )}
    </>
  );
}
