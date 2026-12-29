import { AnchorHTMLAttributes, createContext, MouseEvent, ReactNode, useCallback, useContext, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Worker } from '../ui/Worker';
import { gsap, jumpToTop, reducedMotion } from './motion';

/**
 * The page transition: five lanes close over the old page, a worker runs across with the baton,
 * and the lanes open on the new one. Links stay real links, so new-tab clicks, the back button and
 * reduced motion all behave as they would without it.
 */

type Go = (to: string, label?: string) => void;
const HandoffContext = createContext<Go>(() => undefined);
// eslint-disable-next-line react/only-export-components
export const useGo = () => useContext(HandoffContext);

const LANES = 5;

export function HandoffProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const root = useRef<HTMLDivElement>(null);
  const word = useRef<HTMLDivElement>(null);
  const busy = useRef(false);

  const go = useCallback<Go>(
    (to, label = 'Relay') => {
      const arrive = () => {
        navigate(to);
        jumpToTop();
        requestAnimationFrame(() => document.getElementById('main')?.focus({ preventScroll: true }));
      };
      if (busy.current) return;
      if (reducedMotion() || !root.current) return arrive();
      busy.current = true;
      word.current!.textContent = label;
      const q = gsap.utils.selector(root.current);
      gsap
        .timeline({ onComplete: () => { busy.current = false; } })
        .set(root.current, { visibility: 'visible' })
        .fromTo(q('.lane'), { scaleX: 0, transformOrigin: '0 50%' }, { scaleX: 1, duration: 0.42, ease: 'power4.inOut', stagger: 0.035 })
        .fromTo(q('.handoff-word'), { yPercent: 110 }, { yPercent: 0, duration: 0.32, ease: 'power4.out' }, 0.24)
        .fromTo(q('.handoff-runner'), { x: '-20vw' }, { x: '115vw', duration: 0.95, ease: 'none' }, 0.12)
        .add(arrive, 0.62)
        .to(q('.handoff-word'), { yPercent: -110, duration: 0.24, ease: 'power3.in' }, 0.78)
        .set(q('.lane'), { transformOrigin: '100% 50%' }, 0.86)
        .to(q('.lane'), { scaleX: 0, duration: 0.42, ease: 'power4.inOut', stagger: 0.035 }, 0.88)
        .set(root.current, { visibility: 'hidden' });
    },
    [navigate]
  );

  return (
    <HandoffContext.Provider value={go}>
      {children}
      <div ref={root} className="handoff" aria-hidden="true">
        {Array.from({ length: LANES }, (_, i) => <span key={i} className="lane" />)}
        <div className="handoff-clip"><div ref={word} className="handoff-word" /></div>
        <div className="handoff-runner"><Worker mood="running" baton size={130} /></div>
      </div>
    </HandoffContext.Provider>
  );
}

interface GoLinkProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  to: string;
  /** The word shown on the lanes. */
  label?: string;
}

export function GoLink({ to, label, onClick, ...rest }: GoLinkProps) {
  const go = useGo();
  function handle(e: MouseEvent<HTMLAnchorElement>) {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    go(to, label);
  }
  return <Link to={to} onClick={handle} {...rest} />;
}
