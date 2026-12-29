import { useLayoutEffect, useRef } from 'react';
import { Worker } from '../../ui/Worker';
import { gsap, reducedMotion, ScrollTrigger, scrollSpeed, SplitText } from '../motion';

/**
 * One job, five legs. The page pins and the world slides sideways; a single baton crosses it all.
 * Positions are in "world" units: x in viewport widths (0 to 5), y in viewport heights.
 */
const LEGS = [
  { word: 'Enqueue', tone: 'paper', text: 'You POST a job. Relay stores it in MongoDB before it answers, so a crash one millisecond later cannot forget it.', code: 'Idempotency-Key: order-4471' },
  { word: 'Claim', tone: 'lime', text: 'A worker takes a slot, a lease and a fencing number in one atomic write. No second worker can hold the same job.', code: 'lease + fence 1' },
  { word: 'Deliver', tone: 'violet', text: 'The request goes out signed with HMAC-SHA256, after the address has passed the SSRF guard.', code: 'Relay-Signature: v1=…' },
  { word: 'Kill -9', tone: 'ink', text: 'The worker dies with the job in its hand. Nobody cleans up. The lease simply stops being renewed.', code: 'lease expires' },
  { word: 'Recover', tone: 'lime', text: 'The reaper puts the job back and the next claim gets fence 2. If the dead worker wakes up, its old fence is refused.', code: 'fence 2, delivered' },
];

type Key = [at: number, value: number];
// Scroll progress -> baton x. It lies still on the ground between 0.70 and 0.80 while the lease runs out.
const BATON_X: Key[] = [[0, 0.3], [0.2, 1.22], [0.42, 2.34], [0.62, 3.2], [0.7, 3.46], [0.8, 3.46], [0.87, 3.8], [1, 4.74]];
// Baton x -> baton y.
const BATON_Y: Key[] = [[0, 0.7], [0.3, 0.72], [0.62, 0.86], [0.95, 0.86], [1.25, 0.735], [3.2, 0.735], [3.34, 0.66], [3.46, 0.865], [3.6, 0.84], [3.8, 0.735], [5, 0.735]];
const A = { from: 1.25, to: 3.2 };
const B = { from: 3.8, to: 4.74 };

function sample(keys: Key[], at: number, smooth = false): number {
  if (at <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    const [x1, y1] = keys[i];
    if (at > x1) continue;
    const [x0, y0] = keys[i - 1];
    const t = (at - x0) / (x1 - x0);
    return y0 + (y1 - y0) * (smooth ? t * t * (3 - 2 * t) : t);
  }
  return keys[keys.length - 1][1];
}

export function FiveLegs() {
  const root = useRef<HTMLElement>(null);
  const world = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (reducedMotion()) return;
    const el = root.current!;
    const w = world.current!;
    const $ = <T extends Element>(s: string) => el.querySelector<T>(s)!;
    const baton = $<HTMLElement>('.legs-baton');
    const lease = $<HTMLElement>('.legs-lease');
    const a = $<HTMLElement>('.legs-a');
    const b = $<HTMLElement>('.legs-b');
    const reaper = $<HTMLElement>('.legs-reaper');
    const lines = Array.from(el.querySelectorAll<SVGPathElement>('.legs-line path'));
    const clip = $<SVGRectElement>('#legs-clip rect');
    const mood = (node: HTMLElement, name: string) => {
      const svg = node.firstElementChild!;
      const next = `worker is-${name} `;
      if (svg.getAttribute('class') !== next) svg.setAttribute('class', next);
    };

    el.classList.add('is-live');
    let vw = 0;
    let vh = 0;
    let progress = 0;

    const draw = () => {
      const x = sample(BATON_X, progress);
      const y = sample(BATON_Y, x, true);
      const slope = (sample(BATON_Y, x + 0.03, true) - sample(BATON_Y, x - 0.03, true)) * vh;
      const spin = x > 3.2 && x < 3.46 ? ((x - 3.2) / 0.26) * 540 : 0;
      const put = (node: HTMLElement, px: number, py: number, extra = '') => {
        node.style.transform = `translate3d(${px}px, ${py}px, 0) translate(-50%, -50%) ${extra}`;
      };
      w.style.transform = `translate3d(${-progress * 4 * vw}px,0,0)`;
      put(baton, x * vw, y * vh, `rotate(${Math.atan2(slope, 0.06 * vw) * 57.3 + spin}deg)`);
      clip.setAttribute('width', String(x * vw));

      const moving = Math.abs(scrollSpeed.current) > 30;
      const carry = (leg: typeof A) => Math.min(Math.max(x, leg.from), leg.to) * vw;
      const half = a.offsetWidth * 0.42;
      put(a, carry(A) - half, 0.735 * vh);
      put(b, carry(B) - half, 0.735 * vh);
      // Ink outlines vanish on the ink panel (world x 3 to 4), so they turn grey there.
      a.style.setProperty('--edge', carry(A) > 3 * vw + half ? '#8f8b99' : 'var(--ink)');
      b.style.setProperty('--edge', carry(B) < 4 * vw + half ? '#b89bff' : 'var(--ink)');
      mood(a, x >= A.to ? 'dead' : x > A.from && moving ? 'running' : 'idle');
      mood(b, x > B.from && x < B.to && moving ? 'running' : 'idle');

      const left = gsap.utils.clamp(0, 1, 1 - (progress - 0.69) / 0.1);
      const waiting = progress > 0.68 && progress < 0.81;
      lease.style.opacity = waiting ? '1' : '0';
      lease.textContent = left > 0 ? `lease ${Math.ceil(left * 30)} s` : 'lease over';
      put(lease, x * vw, 0.79 * vh);
      const drop = gsap.utils.clamp(0, 1, (progress - 0.76) / 0.05) - gsap.utils.clamp(0, 1, (progress - 0.86) / 0.06);
      put(reaper, x * vw, (-0.2 + 0.9 * drop) * vh);
    };

    const measure = () => {
      vw = el.clientWidth;
      vh = w.clientHeight;
      let d = '';
      for (let i = 0; i <= 500; i++) d += `${i ? 'L' : 'M'}${((i / 100) * vw).toFixed(1)} ${(sample(BATON_Y, i / 100, true) * vh).toFixed(1)}`;
      lines.forEach((l) => l.setAttribute('d', d));
      draw();
    };

    const splits: SplitText[] = [];
    const ctx = gsap.context(() => {
      const tl = gsap.timeline({
        scrollTrigger: {
          trigger: el,
          start: 'top top',
          end: () => `+=${window.innerWidth * 4.2}`,
          pin: true,
          scrub: 0.4,
          invalidateOnRefresh: true,
          onRefresh: measure,
        },
        onUpdate: () => {
          progress = tl.progress();
          draw();
        },
      });
      tl.to({}, { duration: 1 }, 0);
      gsap.utils.toArray<HTMLElement>('.leg-word').forEach((word, i) => {
        const split = SplitText.create(word, { type: 'chars', aria: 'auto' });
        splits.push(split);
        if (i > 0) tl.from(split.chars, { yPercent: 60, rotate: 14, opacity: 0, stagger: 0.006, duration: 0.05, ease: 'back.out(1.6)' }, i * 0.25 - 0.17);
        if (i === 3) {
          // The word drops with the worker.
          tl.to(split.chars, {
            y: (n) => parseFloat(getComputedStyle(word).fontSize) * (0.08 + ((n * 37) % 10) / 36),
            rotate: (n) => ((n * 53) % 60) - 30,
            stagger: 0.004,
            duration: 0.05,
            ease: 'bounce.out',
          }, 0.63);
        }
      });
    }, el);
    // Legs keep moving only while the page does.
    const stop = () => { if (scrollSpeed.current === 0) draw(); };
    ScrollTrigger.addEventListener('scrollEnd', stop);
    const settle = gsap.delayedCall(0, draw);
    const idle = window.setInterval(() => { if (Math.abs(scrollSpeed.current) < 30) draw(); }, 250);

    return () => {
      window.clearInterval(idle);
      settle.kill();
      ScrollTrigger.removeEventListener('scrollEnd', stop);
      splits.forEach((s) => s.revert());
      ctx.revert();
      el.classList.remove('is-live');
      w.style.transform = '';
    };
  }, []);

  return (
    <section className="legs" ref={root} aria-label="One job, from enqueue to recovery">
      <div className="legs-world" ref={world}>
        {LEGS.map((l) => (
          <article className={`leg-panel tone-${l.tone}`} key={l.word}>
            <h3 className="leg-word">{l.word}</h3>
            <p>{l.text}</p>
            <code>{l.code}</code>
          </article>
        ))}
        <svg className="legs-line" aria-hidden="true">
          <clipPath id="legs-clip"><rect x="0" y="0" width="0" height="100%" /></clipPath>
          <path className="is-ahead" />
          <path className="is-done" clipPath="url(#legs-clip)" />
        </svg>
        <div className="legs-actors" aria-hidden="true">
          <div className="legs-a"><Worker size={170} color="var(--white)" edge="var(--edge)" /></div>
          <div className="legs-b"><Worker size={170} color="var(--violet)" edge="var(--edge)" /></div>
          <div className="legs-end">200 OK</div>
          <div className="legs-baton"><i /></div>
          <div className="legs-lease">lease 30 s</div>
          <div className="legs-reaper"><Worker size={120} color="var(--violet)" edge="var(--white)" look={{ x: 0, y: 1 }} /></div>
        </div>
      </div>
    </section>
  );
}
