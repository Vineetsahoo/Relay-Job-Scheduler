import { useLayoutEffect, useRef } from 'react';
import { GoLink } from '../Handoff';
import { gsap, reducedMotion, ScrollTrigger, SplitText } from '../motion';
import { ChaosField } from '../scenes/ChaosField';
import { Finish } from '../scenes/Finish';
import { FiveLegs } from '../scenes/FiveLegs';
import { Inside } from '../scenes/Inside';
import { SixAnswers } from '../scenes/SixAnswers';
import { TrafficSpike } from '../scenes/TrafficSpike';
import { VelocityTape } from '../scenes/VelocityTape';
import { RelayTrack } from '../sim/RelayTrack';
import { SiteLayout } from '../SiteLayout';

export function HomePage() {
  const title = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    let gone = false;
    let split: SplitText | undefined;
    let tween: gsap.core.Tween | undefined;
    // Letter positions depend on the font, so wait for it; the words are readable before that.
    document.fonts.ready.then(() => {
      if (gone) return;
      ScrollTrigger.refresh();
      if (reducedMotion() || !title.current) return;
      split = SplitText.create(title.current.querySelectorAll('span'), { type: 'chars', mask: 'chars', aria: 'none' });
      tween = gsap.from(split.chars, { yPercent: 105, duration: 0.7, ease: 'power4.out', stagger: 0.022, onComplete: () => split?.revert() });
    });
    return () => {
      gone = true;
      tween?.kill();
      split?.revert();
    };
  }, []);

  return (
    <SiteLayout title="Relay: jobs that never get lost">
      <section className="hero on-violet">
        <h1 ref={title} aria-label="Jobs that never get lost." className="hero-title">
          <span aria-hidden="true">Jobs that never</span>
          <span aria-hidden="true">get lost.</span>
        </h1>
        <div className="hero-side">
          <p>Relay is a self-hosted scheduler for HTTP jobs and cron. These workers are carrying jobs to your endpoint. <strong>Click one to kill it</strong> and watch what happens to its job.</p>
          <div className="hero-cta">
            <GoLink className="pill pill-lime" to="/quickstart" label="Quickstart">Run it in four commands</GoLink>
            <GoLink className="pill pill-line" to="/demo" label="Sample data">See the dashboard</GoLink>
          </div>
        </div>
        <RelayTrack />
      </section>
      <VelocityTape />
      <header className="legs-intro">
        <h2 className="shout">Kill the worker. Keep the job.</h2>
        <p>Follow one baton through its worst day.</p>
      </header>
      <FiveLegs />
      <SixAnswers />
      <TrafficSpike />
      <ChaosField />
      <Inside />
      <Finish />
    </SiteLayout>
  );
}
