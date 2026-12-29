import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client';
import { Queue } from '../api/types';
import { useBase, usePoll } from '../app/base';
import { Empty, PageHead, Waiting } from '../app/Layout';
import { Modal } from '../components/Modal';
import { useProjects } from '../ProjectContext';
import { Icon } from '../ui/icons';
import { Meter } from './Overview';

export function QueuesPage() {
  const { activeProject } = useProjects();
  const base = useBase();
  const [showCreate, setShowCreate] = useState(false);
  const [search, setSearch] = useState('');
  const [failed, setFailed] = useState<string | null>(null);
  const id = activeProject?.id;
  const { data, error, reload } = usePoll<{ data: Queue[] }>(() => (id ? api.get(`/api/queues?project_id=${id}`) : null), 5000, [id]);

  async function togglePause(q: Queue) {
    setFailed(null);
    try {
      await api.patch(`/api/queues/${q.id}`, { is_paused: !q.is_paused });
      reload();
    } catch (err) {
      setFailed(err instanceof Error ? err.message : 'Could not change the queue.');
    }
  }

  if (!activeProject) return <Empty title="Create a project first" text="Queues belong to a project. Use the menu to make one." />;
  if (!data) return <Waiting error={error} retry={reload} />;
  const queues = data.data.filter((q) => q.name.toLowerCase().includes(search.trim().toLowerCase()));
  const create = <button className="btn btn-primary" onClick={() => setShowCreate(true)}><Icon name="plus" size={18} />New queue</button>;

  return (
    <>
      <PageHead title="Queues" sub={activeProject.name}>
        {data.data.length > 0 && <input className="search" type="search" aria-label="Search queues" placeholder="Search queues" value={search} onChange={(e) => setSearch(e.target.value)} />}
        {data.data.length > 0 && create}
      </PageHead>
      {failed && <p className="alert" role="alert">{failed}</p>}
      {data.data.length === 0 ? (
        <Empty title="No queues yet" text="A queue sets how many jobs run at once, how fast, and how they retry.">{create}</Empty>
      ) : (
        <section className="card">
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Queue</th><th>Status</th><th>Priority</th><th>Slots in use</th><th>Retry</th><th>Queued</th><th>Completed</th><th>Dead</th><th><span className="sr-only">Actions</span></th></tr>
              </thead>
              <tbody>
                {queues.map((q) => (
                  <tr key={q.id}>
                    <td><Link className="strong link-quiet" to={`${base}/queues/${q.id}`}>{q.name}</Link></td>
                    <td><span className={`badge ${q.is_paused ? 'badge-paused' : 'badge-completed'}`}>{q.is_paused ? 'Paused' : 'Active'}</span></td>
                    <td className="num">{q.priority}</td>
                    <td className="num"><Meter value={q.running_count ?? 0} max={q.concurrency_limit} />{q.running_count ?? 0} of {q.concurrency_limit}</td>
                    <td>{q.strategy ?? 'fixed'}</td>
                    <td className="num">{q.queued_count ?? 0}</td>
                    <td className="num">{q.completed_count ?? 0}</td>
                    <td className="num">{q.dead_letter_count ? <Link className="link" to={`${base}/dead-letter?queue=${q.id}`}>{q.dead_letter_count}</Link> : 0}</td>
                    <td className="right"><button className="btn btn-sm" aria-label={`${q.is_paused ? 'Resume' : 'Pause'} ${q.name}`} onClick={() => togglePause(q)}>{q.is_paused ? 'Resume' : 'Pause'}</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
            {queues.length === 0 && <p className="table-none">No queue matches “{search}”.</p>}
          </div>
        </section>
      )}
      {showCreate && <CreateQueueModal projectId={activeProject.id} onClose={() => setShowCreate(false)} onCreated={reload} />}
    </>
  );
}

function CreateQueueModal({ projectId, onClose, onCreated }: { projectId: string; onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState('');
  const [priority, setPriority] = useState(0);
  const [concurrency, setConcurrency] = useState(5);
  const [strategy, setStrategy] = useState<'fixed' | 'linear' | 'exponential'>('exponential');
  const [baseDelay, setBaseDelay] = useState(30);
  const [maxAttempts, setMaxAttempts] = useState(5);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit() {
    setError(null);
    setSubmitting(true);
    try {
      await api.post('/api/queues', {
        project_id: projectId,
        name,
        priority,
        concurrency_limit: concurrency,
        retry_policy: {
          strategy,
          base_delay_seconds: baseDelay,
          max_delay_seconds: 3600,
          max_attempts: maxAttempts,
        },
      });
      onCreated();
      onClose();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal title="New queue" onClose={onClose}>
      <div className="field">
        <label>Name</label>
          <input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="emails" />
      </div>
      <div className="row">
        <div className="field">
          <label>Priority (higher runs first)</label>
          <input aria-label="Priority (higher runs first)" type="number" value={priority} onChange={(e) => setPriority(Number(e.target.value))} />
        </div>
        <div className="field">
          <label>Concurrency limit</label>
          <input aria-label="Concurrency limit" type="number" min={1} value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))} />
        </div>
      </div>

      <div className="section-heading" style={{ margin: '4px 0 12px' }}>Retry policy</div>
      <div className="field">
        <label>Strategy</label>
          <select aria-label="Strategy" value={strategy} onChange={(e) => setStrategy(e.target.value as any)}>
          <option value="fixed">Fixed delay</option>
          <option value="linear">Linear backoff</option>
          <option value="exponential">Exponential backoff</option>
        </select>
      </div>
      <div className="row">
        <div className="field">
          <label>Base delay (seconds)</label>
          <input aria-label="Base delay (seconds)" type="number" min={1} value={baseDelay} onChange={(e) => setBaseDelay(Number(e.target.value))} />
        </div>
        <div className="field">
          <label>Max attempts</label>
          <input aria-label="Max attempts" type="number" min={0} value={maxAttempts} onChange={(e) => setMaxAttempts(Number(e.target.value))} />
        </div>
      </div>

      {error && <div className="error-text">{error}</div>}

      <div className="row spacer-top">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" onClick={submit} disabled={!name || submitting}>
          {submitting ? 'Creating…' : 'Create queue'}
        </button>
      </div>
    </Modal>
  );
}
