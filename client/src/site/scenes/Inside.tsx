import { useLayoutEffect, useRef } from 'react';
import { GoLink } from '../Handoff';
import { gsap, reducedMotion } from '../motion';

/** The dashboard tips up from the floor as it is reached. */
export function Inside() {
  const root = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (reducedMotion()) return;
    const ctx = gsap.context(() => {
      gsap.fromTo('.inside-shot', { rotateX: 48, scale: 0.86, y: 60 }, {
        rotateX: 0, scale: 1, y: 0, ease: 'none',
        scrollTrigger: { trigger: '.inside-shot', start: 'top 95%', end: 'top 22%', scrub: 0.3 },
      });
    }, root);
    return () => ctx.revert();
  }, []);
  return (
    <section className="inside" ref={root} aria-labelledby="inside-title">
      <h2 id="inside-title" className="shout">Walk around inside.</h2>
      <p>The sample dashboard is the real one, filled with made-up jobs. Pause a queue, retry a dead letter, break things. It runs in your browser and needs no account.</p>
      <GoLink className="pill pill-ink" to="/demo" label="Sample data">Open the sample dashboard</GoLink>
      <GoLink to="/demo" label="Sample data" className="inside-frame" tabIndex={-1} aria-hidden="true">
        <img className="inside-shot" src="/shots/dashboard.webp" width="1440" height="900" loading="lazy" alt="" />
      </GoLink>
    </section>
  );
}
