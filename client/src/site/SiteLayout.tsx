import { ReactNode, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from '../AuthContext';
import { Icon } from '../ui/icons';
import { Logo } from '../ui/Logo';
import { GoLink } from './Handoff';
import { lockScroll, startScroll } from './motion';
import './site.css';

export const REPO = 'https://github.com/Vineetsahoo/Relay-Job-Scheduler';

const LINKS = [
  { to: '/how-it-works', label: 'How it works' },
  { to: '/features', label: 'Features' },
  { to: '/proof', label: 'Proof' },
  { to: '/quickstart', label: 'Quickstart' },
  { to: '/docs', label: 'Docs' },
];

export function SiteLayout({ title, children }: { title: string; children: ReactNode }) {
  useEffect(startScroll, []);
  useEffect(() => {
    document.title = title;
  }, [title]);
  return (
    <div className="site">
      <a className="skip-link" href="#main">Skip to content</a>
      <Nav />
      <main id="main" tabIndex={-1}>{children}</main>
      <Footer />
    </div>
  );
}

function Nav() {
  const { user } = useAuth();
  const { pathname } = useLocation();
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);

  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    lockScroll(open);
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      toggle.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      lockScroll(false);
    };
  }, [open]);

  const account = user
    ? <GoLink className="pill pill-lime" to="/app" label="Dashboard">Open dashboard</GoLink>
    : <GoLink className="pill pill-lime" to="/sign-in" label="Sign in">Sign in</GoLink>;

  return (
    <header className="nav-wrap">
      <nav className="nav on-ink" aria-label="Main">
        <GoLink to="/" label="Relay" className="nav-logo" aria-label="Relay home"><Logo size={28} /></GoLink>
        <ul className={`nav-links${open ? ' is-open' : ''}`} id="nav-links">
          {LINKS.map((l) => (
            <li key={l.to}>
              <GoLink to={l.to} label={l.label} aria-current={pathname === l.to ? 'page' : undefined}>{l.label}</GoLink>
            </li>
          ))}
          <li className="nav-only-small"><GoLink to="/demo" label="Sample data">Sample dashboard</GoLink></li>
        </ul>
        {account}
        <button ref={toggle} className="nav-toggle" aria-expanded={open} aria-controls="nav-links" onClick={() => setOpen((o) => !o)}>
          <Icon name={open ? 'close' : 'menu'} />
          <span className="sr-only">{open ? 'Close menu' : 'Open menu'}</span>
        </button>
      </nav>
    </header>
  );
}

function Footer() {
  return (
    <footer className="footer on-violet">
      <StretchWord />
      <div className="footer-row">
        <p>A self-hosted HTTP job and cron scheduler.</p>
        <ul>
          <li><GoLink to="/docs" label="Docs">Docs</GoLink></li>
          <li><GoLink to="/demo" label="Sample data">Sample dashboard</GoLink></li>
          <li><a href={REPO}>GitHub</a></li>
          <li><a href={`${REPO}/blob/main/LICENSE.md`}>MIT licence</a></li>
        </ul>
      </div>
    </footer>
  );
}

/** The wordmark as rubber: each letter grows toward the pointer. */
function StretchWord() {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={ref}
      className="stretch"
      aria-hidden="true"
      onPointerMove={(e) => {
        if (e.pointerType !== 'mouse') return;
        for (const el of ref.current!.children as unknown as HTMLElement[]) {
          const box = el.getBoundingClientRect();
          const near = Math.max(0, 1 - Math.abs(e.clientX - (box.left + box.width / 2)) / 340);
          el.style.transform = `scaleY(${0.62 + near * near * 0.38})`;
        }
      }}
      onPointerLeave={() => {
        for (const el of ref.current!.children as unknown as HTMLElement[]) el.style.transform = '';
      }}
    >
      {'RELAY'.split('').map((c, i) => <span key={i}>{c}</span>)}
    </div>
  );
}
