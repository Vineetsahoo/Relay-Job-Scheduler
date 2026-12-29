import { ReactNode, useEffect, useRef, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { useAuth } from '../AuthContext';
import { NewSecretDialog, ProjectSwitcher } from '../components/ProjectSwitcher';
import { GoLink } from '../site/Handoff';
import { Icon, IconName } from '../ui/icons';
import { Logo } from '../ui/Logo';
import { Worker } from '../ui/Worker';
import { useBase } from './base';
import { CommandPalette } from './CommandPalette';

export const NAV: { to: string; label: string; icon: IconName }[] = [
  { to: '', label: 'Dashboard', icon: 'home' },
  { to: '/queues', label: 'Queues', icon: 'queues' },
  { to: '/workers', label: 'Workers', icon: 'workers' },
  { to: '/dead-letter', label: 'Dead letter', icon: 'dead' },
  { to: '/charts', label: 'Charts', icon: 'charts' },
  { to: '/settings', label: 'Settings', icon: 'settings' },
];

export function Layout({ children }: { children: ReactNode }) {
  const { user, logout, sample } = useAuth();
  const base = useBase();
  const { pathname } = useLocation();
  const [menu, setMenu] = useState(false);
  const [palette, setPalette] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setMenu(false);
    window.scrollTo(0, 0);
    document.title = `${NAV.find((n) => n.to && pathname.startsWith(base + n.to))?.label ?? 'Dashboard'}: Relay${sample ? ' sample' : ''}`;
  }, [pathname, base, sample]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((p) => !p);
      } else if (e.key === 'Escape' && menu) {
        setMenu(false);
        menuButton.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [menu]);

  return (
    <div className="shell">
      <a className="skip-link" href="#main">Skip to content</a>
      <aside className="side on-ink">
        <div className="side-top">
          <GoLink to="/" label="Relay" aria-label="Relay website"><Logo size={30} /></GoLink>
          <button ref={menuButton} className="side-toggle" aria-expanded={menu} aria-controls="side-menu" onClick={() => setMenu((m) => !m)}>
            <Icon name={menu ? 'close' : 'menu'} /><span className="sr-only">{menu ? 'Close menu' : 'Open menu'}</span>
          </button>
        </div>
        <div className={`side-menu${menu ? ' is-open' : ''}`} id="side-menu">
          <ProjectSwitcher />
          <button className="side-search" onClick={() => { setMenu(false); setPalette(true); }}>
            <Icon name="search" size={18} />Jump to…<kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'}</kbd>
          </button>
          <nav aria-label="Dashboard">
            {NAV.map((n) => (
              <NavLink key={n.to} to={base + n.to} end={!n.to}><Icon name={n.icon} />{n.label}</NavLink>
            ))}
          </nav>
          <div className="side-foot">
            {sample && (
              <div className="side-sample">
                <strong>Sample data</strong>
                <p>These jobs are made up. Change anything: a reload puts it back.</p>
                <GoLink to="/quickstart" label="Quickstart">Run the real one</GoLink>
              </div>
            )}
            <div className="side-user">
              <span className="avatar" aria-hidden="true">{user?.name?.charAt(0)?.toUpperCase() ?? 'U'}</span>
              <span className="side-name">{user?.name}<small>{user?.email}</small></span>
              <button onClick={logout} title={sample ? 'Leave the sample' : 'Sign out'}><Icon name="out" /><span className="sr-only">{sample ? 'Leave the sample' : 'Sign out'}</span></button>
            </div>
          </div>
        </div>
      </aside>
      <main id="main" className="main" tabIndex={-1}>{children}</main>
      <NewSecretDialog />
      {palette && <CommandPalette onClose={() => setPalette(false)} />}
    </div>
  );
}

export function PageHead({ title, sub, children }: { title: string; sub?: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {children && <div className="page-actions">{children}</div>}
    </header>
  );
}

export function Empty({ title, text, children, mood = 'idle' }: { title: string; text?: ReactNode; children?: ReactNode; mood?: 'idle' | 'shy' }) {
  return (
    <div className="empty">
      <Worker size={96} mood={mood} />
      <h2>{title}</h2>
      {text && <p>{text}</p>}
      {children}
    </div>
  );
}

/** What a page shows before its first answer: an error if there was one, otherwise a quiet wait. */
export function Waiting({ error, retry }: { error: string | null; retry: () => void }) {
  return error
    ? <Empty title="This did not load" text={error} mood="shy"><button className="btn btn-primary" onClick={retry}>Try again</button></Empty>
    : <div className="waiting" role="status">Loading…</div>;
}
