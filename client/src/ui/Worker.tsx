import { CSSProperties, Ref } from 'react';

export type WorkerMood = 'idle' | 'running' | 'dead' | 'shy';

interface Props {
  color?: string;
  edge?: string;
  size?: number;
  mood?: WorkerMood;
  /** Where the pupils point, each axis -1 to 1. */
  look?: { x: number; y: number };
  baton?: boolean;
  className?: string;
  style?: CSSProperties;
  ref?: Ref<SVGSVGElement>;
}

/** A Relay worker. Purely decorative: whatever wraps it carries the accessible name. */
export function Worker({ color = 'var(--lime)', edge = 'var(--ink)', size = 96, mood = 'idle', look = { x: 0.4, y: 0 }, baton = false, className = '', style, ref }: Props) {
  const dead = mood === 'dead';
  const pupil = { transform: `translate(${look.x * 5}px, ${look.y * 6}px)` };
  return (
    <svg ref={ref} viewBox="0 0 100 100" width={size} height={size} aria-hidden="true" focusable="false"
      className={`worker is-${mood} ${className}`} style={style}>
      <g className="body-group">
        <g stroke={edge} strokeWidth="7" strokeLinecap="round">
          <line className="leg leg-a" x1="38" y1="74" x2="38" y2="95" />
          <line className="leg leg-b" x1="62" y1="74" x2="62" y2="95" />
        </g>
        <rect x="14" y="14" width="72" height="62" rx="22" fill={color} stroke={edge} strokeWidth="5" />
        {dead ? (
          <g stroke={edge} strokeWidth="6" strokeLinecap="round">
            <path d="M32 34l14 14M46 34L32 48M56 34l14 14M70 34L56 48" />
          </g>
        ) : (
          <>
            <ellipse cx="39" cy="42" rx="13" ry="15" fill="#fff" stroke={edge} strokeWidth="4" />
            <ellipse cx="64" cy="42" rx="13" ry="15" fill="#fff" stroke={edge} strokeWidth="4" />
            <g className="pupil" style={pupil}>
              <circle cx="39" cy="42" r="6" fill="var(--ink)" />
              <circle cx="64" cy="42" r="6" fill="var(--ink)" />
            </g>
            <g className="lids">
              <g fill={color} stroke={color} strokeWidth="5">
                <ellipse cx="39" cy="42" rx="13" ry="15" />
                <ellipse cx="64" cy="42" rx="13" ry="15" />
              </g>
              <path d="M27 42q12 12 23 0M53 42q12 12 23 0" fill="none" stroke={color === 'var(--ink)' ? 'var(--white)' : edge} strokeWidth="5" strokeLinecap="round" />
            </g>
          </>
        )}
        {baton && !dead && <Baton x={70} y={58} />}
      </g>
    </svg>
  );
}

function Baton({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y}) rotate(-18)`}>
      <rect width="36" height="13" rx="6.5" fill="var(--white)" stroke="var(--ink)" strokeWidth="4" />
      <rect x="12" y="1.5" width="7" height="10" fill="var(--violet)" />
    </g>
  );
}
