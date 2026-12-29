import { FormEvent, useId, useState } from 'react';
import { api, ApiRequestError } from '../api/client';
import { usePoll } from '../app/base';
import { PageHead } from '../app/Layout';
import { useAuth } from '../AuthContext';
import { DeveloperAccess } from '../components/DeveloperAccess';
import { relativeTime } from '../components/StatusUI';
import { useProjects } from '../ProjectContext';

export function SettingsPage() {
  const { user, logout, sample } = useAuth();
  const { activeProject, organizations, patchProject } = useProjects();
  const activeRole = organizations.find((o) => o.id === activeProject?.organization_id)?.role;

  return (
    <>
      <PageHead title="Settings" sub={activeProject ? `Developer access for ${activeProject.name}, and your account` : 'Your account'} />
      <div className="settings-grid">
        {activeProject && <DeveloperAccess project={activeProject} role={activeRole} onProjectChange={(patch) => patchProject(activeProject.id, patch)} />}
        <section className="card is-ink account">
          <h2>Account</h2>
          <p className="account-name">{user?.name}</p>
          <p>{user?.email}</p>
          <ul>{organizations.map((o) => <li key={o.id}>{o.name}, {o.role}</li>)}</ul>
          <button className="pill pill-lime" onClick={logout}>{sample ? 'Leave the sample' : 'Sign out'}</button>
        </section>
        {sample
          ? <section className="card"><h2>Password and devices</h2><p className="text-secondary">In a real install, this is where you change your password and sign out of other devices. The sample has no account.</p></section>
          : <><Password /><Sessions /></>}
      </div>
    </>
  );
}

function Password() {
  const uid = useId();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (next.length < 8) return setNote({ ok: false, text: 'Use at least 8 characters for the new password.' });
    setSaving(true);
    setNote(null);
    try {
      const { ended } = await api.post('/api/auth/password', { current_password: current, new_password: next });
      setCurrent('');
      setNext('');
      setNote({ ok: true, text: ended ? `Password changed. ${ended} other ${ended === 1 ? 'device was' : 'devices were'} signed out.` : 'Password changed.' });
    } catch (err) {
      setNote({ ok: false, text: err instanceof ApiRequestError && err.details[0] ? err.details[0].message : err instanceof Error ? err.message : 'Could not change the password.' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="card">
      <h2>Password</h2>
      <form onSubmit={save}>
        <input type="text" name="username" autoComplete="username" hidden readOnly value="" />
        <div className="field"><label htmlFor={`${uid}c`}>Current password</label><input id={`${uid}c`} type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} /></div>
        <div className="field"><label htmlFor={`${uid}n`}>New password</label><input id={`${uid}n`} type="password" autoComplete="new-password" required value={next} onChange={(e) => setNext(e.target.value)} /></div>
        <p role="status" className={note?.ok ? 'ok-text' : 'error-text'}>{note?.text}</p>
        <button className="btn btn-primary" disabled={saving}>{saving ? 'Changing…' : 'Change password'}</button>
      </form>
    </section>
  );
}

interface Session { id: string; user_agent: string; created_at: string; current: boolean }

function device(ua: string): string {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : ua.split(/[ /]/)[0] || 'Unknown client';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

function Sessions() {
  const { data, error, reload } = usePoll<{ data: Session[] }>(() => api.get('/api/auth/sessions'), 60_000, []);
  const [failed, setFailed] = useState<string | null>(null);
  const others = data?.data.filter((s) => !s.current).length ?? 0;
  return (
    <section className="card">
      <h2>Where you are signed in</h2>
      <ul className="sessions">
        {data?.data.map((s) => <li key={s.id}><strong>{device(s.user_agent)}</strong><span>{s.current ? 'This device' : `Signed in ${relativeTime(s.created_at)}`}</span></li>)}
      </ul>
      {(failed ?? error) && <p className="error-text" role="alert">{failed ?? error}</p>}
      <button className="btn" disabled={!others} onClick={() => api.post('/api/auth/logout-others').then(reload).catch((e: Error) => setFailed(e.message))}>
        {others ? `Sign out ${others} other ${others === 1 ? 'device' : 'devices'}` : 'No other devices'}
      </button>
    </section>
  );
}
