import { useState } from 'react';
import { Bucket, toBars } from '../lib/buckets';

/** Finished jobs over time: completed in lime, failed on top in red. Sits on an ink card. */
export function ThroughputChart({ data, hours, tall }: { data: Bucket[]; hours: 24 | 168; tall?: boolean }) {
  const per = hours === 24 ? 1 : 6;
  const bars = toBars(data, hours, per);
  const max = Math.max(1, ...bars.map((b) => b.completed + b.failed));
  const [hover, setHover] = useState<number | null>(null);
  const label = (t: number) =>
    new Date(t).toLocaleString(undefined, hours === 24 ? { hour: '2-digit', minute: '2-digit' } : { weekday: 'short', day: 'numeric', hour: '2-digit' });
  const done = bars.reduce((n, b) => n + b.completed, 0);
  const failed = bars.reduce((n, b) => n + b.failed, 0);
  const shown = hover === null ? null : bars[hover];

  return (
    <figure className={`chart${tall ? ' is-tall' : ''}`}>
      <p className="chart-read">
        {shown
          ? <>{label(shown.from)}: <b>{shown.completed}</b> completed, <b>{shown.failed}</b> failed</>
          : <><i className="key-ok" />{done.toLocaleString()} completed <i className="key-bad" />{failed.toLocaleString()} failed</>}
      </p>
      <div className="chart-plot" role="img" aria-label={`${done} jobs completed and ${failed} failed in the last ${hours === 24 ? '24 hours' : '7 days'}.`} onPointerLeave={() => setHover(null)}>
        <span className="chart-max">{max}</span>
        {bars.map((b, i) => (
          <span key={b.from} className={`bar${hover === i ? ' is-on' : ''}`} onPointerEnter={() => setHover(i)} onPointerDown={() => setHover(i)}>
            {b.failed > 0 && <i className="is-bad" style={{ height: `${(b.failed / max) * 100}%` }} />}
            {b.completed > 0 && <i className="is-ok" style={{ height: `${(b.completed / max) * 100}%` }} />}
          </span>
        ))}
      </div>
      <figcaption><span>{hours === 24 ? '24 hours ago' : '7 days ago'}</span><span>{hours === 24 ? '12 hours ago' : ''}</span><span>now</span></figcaption>
    </figure>
  );
}
