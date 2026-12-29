import { FormEvent, useId, useState } from 'react';
import { useProjects } from '../ProjectContext';
import { Icon } from '../ui/icons';
import { Modal } from './Modal';
import { SecretField } from './SecretField';

export function ProjectSwitcher() {
  const { projects, activeProject, setActiveProjectId } = useProjects();
  return (
    <div className="switcher">
      {projects.length > 0 && (
        <select aria-label="Project" value={activeProject?.id ?? ''} onChange={(e) => setActiveProjectId(e.target.value)}>
          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      )}
      <NewProject className="switcher-new" compact={projects.length > 0} />
    </div>
  );
}

/** Asks for a name. The signing secret is then shown by NewSecretDialog. */
export function NewProject({ className, compact }: { className: string; compact?: boolean }) {
  const { organizations, createProject } = useProjects();
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  function close() {
    setOpen(false);
    setName('');
    setError(null);
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return setError('Give the project a name.');
    if (!organizations.length) return setError('Your account has no organization to put a project in.');
    setSaving(true);
    setError(null);
    try {
      await createProject(name.trim(), organizations[0].id);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the project. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <button className={className} onClick={() => setOpen(true)} title="New project">
        <Icon name="plus" size={18} /><span className={compact ? 'sr-only' : undefined}>New project</span>
      </button>
      {open && (
        <Modal title="New project" onClose={close}>
          <form onSubmit={create}>
            <div className="field">
              <label htmlFor={uid}>Name</label>
              <input id={uid} value={name} onChange={(e) => setName(e.target.value)} placeholder="Shop backend" autoComplete="off" />
            </div>
            {error && <div className="error-text" role="alert">{error}</div>}
            <div className="row spacer-top">
              <button type="button" className="btn" onClick={close}>Cancel</button>
              <button className="btn btn-primary" disabled={saving}>{saving ? 'Creating…' : 'Create project'}</button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}

/** Shown by the layout, above whatever page is open. */
export function NewSecretDialog() {
  const { newSecret, dismissNewSecret } = useProjects();
  if (!newSecret) return null;
  return (
    <Modal title={`${newSecret.name} is ready`} onClose={dismissNewSecret}>
      <p className="confirm-text">Relay signs every delivery for this project with the secret below. Add it to your receiver so it can check the <code>Relay-Signature</code> header.</p>
      <SecretField label="Signing secret" value={newSecret.secret} />
      <div className="row spacer-top"><button className="btn btn-primary" onClick={dismissNewSecret}>I have copied it</button></div>
    </Modal>
  );
}
