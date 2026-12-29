import { ReactNode, useState } from 'react';
import { Icon } from '../../ui/icons';
import { Worker, WorkerMood } from '../../ui/Worker';
import { GoLink } from '../Handoff';
import { ChaosField, RUN } from '../scenes/ChaosField';
import { FiveLegs } from '../scenes/FiveLegs';
import { INSTALL, Terminal } from '../scenes/Finish';
import { TrafficSpike } from '../scenes/TrafficSpike';
import { REPO, SiteLayout } from '../SiteLayout';

const doc = (path: string) => `${REPO}/blob/main/${path}`;

function PageHero({ title, text, tone, worker, mood = 'idle' }: { title: string; text: string; tone: string; worker: string; mood?: WorkerMood }) {
  const dark = tone === 'violet' || tone === 'ink';
  return (
    <section className={`page-hero tone-${tone}${dark ? ` on-${tone}` : ''}`}>
      <h1>{title}</h1>
      <p>{text}</p>
      <Worker className="peek" color={worker} mood={mood} edge={tone === 'ink' ? 'var(--white)' : 'var(--ink)'} look={{ x: -0.9, y: -0.4 }} baton />
    </section>
  );
}

function Rows({ items }: { items: [title: string, text: string, code: string][] }) {
  return (
    <div className="rows">
      {items.map(([title, text, code]) => (
        <div key={title}><h3>{title}</h3><p>{text}</p><code>{code}</code></div>
      ))}
    </div>
  );
}

const Next = ({ children }: { children: ReactNode }) => <div className="next">{children}</div>;

export function HowItWorksPage() {
  return (
    <SiteLayout title="How Relay works">
      <PageHero tone="lime" worker="var(--violet)" title="Built for the bad day." text="Most schedulers work when nothing goes wrong. Relay is built around a worker dying, a clock drifting and a receiver answering twice." />
      <FenceLab />
      <FiveLegs />
      <section className="block">
        <h2 className="shout">Who owns a job, and until when.</h2>
        <Rows items={[
          ['Claim', 'One atomic update takes a queue slot, marks the job running, and stamps it with a lease and a new fence.', 'fence + 1'],
          ['Renew', 'The worker renews on a timer. The lease is the job timeout plus 30 seconds, counted from the last renewal.', 'timeout + 30 s'],
          ['Finish', 'The result is written only if the job is still running with the same fence.', 'status and fence match'],
          ['Reap', 'Expired leases are closed as lost and retried. Lease checks use the database clock, never a worker’s.', 'every 10 s'],
        ]} />
      </section>
      <section className="block on-ink">
        <h2 className="shout">A job can arrive twice. It cannot vanish.</h2>
        <p>If your endpoint does the work and the reply gets lost on the way back, Relay sends the job again. No HTTP scheduler can avoid that, so it gives your receiver what it needs to spot a repeat.</p>
        <Rows items={[
          ['Spot a repeat', 'The job id stays the same on every attempt. Remember the ones you have handled.', 'Relay-Job-Id'],
          ['Prove who sent it', 'The signature covers the timestamp and the exact body.', 'Relay-Signature: v1=…'],
          ['Say stop', 'If a job can never succeed, answer with this header and it goes straight to dead letters.', 'Relay-No-Retry: true'],
        ]} />
      </section>
      <Next>
        <GoLink className="pill pill-ink" to="/proof" label="Proof">See it take 147 kills</GoLink>
        <a className="pill pill-line" href={doc('docs/design-decisions.md')}>Read the design notes</a>
      </Next>
    </SiteLayout>
  );
}

/** Fencing you can operate: freeze a worker, let another take over, then wake the first one up. */
function FenceLab() {
  const [step, setStep] = useState(0);
  const say = [
    'Worker A holds the job with fence 1. Freeze it, as a long pause or a dead network would.',
    'Worker A is frozen and its lease has run out. The reaper re-queued the job, so Worker B can claim it.',
    'Worker B holds the job with fence 2. Now wake Worker A. It still thinks the job is its own.',
    'Worker A tried to write “completed” with fence 1. The database holds fence 2, so the write matched nothing. Worker B finishes in peace.',
  ][step];
  return (
    <section className="block on-ink" aria-labelledby="fence-title">
      <h2 className="shout" id="fence-title">Try to cheat the fence.</h2>
      <div className="fence-lab">
        <div className="fence-card">
          <h3>Worker A, fence 1</h3>
          <Worker size={120} edge="var(--white)" color="var(--violet)" mood={step === 1 || step === 2 ? 'shy' : 'idle'} baton={step < 3} look={{ x: 0.9, y: 0 }} />
          <button className="pill pill-lime" disabled={step !== 0 && step !== 2} onClick={() => setStep(step === 0 ? 1 : 3)}>
            {step === 0 ? 'Freeze Worker A' : step === 3 ? 'Write refused' : 'Wake Worker A'}
          </button>
        </div>
        <div className="fence-card is-db">
          <h3>Job 4471 in MongoDB</h3>
          <div className="fence-num">{step < 2 ? 'fence 1' : 'fence 2'}</div>
          <p>{step === 1 ? 'Queued again' : step === 3 ? 'Completed by Worker B' : `Running on Worker ${step === 0 ? 'A' : 'B'}`}</p>
          {step === 3 && <button className="pill pill-ink" onClick={() => setStep(0)}>Start over</button>}
        </div>
        <div className="fence-card">
          <h3>Worker B{step >= 2 ? ', fence 2' : ''}</h3>
          <Worker size={120} edge="var(--white)" color="var(--violet)" baton={step >= 2} look={{ x: -0.9, y: 0 }} />
          <button className="pill pill-lime" disabled={step !== 1} onClick={() => setStep(2)}>Claim the job</button>
        </div>
      </div>
      <p className="fence-say" role="status">{say}</p>
    </section>
  );
}

export function FeaturesPage() {
  return (
    <SiteLayout title="Relay features">
      <PageHero tone="violet" worker="var(--lime)" title="Everything a job needs." text="Delivery, safety, scheduling and operations, in one service that sits next to MongoDB." />
      <section className="block">
        <h2 className="shout">Delivery</h2>
        <Rows items={[
          ['Leases and fencing', 'A crashed worker’s job is picked up again, and its late writes are refused.', 'fence'],
          ['Retry policies', 'Fixed, linear or exponential, with a base delay, a ceiling and a limit on attempts.', '"strategy": "exponential"'],
          ['Delayed jobs', 'Run at a time, or after a delay.', '"delay_seconds": 30'],
          ['Safe to resend', 'Send the same key twice and you get one job.', 'Idempotency-Key'],
          ['Dead letters', 'Jobs that run out of attempts are kept with their last error, ready to replay.', 'dead_letter'],
        ]} />
      </section>
      <TrafficSpike />
      <section className="block">
        <h2 className="shout">Safe before you touch a setting</h2>
        <Rows items={[
          ['Signed requests', 'HMAC-SHA256 with secret rotation. The old secret keeps working for 24 hours.', 'Relay-Signature: v1=…'],
          ['SSRF guard', 'Addresses are resolved, checked and pinned. Redirects are limited and checked again.', '169.254.169.254 blocked'],
          ['Encrypted at rest', 'Signing secrets and job headers are stored with AES-256-GCM.', 'RELAY_ENCRYPTION_KEY'],
          ['Project API keys', 'Shown once, stored as a hash, limited to one project.', 'Bearer rk_live_…'],
          ['Sessions you can end', 'Sign-in lives in an HttpOnly cookie backed by a server record. End it from any device.', 'HttpOnly, SameSite=Lax'],
        ]} />
      </section>
      <section className="block on-ink">
        <h2 className="shout">Schedules and operations</h2>
        <Rows items={[
          ['Cron with time zones', 'Each due time fires once, even with many workers.', '"timezone": "Asia/Kolkata"'],
          ['Prometheus metrics', 'Slot drift, lease renewals, job counts and more.', 'relay_slot_drift'],
          ['Health and readiness', 'Separate answers for “alive” and “ready to serve”.', '/health and /ready'],
          ['Runbooks', 'Upgrades, poison jobs, slot drift and secret rotation, written down.', 'docs/runbooks.md'],
        ]} />
      </section>
      <Next>
        <GoLink className="pill pill-ink" to="/demo" label="Sample data">Open the sample dashboard</GoLink>
        <GoLink className="pill pill-line" to="/how-it-works" label="How it works">How it works</GoLink>
      </Next>
    </SiteLayout>
  );
}

export function ProofPage() {
  return (
    <SiteLayout title="Relay: the proof">
      <ChaosField heading="h1" />
      <section className="block">
        <h2 className="shout">The whole result, good and bad.</h2>
        <p>One run of the chaos test in CI, on the code released as version 2.</p>
        <dl className="big-nums">
          {([
            ['jobs completed, of 2,000', '2,000'],
            ['jobs lost or dead-lettered', '0'],
            ['workers killed', String(RUN.kills)],
            ['attempts recovered by the reaper', String(RUN.reaped)],
            ['jobs that needed more than one attempt', String(RUN.retried)],
            ['delivered more than once', String(RUN.twice)],
            ['median time, create to complete', '33.1 s'],
            ['95th percentile', '409.7 s'],
          ] as const).map(([label, n]) => <div key={label}><dt>{label}</dt><dd>{n}</dd></div>)}
        </dl>
        <p style={{ marginTop: 40 }}>The times are long because workers keep dying. A killed attempt is retried only after its lease runs out, which can take five and a half minutes with the default timeout.</p>
      </section>
      <section className="block on-ink">
        <h2 className="shout">Eight checks. All passed.</h2>
        <ul className="checks">
          {['Every job created is still there', 'Every job reached an end state', 'No job is missing or stuck', 'Nothing completed without a 2xx from the receiver', 'Running counts return to zero on every queue', 'Slot drift is zero', 'Workers really were killed', 'The reaper really recovered attempts'].map((c) => (
            <li key={c}><Icon name="check" size={24} />{c}</li>
          ))}
        </ul>
      </section>
      <section className="block">
        <h2 className="shout">What Relay does not promise</h2>
        <Rows items={[
          ['Exactly once', 'Delivery is at least once. Your receiver has to spot repeats.', 'Relay-Job-Id'],
          ['Endless scale', 'The cost of polling grows with the number of queues.', 'POLL_INTERVAL_MS'],
          ['Automatic cleanup', 'Old job history does not expire yet. The runbook shows how to clear it.', 'docs/runbooks.md'],
        ]} />
      </section>
      <Next>
        <a className="pill pill-ink" href={doc('scripts/chaos.ts')}>Run the test yourself</a>
        <GoLink className="pill pill-line" to="/quickstart" label="Quickstart">Quickstart</GoLink>
      </Next>
    </SiteLayout>
  );
}

const FIRST_JOB = [
  'export RELAY_KEY=rk_live_...',
  `curl -sS -X POST http://localhost:5173/v1/queues/emails/jobs \\
  -H "Authorization: Bearer $RELAY_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: order-4471" \\
  -d '{ "type": "http",
        "payload": { "url": "https://example.com/hooks/relay",
                     "method": "POST",
                     "body": { "order_id": 4471 } } }'`,
];

export function QuickstartPage() {
  return (
    <SiteLayout title="Relay quickstart">
      <PageHero tone="ink" worker="var(--violet)" mood="running" title="Running in minutes." text="You need Docker with Compose. MongoDB comes with the stack, or bring your own." />
      <section className="block">
        <ol className="steps">
          <li><div><h2>Start everything</h2><p>This makes two secrets, then starts MongoDB, the API, two workers and this website.</p><Terminal lines={INSTALL} /></div></li>
          <li><div><h2>Create your account</h2><p>Open <code>http://localhost:5173/sign-up</code>. The first account sets up the install, and sign-up closes behind it.</p></div></li>
          <li><div><h2>Make a project, a key and a queue</h2><p>The signing secret and the API key are each shown once, so copy them. Name the queue <code>emails</code>.</p></div></li>
          <li><div><h2>Send a job</h2><p>Put your own URL in the payload. Relay will not call private addresses unless you allow them.</p><Terminal lines={FIRST_JOB} /></div></li>
        </ol>
      </section>
      <section className="block" style={{ paddingTop: 0 }}>
        <h2 className="shout">Settings that matter</h2>
        <table className="tbl">
          <tbody>
            {([
              ['JWT_SECRET', 'Signs dashboard sessions. At least 32 bytes.'],
              ['RELAY_ENCRYPTION_KEY', 'Encrypts signing secrets and job headers. Back it up with the database: without it they cannot be read.'],
              ['MONGODB_URI', 'Point at your own MongoDB, for example Atlas.'],
              ['ALLOW_REGISTRATION', 'true lets the first person in and then closes. always keeps sign-up open. false closes it.'],
              ['TRUSTED_PROXY_CIDR', 'Tells nginx which proxy to trust for visitor addresses.'],
              ['METRICS_TOKEN', 'Protects the metrics endpoint.'],
            ] as const).map(([k, v]) => <tr key={k}><th scope="row"><code>{k}</code></th><td>{v}</td></tr>)}
          </tbody>
        </table>
      </section>
      <Next>
        <a className="pill pill-ink" href={doc('docs/deployment.md')}>Put it on a server</a>
        <GoLink className="pill pill-line" to="/docs" label="Docs">All docs</GoLink>
      </Next>
    </SiteLayout>
  );
}

export function DocsPage() {
  const docs = [
    ['API reference', 'Queues, jobs, schedules and errors on /v1.', 'docs/api.md'],
    ['Deployment', 'A server with HTTPS, Atlas, backups.', 'docs/deployment.md'],
    ['Architecture', 'The parts and how they talk.', 'docs/architecture.md'],
    ['Design decisions', 'Why leases, fences, slots and cron work this way.', 'docs/design-decisions.md'],
    ['Runbooks', 'Upgrades, slot drift, poison jobs, rotation, alerts.', 'docs/runbooks.md'],
    ['Contributing', 'Set up the code and send a change.', 'CONTRIBUTING.md'],
    ['Changelog', 'What changed, version by version.', 'CHANGELOG.md'],
  ];
  return (
    <SiteLayout title="Relay docs">
      <PageHero tone="paper" worker="var(--lime)" title="Read the manual." text="Everything is written down next to the code. These links open on GitHub." />
      <ul className="doc-list" style={{ paddingBlock: 60 }}>
        {docs.map(([name, text, path]) => (
          <li key={path}><a href={doc(path)}><strong>{name}</strong><span>{text}</span><Icon name="arrow" size={30} /></a></li>
        ))}
      </ul>
      <Next><a className="pill pill-ink" href={`${REPO}/issues`}>Something missing? Open an issue</a></Next>
    </SiteLayout>
  );
}

export function NotFoundPage() {
  return (
    <SiteLayout title="Page not found: Relay">
      <section className="page-hero tone-ink on-ink not-found">
        <h1>This one we did lose.</h1>
        <p>There is no page at this address. Your jobs are fine.</p>
        <div className="hero-cta"><GoLink className="pill pill-lime" to="/" label="Relay">Go to the home page</GoLink></div>
        <Worker className="peek" color="var(--violet)" edge="var(--white)" mood="dead" />
      </section>
    </SiteLayout>
  );
}
