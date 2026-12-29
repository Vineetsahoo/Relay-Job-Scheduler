import { JobStatus } from '../api/types';

export function JobStatusBadge({ status }: { status: JobStatus | string }) {
  const text = status.replace('_', ' ');
  return <span className={`badge badge-${status}`}>{text.charAt(0).toUpperCase() + text.slice(1)}</span>;
}

/** "3m ago" for the past, "in 3m" for the future. */
export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return '–';
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  const n = Math.abs(seconds);
  if (n < 5) return 'just now';
  const text = n < 60 ? `${n}s` : n < 3600 ? `${Math.round(n / 60)}m` : n < 86400 ? `${Math.round(n / 3600)}h` : `${Math.round(n / 86400)}d`;
  return seconds < 0 ? `in ${text}` : `${text} ago`;
}

export function duration(ms: number | null | undefined): string {
  if (ms == null) return '–';
  return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`;
}
