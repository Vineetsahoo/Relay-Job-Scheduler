import { expect, it } from 'vitest';
import { toBars } from './buckets';

const now = Date.UTC(2026, 11, 29, 10, 30);
const at = (h: number) => new Date(Date.UTC(2026, 11, 29, h)).toISOString();

it('fills quiet hours with zeros and ends at the current hour', () => {
  const bars = toBars([{ bucket: at(10), completed: 3, failed: 1 }, { bucket: at(7), completed: 2, failed: 0 }], 24, 1, now);
  expect(bars).toHaveLength(24);
  expect(bars[23]).toMatchObject({ completed: 3, failed: 1 });
  expect(bars[20].completed).toBe(2);
  expect(bars[22].completed).toBe(0);
});

it('groups hours, and ignores data outside the window', () => {
  const bars = toBars([{ bucket: at(10), completed: 1, failed: 0 }, { bucket: at(6), completed: 1, failed: 0 }, { bucket: '2025-01-01T00:00:00Z', completed: 99, failed: 0 }], 168, 6, now);
  expect(bars).toHaveLength(28);
  expect(bars[27].completed).toBe(2);
  expect(bars.reduce((n, b) => n + b.completed, 0)).toBe(2);
});
