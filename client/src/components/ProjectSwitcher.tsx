import { useState } from 'react';
import { useProjects } from '../ProjectContext';
import { Modal } from './Modal';
import { SecretField } from './SecretField';

export function ProjectSwitcher() {
  const { projects, organizations, activeProject, setActiveProjectId, createProject } = useProjects();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ name: string; secret: string } | null>(null);

  async function handleCreate() {
    if (!name.trim() || organizations.length === 0) return;
    setError(null);
    try {
      const projectName = name.trim();
      const secret = await createProject(projectName, organizations[0].id);
      setName('');
      setCreating(false);
      setCreated({ name: projectName, secret });
    } catch (err: any) {
      setError(err.message);
    }
  }

  return (
    <div className="row" style={{ alignItems: 'center', gap: 8 }}>
      {projects.length > 0 && (
        <select
          value={activeProject?.id ?? ''}
          onChange={(e) => setActiveProjectId(e.target.value)}
          style={{ width: 200, borderRadius: 'var(--radius-pill)', fontWeight: 600 }}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>{p.name}</option>
          ))}
        </select>
      )}

      {creating ? (
        <>
          <input
            placeholder="Project name"
            aria-label="Project name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            style={{ width: 160 }}
            autoFocus
          />
          <button className="btn btn-primary btn-sm" onClick={handleCreate}>Create</button>
          <button className="btn btn-sm" onClick={() => { setCreating(false); setError(null); }}>Cancel</button>
          {error && <span className="error-text" role="alert" style={{ margin: 0 }}>{error}</span>}
        </>
      ) : (
        <button className="btn btn-sm" onClick={() => setCreating(true)}>+ New project</button>
      )}
      {created && (
        <Modal title={`${created.name} created`} onClose={() => setCreated(null)}>
          <p className="text-secondary" style={{ fontSize: 13, lineHeight: 1.55, margin: '0 0 16px' }}>
            Relay signs every HTTP delivery for this project with this secret. Add it to your receiver so it can
            verify the <span className="mono">Relay-Signature</span> header.
          </p>
          <SecretField label="Signing secret" value={created.secret} />
          <div className="row spacer-top">
            <button className="btn btn-primary" onClick={() => setCreated(null)}>I&apos;ve copied it</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
