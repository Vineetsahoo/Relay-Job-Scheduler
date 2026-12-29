import { useNavigate, Link } from 'react-router-dom';
import { api } from '../api/client';
import { Queue } from '../api/types';
import { useBase, usePoll } from '../app/base';
import { Empty, PageHead, Waiting } from '../app/Layout';
import { NewProject } from '../components/ProjectSwitcher';
import { duration, JobStatusBadge, relativeTime } from '../components/StatusUI';
import { ThroughputChart } from '../components/ThroughputChart';
import { Bucket } from '../lib/buckets';
import { useProjects } from '../ProjectContext';
import { Icon } from '../ui/icons';

interface Summary { jobs_by_status: { status: string; count: number }[]; queue_count: number; active_worker_count: number }
interface Recent { id: string; queue_name: string; type: string; status: string; attempt_count: number; max_attempts: number; created_at: string; started_at: string | null; completed_at: string | null }

export function OverviewPage() {
  const { activeProject, loading } = useProjects();
  const base = useBase();
  const navigate = useNavigate();
  const id = activeProject?.id;

  const { data, error, reload } = usePoll(
    () => !id ? null : Promise.all([
      api.get(`/api/dashboard/summary?project_id=${id}`) as Promise<Summary>,
      api.get(`/api/dashboard/throughput?project_id=${id}&hours=24`) as Promise<{ data: Bucket[] }>,
      api.get(`/api/queues?project_id=${id}`) as Promise<{ data: Queue[] }>,
      api.get(`/api/dashboard/recent?project_id=${id}`) as Promise<{ data: Recent[] }>,
    ]),
    5000,
    [id]
  );

  if (!activeProject) {
    if (loading) return <Waiting error={null} retry={reload} />;
    return (
      <Empty title="Start with a project" text="A project holds your queues, one API key and one signing secret.">
        <NewProject className="btn btn-primary" />
      </Empty>
    );
  }
  if (!data) return <Waiting error={error} retry={reload} />;

  const [summary, throughput, queues, recent] = data;
  const count = (...s: string[]) => summary.jobs_by_status.filter((x) => s.includes(x.status)).reduce((n, x) => n + x.count, 0);
  const slots = queues.data.reduce((n, q) => n + q.concurrency_limit, 0);
  const completed = count('completed');
  const dead = count('dead_letter');

  return (
    <>
      <PageHead title="Dashboard" sub={`${activeProject.name}, ${summary.active_worker_count} ${summary.active_worker_count === 1 ? 'worker' : 'workers'} online`}>
        <Link className="btn btn-primary" to={`${base}/queues`}><Icon name="queues" size={18} />Open queues</Link>
      </PageHead>

      <div className="tiles">
        <div className="tile is-ink"><span><Icon name="check" size={18} />Completed</span><b>{completed.toLocaleString()}</b><small>all time</small></div>
        <div className="tile is-violet"><span><Icon name="bolt" size={18} />Running now</span><b>{count('running', 'claimed')}</b><small>of {slots} slots across {summary.queue_count} queues</small></div>
        <div className="tile is-lime"><span><Icon name="queues" size={18} />Waiting</span><b>{count('queued', 'scheduled', 'retrying')}</b><small>{count('scheduled')} scheduled, {count('retrying')} retrying</small></div>
        <Link className="tile is-white" to={`${base}/dead-letter`}><span><Icon name="dead" size={18} />Dead letter</span><b>{dead}</b><small>{dead ? 'Review them' : 'Nothing to review'}</small></Link>
      </div>

      <div className="split">
        <section className="card is-ink">
          <h2>Last 24 hours</h2>
          <ThroughputChart data={throughput.data} hours={24} />
        </section>
        <section className="card">
          <h2>Slots in use</h2>
          {queues.data.length === 0 && <p className="text-secondary">No queues yet. <Link className="link" to={`${base}/queues`}>Create one</Link>.</p>}
          <ul className="slots">
            {queues.data.slice(0, 7).map((q) => (
              <li key={q.id}>
                <Link to={`${base}/queues/${q.id}`}>
                  <span>{q.name}{q.is_paused && <small>paused</small>}</span>
                  <Meter value={q.running_count ?? 0} max={q.concurrency_limit} />
                  <span className="num">{q.running_count ?? 0}/{q.concurrency_limit}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      </div>

      <section className="card">
        <h2>Newest jobs</h2>
        {recent.data.length === 0 ? <p className="text-secondary">Jobs show up here as soon as you send one.</p> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Job</th><th>Queue</th><th>Status</th><th>Attempt</th><th>Took</th><th>Created</th></tr></thead>
              <tbody>
                {recent.data.map((j) => (
                  <tr key={j.id} className="clickable" onClick={() => navigate(`${base}/jobs/${j.id}`)}>
                    <td><Link className="mono strong" to={`${base}/jobs/${j.id}`}>{j.type}</Link></td>
                    <td>{j.queue_name}</td>
                    <td><JobStatusBadge status={j.status} /></td>
                    <td className="num">{j.attempt_count} of {j.max_attempts}</td>
                    <td className="num">{j.started_at && j.completed_at ? duration(new Date(j.completed_at).getTime() - new Date(j.started_at).getTime()) : '–'}</td>
                    <td className="text-secondary">{relativeTime(j.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

export function Meter({ value, max }: { value: number; max: number }) {
  return <span className="meter" aria-hidden="true"><i style={{ width: `${Math.min(100, (value / Math.max(1, max)) * 100)}%` }} /></span>;
}
