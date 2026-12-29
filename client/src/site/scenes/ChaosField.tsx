import { useEffect, useRef, useState } from 'react';
import { fitCanvas, reducedMotion } from '../motion';

/** CI run 52228778530. The same table is in the README. */
export const RUN = { jobs: 2000, kills: 147, reaped: 14, retried: 197, twice: 13, lost: 0, seconds: 748 };

// Which dot is which is made up (the run logs totals, not a map): a fixed shuffle picks them.
const { retriedDots, twiceDots } = (() => {
  const order = Array.from({ length: RUN.jobs }, (_, i) => i);
  let seed = 52228778;
  for (let i = order.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((seed / 4294967296) * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return { retriedDots: new Set(order.slice(0, RUN.retried)), twiceDots: new Set(order.slice(RUN.retried - RUN.twice, RUN.retried)) };
})();
// Dots light up in a slightly ragged front rather than a ruler-straight one.
const lag = (i: number) => ((i * 7919) % 97) / 97;

export function ChaosField({ heading: Heading = 'h2' }: { heading?: 'h1' | 'h2' }) {
  const root = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [shown, setShown] = useState({ done: 0, kills: 0 });

  useEffect(() => {
    const still = reducedMotion();
    let raf = 0;
    let last = -1;

    const draw = () => {
      raf = 0;
      const box = root.current!.getBoundingClientRect();
      const span = box.height - window.innerHeight;
      const p = still || span <= 0 ? 1 : Math.min(1, Math.max(0, -box.top / (span * 0.88)));
      const fit = fitCanvas(canvas.current!);
      if (!fit) return;
      const { ctx, w, h } = fit;
      const cols = Math.ceil(Math.sqrt((RUN.jobs * w) / h));
      const rows = Math.ceil(RUN.jobs / cols);
      const step = Math.min(w / cols, h / rows);
      const ox = (w - step * cols) / 2 + step / 2;
      const oy = (h - step * rows) / 2 + step / 2;
      const front = p * (RUN.jobs + 260);
      const kills = Math.round(p * RUN.kills);
      ctx.clearRect(0, 0, w, h);
      let done = 0;
      for (let i = 0; i < RUN.jobs; i++) {
        const at = front - i - lag(i) * 260;
        const x = ox + (i % cols) * step;
        const y = oy + Math.floor(i / cols) * step;
        let r = step * 0.2;
        ctx.fillStyle = '#3A3A44';
        if (at > 0) {
          done += 1;
          const retried = retriedDots.has(i);
          const pop = Math.max(0, 1 - at / 60);
          r = step * (0.34 + pop * 0.3);
          ctx.fillStyle = retried ? (at < 90 && p < 1 ? '#D92D4A' : '#A97BF5') : '#C6FF33';
          if (twiceDots.has(i) && at > 90) {
            ctx.lineWidth = Math.max(1, step * 0.12);
            ctx.strokeStyle = '#FFFFFF';
            ctx.beginPath();
            ctx.arc(x, y, step * 0.5, 0, 6.2832);
            ctx.stroke();
          }
        }
        ctx.beginPath();
        ctx.arc(x, y, r, 0, 6.2832);
        ctx.fill();
      }
      const key = done * 1000 + kills;
      if (key !== last) {
        last = key;
        setShown({ done, kills });
      }
    };
    const queue = () => { raf ||= requestAnimationFrame(draw); };
    queue();
    window.addEventListener('scroll', queue, { passive: true });
    window.addEventListener('resize', queue);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('scroll', queue);
      window.removeEventListener('resize', queue);
    };
  }, []);

  return (
    <section className="chaos" ref={root} aria-labelledby="chaos-title">
      <div className="chaos-stage on-ink">
        <div className="chaos-head">
          <Heading id="chaos-title" className="shout">We tried to lose a job.</Heading>
          <p>
            2,000 jobs, and a worker killed with <code>kill -9</code> every five seconds until the queue was empty. Each dot is one job
            from that test run in CI.
          </p>
        </div>
        <canvas ref={canvas} role="img" aria-label="2,000 dots, one for each job. All of them end up delivered." />
        <div className="chaos-foot">
          <p className="chaos-count" aria-hidden="true"><b>{shown.done.toLocaleString('en')}</b> delivered</p>
          <p className="chaos-count" aria-hidden="true"><b>{shown.kills}</b> workers killed</p>
          <p className="chaos-count is-zero"><b>{RUN.lost}</b> lost</p>
          <ul className="chaos-key">
            <li><i className="k-lime" />First try</li>
            <li><i className="k-violet" />{RUN.retried} needed another attempt</li>
            <li><i className="k-ring" />{RUN.twice} arrived twice, which at-least-once delivery allows</li>
          </ul>
        </div>
      </div>
    </section>
  );
}
