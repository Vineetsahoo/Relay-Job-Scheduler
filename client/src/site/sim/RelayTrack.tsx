import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../ui/icons';
import { Worker } from '../../ui/Worker';
import ClickSpark from '../../vendor/react-bits/ClickSpark';
import { reducedMotion, whileVisible } from '../motion';
import { createRace, kill, LEASE_SECONDS, lost, Race, tick } from './engine';

const LOOKS = [
  { color: 'var(--lime)', edge: 'var(--ink)' },
  { color: 'var(--white)', edge: 'var(--ink)' },
  { color: 'var(--ink)', edge: 'var(--ink)' },
];
const RING = 2 * Math.PI * 15;

/** The live race in the hero. The rules are in engine.ts; this draws them. */
export function RelayTrack() {
  const race = useRef<Race>(null);
  race.current ??= createRace(['Worker A', 'Worker B', 'Worker C']);
  const r = race.current;

  const root = useRef<HTMLDivElement>(null);
  const course = useRef<HTMLDivElement>(null);
  const runnerEls = useRef<(HTMLButtonElement | null)[]>([]);
  const ringEls = useRef(new Map<number, SVGCircleElement>());
  const [, redraw] = useState(0);
  const [paused, setPaused] = useState(reducedMotion);
  const [said, setSaid] = useState('');
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    const el = root.current!;
    const lane = course.current!;
    let width = 0;
    const ro = new ResizeObserver(() => { width = lane.clientWidth; place(); });
    let seen = r.version;

    function place() {
      r.runners.forEach((w, i) => {
        const node = runnerEls.current[i];
        if (node) node.style.transform = `translate3d(${w.x * (width - node.offsetWidth)}px, 0, 0)`;
      });
      for (const d of r.dropped) {
        ringEls.current.get(d.job.id)?.setAttribute('stroke-dashoffset', String(RING * (1 - d.lease / LEASE_SECONDS)));
      }
    }

    ro.observe(lane);
    const stop = whileVisible(el, (dt) => {
      if (pausedRef.current) return;
      tick(r, dt);
      place();
      if (r.version === seen) return;
      seen = r.version;
      if (r.event.includes('reaper')) setSaid(r.event);
      redraw(seen);
    });
    return () => {
      stop();
      ro.disconnect();
    };
  }, [r]);

  function shoot(lane: number) {
    if (!kill(r, lane)) return;
    setSaid(r.event);
    if (pausedRef.current) setPaused(false);
    redraw(r.version);
  }

  return (
    <div className="race on-violet" ref={root}>
      <div className="race-board">
        <Score label="Delivered" value={r.delivered} />
        <Score label="Workers killed" value={r.killed} />
        <Score label="Put back by the reaper" value={r.recovered} />
        <Score label="Lost" value={lost(r)} strong />
        <p className="race-event">{r.event}</p>
        <button className="race-pause" onClick={() => setPaused((p) => !p)}>
          <Icon name={paused ? 'play' : 'pause'} size={16} />
          {paused ? 'Start the race' : 'Pause'}
        </button>
      </div>
      <p className="sr-only" role="status">{said}</p>

      <ClickSpark sparkColor={['#C6FF33', '#FFFFFF', '#D92D4A']} sparkCount={12} sparkRadius={70} sparkSize={20} sparkWidth={5} className="race-field" style={{ height: 'auto' }}>
        <div className="race-queue" aria-hidden="true">
          <span className="race-cap">Queue</span>
          {r.queue.slice(0, 6).map((j) => (
            <span key={j.id} className={`chip${j.fence > 0 ? ' is-back' : ''}`}>{j.id}</span>
          ))}
        </div>
        <div className="race-course" ref={course}>
          {r.runners.map((w, i) => (
            <div className="race-lane" key={w.name}>
              {r.dropped.filter((d) => d.lane === i).map((d) => (
                <span className={`dropped${d.x > 0.6 ? ' is-late' : ''}`} key={d.job.id} style={{ left: `${d.x * 90}%` }}>
                  <svg viewBox="0 0 36 36" width="44" height="44" aria-hidden="true">
                    <circle cx="18" cy="18" r="15" fill="none" stroke="rgba(255,255,255,.3)" strokeWidth="5" />
                    <circle ref={(n) => { if (n) ringEls.current.set(d.job.id, n); else ringEls.current.delete(d.job.id); }}
                      cx="18" cy="18" r="15" fill="none" stroke="var(--lime)" strokeWidth="5" strokeDasharray={RING} transform="rotate(-90 18 18)" />
                  </svg>
                  <span className="chip">{d.job.id}</span>
                  <small>lease running out</small>
                </span>
              ))}
              <button
                ref={(n) => { runnerEls.current[i] = n; }}
                className={`runner is-${w.phase}`}
                onClick={() => shoot(i)}
                disabled={w.phase === 'dead'}
                aria-label={w.phase === 'dead' ? `${w.name} is dead` : `Kill ${w.name}`}
              >
                {w.job && <span className="chip" aria-hidden="true">{w.job.id}{w.job.fence > 1 && <b>fence {w.job.fence}</b>}</span>}
                <Worker {...LOOKS[i % LOOKS.length]} size={92} baton={!!w.job}
                  mood={w.phase === 'dead' ? 'dead' : w.phase === 'idle' || paused ? 'idle' : 'running'}
                  look={{ x: w.phase === 'returning' ? 0.2 : 0.9, y: 0 }} />
              </button>
            </div>
          ))}
        </div>
        <div className="race-end" aria-hidden="true">
          <span className="race-cap">Your endpoint</span>
          <span className="ok" key={r.delivered}>{r.delivered > 0 ? '200' : '…'}</span>
        </div>
      </ClickSpark>
      <p className="race-note">A model of the real rule with a {LEASE_SECONDS} second lease. In Relay the lease is the job timeout plus 30 seconds.</p>
    </div>
  );
}

function Score({ label, value, strong }: { label: string; value: number; strong?: boolean }) {
  return (
    <div className={`score${strong ? ' is-strong' : ''}`}>
      <span className="score-n">{value}</span>
      <span>{label}</span>
    </div>
  );
}
