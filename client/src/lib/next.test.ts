import { expect, it } from 'vitest';
import { safeNext, signInPath } from './next';

it('keeps dashboard paths', () => {
  for (const p of ['/app', '/app/queues', '/app/jobs/1?tab=logs']) expect(safeNext(p)).toBe(p);
});

it('refuses everything else', () => {
  for (const p of [null, '', 'https://evil.example', '//evil.example', '/apple', '/app//evil.example', '/app/\\evil.example', 'javascript:alert(1)']) {
    expect(safeNext(p)).toBe('/app');
  }
});

it('adds next only when it says something', () => {
  expect(signInPath('/app')).toBe('/sign-in');
  expect(signInPath('/app/queues')).toBe('/sign-in?next=%2Fapp%2Fqueues');
});
