import { useState } from 'react';

const BREAKS = [
  { name: 'Worker crash', text: 'Its lease stops being renewed. The reaper re-queues the job and the next claim raises the fence.', how: 'lease, reaper, fence' },
  { name: 'Zombie writer', text: 'A paused worker wakes up and reports success after the job moved on. Its write carries the old fence and changes nothing.', how: 'compare-and-set on fence' },
  { name: 'Endpoint down', text: 'The job retries with backoff and jitter up to its limit. After that it waits in dead letters with its last error, ready to replay.', how: 'retry policy, dead letters' },
  { name: 'Inward webhook', text: 'Every address is resolved, checked against private ranges and pinned, again after each redirect.', how: '169.254.169.254 blocked' },
  { name: 'Double cron', text: 'The run is inserted with a fixed idempotency key and the schedule moves on afterwards, so two workers cannot fire it twice.', how: 'insert, then advance' },
  { name: 'Traffic burst', text: 'Each queue has its own rate and concurrency limit. A burst waits in the queue, not on your service.', how: 'max per window' },
];

export function SixAnswers() {
  const [open, setOpen] = useState(0);
  return (
    <section className="answers on-ink" aria-labelledby="answers-title">
      <h2 id="answers-title" className="shout">Six ways it breaks. Six answers.</h2>
      <div className="answers-row">
        {BREAKS.map((b, i) => (
          <div className={`answer${open === i ? ' is-open' : ''}`} key={b.name} onPointerEnter={(e) => { if (e.pointerType === 'mouse') setOpen(i); }}>
            <button aria-expanded={open === i} aria-controls={`answer-${i}`} onClick={() => setOpen(i)}>{b.name}</button>
            <div id={`answer-${i}`} className="answer-body" aria-hidden={open !== i}>
              <p>{b.text}</p>
              <code>{b.how}</code>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
