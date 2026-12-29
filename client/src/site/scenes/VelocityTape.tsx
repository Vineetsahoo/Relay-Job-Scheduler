import { useEffect, useRef } from 'react';
import { reducedMotion, scrollSpeed, whileVisible } from '../motion';

/**
 * Two finish-line tapes that run faster, and in your direction, as you scroll. The idea is React
 * Bits' ScrollVelocity; this version reads the site's one speed meter instead of adding a second
 * animation library.
 */
const TAPES = [
  ['Leases', 'Fencing', 'Signed webhooks', 'Cron', 'Retries', 'Dead letters'],
  ['Idempotency keys', 'Rate limits', 'SSRF guard', 'Priorities', 'Prometheus metrics', 'Time zones'],
];

export function VelocityTape() {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (reducedMotion()) return;
    const strips = Array.from(root.current!.querySelectorAll<HTMLElement>('.tape-strip'));
    const x = strips.map(() => 0);
    let lean = 0;
    return whileVisible(root.current!, (dt) => {
      const v = scrollSpeed.current;
      lean += (Math.max(-14, Math.min(14, v / 160)) - lean) * Math.min(1, dt * 8);
      strips.forEach((s, i) => {
        const half = s.scrollWidth / 2;
        const dir = (i ? -1 : 1) * (v < 0 ? -1 : 1);
        x[i] = (x[i] - dir * (70 + Math.abs(v) * 0.45) * dt) % half;
        if (x[i] > 0) x[i] -= half;
        s.style.transform = `translate3d(${x[i]}px,0,0) skewX(${i ? -lean : lean}deg)`;
      });
    });
  }, []);
  return (
    <div className="tapes" ref={root}>
      {TAPES.map((words, i) => (
        <div className={`tape tape-${i}`} key={i}>
          <div className="tape-strip">
            {[0, 1, 2, 3].map((copy) => (
              <span key={copy} aria-hidden={copy > 0 || undefined}>{words.map((w) => <b key={w}>{w}</b>)}</span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
