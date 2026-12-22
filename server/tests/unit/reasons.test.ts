import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { deadLetterReason } from '../../src/core/metrics';
import { DEAD_LETTER_REASONS } from '../../src/core/reasons';

const src = join(__dirname, '../../src');
const files = ['delivery', 'jobs', 'core'].flatMap((d) =>
  readdirSync(join(src, d)).filter((f) => f.endsWith('.ts')).map((f) => join(src, d, f))
);
// `reason: 'x'` literals that name a dead-letter reason. fenced_out is a log reason, not a DLQ one.
const used = new Set<string>();
for (const f of files) for (const m of readFileSync(f, 'utf8').matchAll(/reason: '([a-z_]+)'/g)) used.add(m[1]);
used.delete('fenced_out');

describe('dead-letter reasons', () => {
  it('finds the reasons the delivery code throws', () => {
    for (const r of ['ssrf_blocked', 'no_signing_secret', 'invalid_signing_secret', 'invalid_headers', 'invalid_request', 'too_many_redirects', 'unsupported_redirect']) {
      expect(used.has(r)).toBe(true);
    }
  });
  it.each([...used])('%s maps to itself in the metric, not to other', (r) => {
    expect(deadLetterReason(r)).toBe(r);
  });
  it.each([...DEAD_LETTER_REASONS])('listed reason %s maps to itself', (r) => {
    expect(deadLetterReason(r)).toBe(r);
  });
  it('unknown reasons are other', () => {
    expect(deadLetterReason('whatever')).toBe('other');
  });
});
