/** Two interlocked links: one hand-off. */
export function Logo({ size = 30, wordmark = true }: { size?: number; wordmark?: boolean }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: size * 0.3, fontWeight: 750, fontSize: size * 0.72, letterSpacing: '-0.03em' }}>
      <svg viewBox="0 0 32 32" width={size} height={size} aria-hidden="true">
        <rect x="3" y="3" width="17" height="17" rx="7" fill="none" stroke="var(--logo-a, #7D39EB)" strokeWidth="5" />
        <rect x="12" y="12" width="17" height="17" rx="7" fill="none" stroke="var(--logo-b, #C6FF33)" strokeWidth="5" />
      </svg>
      {wordmark ? 'Relay' : <span className="sr-only">Relay</span>}
    </span>
  );
}
