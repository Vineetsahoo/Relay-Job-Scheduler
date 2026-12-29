export interface Bucket { bucket: string; completed: number; failed: number }
export interface Bar { from: number; completed: number; failed: number }

const HOUR = 3_600_000;

/**
 * The API returns only the hours in which something finished. This lays them on an even time axis
 * of `count` bars, `hoursPerBar` each, ending with the hour that contains `now`.
 */
export function toBars(data: Bucket[], hours: number, hoursPerBar: number, now = Date.now()): Bar[] {
  const count = Math.ceil(hours / hoursPerBar);
  const end = (Math.floor(now / HOUR) + 1) * HOUR;
  const start = end - count * hoursPerBar * HOUR;
  const bars = Array.from({ length: count }, (_, i) => ({ from: start + i * hoursPerBar * HOUR, completed: 0, failed: 0 }));
  for (const d of data) {
    const bar = bars[Math.floor((new Date(d.bucket).getTime() - start) / (hoursPerBar * HOUR))];
    if (!bar) continue;
    bar.completed += d.completed;
    bar.failed += d.failed;
  }
  return bars;
}
