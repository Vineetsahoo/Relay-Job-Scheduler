import { FormEvent, ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { api, ApiRequestError } from '../api/client';
import { useAuth } from '../AuthContext';
import { safeNext } from '../lib/next';
import { GoLink } from '../site/Handoff';
import { gsap, reducedMotion } from '../site/motion';
import { Icon } from '../ui/icons';
import { Logo } from '../ui/Logo';
import { Worker } from '../ui/Worker';
import './auth.css';

type Field = 'name' | 'organization_name' | 'email' | 'password';
type Errors = Partial<Record<Field, string>>;

const FIELDS = {
  'sign-in': ['email', 'password'],
  'sign-up': ['name', 'organization_name', 'email', 'password'],
} as const;

const LABEL: Record<Field, string> = { name: 'Your name', organization_name: 'Team or company', email: 'Email', password: 'Password' };

function check(field: Field, value: string, signUp: boolean): string | undefined {
  if (!value.trim()) return `Enter ${{ name: 'your name', organization_name: 'a team or company name', email: 'your email', password: signUp ? 'a password' : 'your password' }[field]}.`;
  if (field === 'email' && !/^\S+@\S+\.\S+$/.test(value.trim())) return 'That email looks incomplete, like name@example.com.';
  if (field === 'password' && signUp) {
    if (value.length < 8) return 'Use at least 8 characters.';
    if (new TextEncoder().encode(value).length > 72) return 'That is too long. Use 72 characters or fewer.';
  }
  return undefined;
}

/** A hint, not a rule: length does most of the work. */
function strength(p: string): { level: 0 | 1 | 2 | 3; text: string } {
  if (p.length < 8) return { level: 0, text: 'At least 8 characters. A few random words work well.' };
  const varied = new Set(p.toLowerCase()).size;
  if (varied < 5 || /^(password|12345678|qwerty)/i.test(p)) return { level: 1, text: 'Easy to guess.' };
  if (p.length < 12) return { level: 2, text: 'Fine. Longer is stronger.' };
  return { level: 3, text: 'Strong.' };
}

export function AuthPage({ mode }: { mode: 'sign-in' | 'sign-up' }) {
  const signUp = mode === 'sign-up';
  const fields: readonly Field[] = FIELDS[mode];
  const { user, checking, login, register } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));
  const uid = useId();

  const [values, setValues] = useState<Record<Field, string>>({ name: '', organization_name: '', email: '', password: '' });
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [focus, setFocus] = useState<Field | null>(null);
  const [visible, setVisible] = useState(false);
  const [caps, setCaps] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'sending' | 'leaving'>('idle');
  const [closed, setClosed] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const crew = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.title = signUp ? 'Create your Relay account' : 'Sign in to Relay';
    setErrors({});
    setFormError(null);
  }, [signUp]);

  useEffect(() => {
    api.get('/api/auth/config').then((c) => setClosed(c.registration === 'closed')).catch(() => undefined);
  }, []);

  if (checking) return null;
  if (user && phase === 'idle') return <Navigate to={next} replace />;

  function set(field: Field, value: string) {
    setValues((v) => ({ ...v, [field]: value }));
    setErrors((e) => ({ ...e, [field]: undefined }));
  }

  function fail(found: Errors) {
    setErrors(found);
    const first = fields.find((f) => found[f]);
    if (first) form.current?.querySelector<HTMLInputElement>(`[name="${first}"]`)?.focus();
    if (!reducedMotion()) gsap.fromTo(crew.current!.children, { x: 0 }, { keyframes: { x: [0, -9, 8, -5, 0] }, duration: 0.36, stagger: 0.04 });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (phase !== 'idle') return;
    setFormError(null);
    const found: Errors = {};
    for (const f of fields) found[f] = check(f, values[f], signUp);
    if (Object.values(found).some(Boolean)) return fail(found);

    setPhase('sending');
    try {
      if (signUp) await register(values.name, values.email, values.password, values.organization_name);
      else await login(values.email, values.password);
    } catch (err) {
      setPhase('idle');
      if (err instanceof ApiRequestError && err.details.length) {
        const known: Errors = {};
        for (const d of err.details) if (fields.includes(d.path as Field)) known[d.path as Field] ??= d.message;
        if (Object.keys(known).length) return fail(known);
      }
      if (err instanceof ApiRequestError && err.status === 409) return fail({ email: 'There is already an account with this email. Sign in instead.' });
      if (err instanceof ApiRequestError && err.status === 403) setClosed(true);
      else setFormError(err instanceof ApiRequestError && err.status === 401 ? 'That email and password do not match.' : err instanceof Error ? err.message : 'Something went wrong. Try again.');
      return fail({});
    }
    // Signed in. The crew runs off with the baton, then the dashboard opens.
    setPhase('leaving');
    if (reducedMotion()) return navigate(next, { replace: true });
    gsap.to(crew.current!.children, { x: window.innerWidth, duration: 0.6, ease: 'power2.in', stagger: 0.06, onComplete: () => navigate(next, { replace: true }) });
  }

  // How far along the form each legitimate answer has carried the baton.
  const legs = fields.map((f) => !check(f, values[f], signUp));
  const done = legs.filter(Boolean).length;
  const hiding = focus === 'password' && !visible;
  const typed = focus ? values[focus].length : 0;
  const look = focus ? { x: Math.min(1, 0.35 + typed / 40), y: fields.indexOf(focus) * 0.28 - 0.4 } : { x: 0.2, y: 0 };
  const meter = strength(values.password);

  return (
    <div className="auth">
      <a className="skip-link" href="#main">Skip to the form</a>
      <aside className="auth-side on-violet">
        <GoLink to="/" label="Relay" className="auth-logo" aria-label="Relay home"><Logo /></GoLink>
        <p className="auth-shout">{signUp ? <>Join the <span>relay.</span></> : <>Your jobs <span>missed you.</span></>}</p>
        <div className="auth-crew" ref={crew} aria-hidden="true">
          {['var(--lime)', 'var(--white)', 'var(--ink)'].map((color, i) => (
            <div key={color}>
              <Worker size={150} color={color} look={look} baton={i === Math.min(2, Math.floor((done / fields.length) * 3)) || phase === 'leaving'}
                mood={phase === 'leaving' ? 'running' : hiding ? 'shy' : 'idle'} />
            </div>
          ))}
        </div>
      </aside>

      <main id="main" className="auth-main">
        <form ref={form} onSubmit={submit} noValidate aria-labelledby={`${uid}-title`}>
          <h1 id={`${uid}-title`}>{signUp ? 'Create your account' : 'Sign in'}</h1>

          {signUp && closed ? (
            <Closed />
          ) : (
            <>
              {signUp && (
                <div className="auth-track" aria-hidden="true">
                  {fields.map((f, i) => <i key={f} className={legs[i] ? 'is-done' : ''} />)}
                  <b style={{ left: `${(done / fields.length) * 100}%` }} />
                </div>
              )}
              {fields.map((f) => (
                <div className={`auth-field${errors[f] ? ' has-error' : ''}`} key={f}>
                  <label htmlFor={`${uid}-${f}`}>{LABEL[f]}</label>
                  <div className="auth-input">
                    <input
                      id={`${uid}-${f}`}
                      name={f}
                      value={values[f]}
                      onChange={(e) => set(f, e.target.value)}
                      onFocus={() => setFocus(f)}
                      onBlur={() => { setFocus(null); setCaps(false); }}
                      onKeyUp={f === 'password' ? (e) => setCaps(e.getModifierState?.('CapsLock') ?? false) : undefined}
                      type={f === 'email' ? 'email' : f === 'password' && !visible ? 'password' : 'text'}
                      autoComplete={{ name: 'name', organization_name: 'organization', email: 'username', password: signUp ? 'new-password' : 'current-password' }[f]}
                      autoCapitalize={f === 'email' || f === 'password' ? 'none' : undefined}
                      spellCheck={false}
                      aria-invalid={errors[f] ? true : undefined}
                      aria-describedby={`${uid}-${f}-note`}
                    />
                    {f === 'password' && (
                      <button type="button" className="auth-eye" aria-pressed={visible} onClick={() => setVisible((v) => !v)}>
                        <Icon name={visible ? 'eyeOff' : 'eye'} />
                        <span className="sr-only">Show password</span>
                      </button>
                    )}
                  </div>
                  <div id={`${uid}-${f}-note`} className="auth-note" aria-live="polite">
                    {errors[f] ? <span className="auth-err">{errors[f]}</span>
                      : f === 'password' && caps ? 'Caps Lock is on.'
                      : f === 'password' && signUp ? <><span className={`auth-meter is-${values.password ? meter.level : 0}`} aria-hidden="true"><i /><i /><i /></span>{meter.text}</>
                      : null}
                  </div>
                </div>
              ))}
              {formError && <p className="auth-alert" role="alert">{formError}</p>}
              <button className="pill pill-violet auth-submit" type="submit" disabled={phase !== 'idle'}>
                {phase === 'idle' ? (signUp ? 'Create account' : 'Sign in') : phase === 'sending' ? 'One moment…' : 'Off we go'}
              </button>
            </>
          )}

          <GoLink className="pill pill-line auth-submit" to="/demo" label="Sample data">Look around with sample data</GoLink>
          {import.meta.env.DEV && !signUp && <SeededLogin fill={(email, password) => setValues((v) => ({ ...v, email, password }))} />}

          <p className="auth-swap">
            {signUp ? <>Already have an account? <GoLink to="/sign-in" label="Sign in">Sign in</GoLink></>
              : closed ? 'New here? Ask whoever runs this Relay for an account.'
              : <>New here? <GoLink to="/sign-up" label="Sign up">Create an account</GoLink></>}
          </p>
          {!signUp && (
            <details className="auth-forgot">
              <summary>Forgot your password?</summary>
              <p>Relay sends no email, so the reset happens on the server. Whoever runs it can use this command, which prints a new password once:</p>
              <pre tabIndex={0}>docker compose run --rm api dist/resetPassword.js you@example.com</pre>
            </details>
          )}
        </form>
      </main>
    </div>
  );
}

function Closed(): ReactNode {
  return (
    <div className="auth-closed">
      <p><strong>Sign-up is closed on this Relay.</strong> It closes by itself after the first account.</p>
      <p>Whoever runs it can open it again by setting <code>ALLOW_REGISTRATION=always</code> and restarting the API.</p>
    </div>
  );
}

/** Development only: `npm run seed` in server/ creates this login. Production bundles do not contain it. */
function SeededLogin({ fill }: { fill: (email: string, password: string) => void }) {
  return (
    <button type="button" className="auth-seed" onClick={() => fill('admin@demo.com', 'demo1234')}>
      Development build: fill in the seeded login
    </button>
  );
}
