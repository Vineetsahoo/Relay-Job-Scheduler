/**
 * The closed set of dead-letter reasons (spec 6, 7).
 *
 * One list shared by the delivery/handler code (which throws NonRetryableError with one of
 * these), attempt.ts (which falls back to attempts_exhausted / non_retryable_status) and the
 * relay_dead_letter_total metric, whose `reason` label must stay bounded. A reason that is
 * not listed here is stored as given in the DLQ entry but shows up as 'other' in the metric.
 * tests/unit/reasons.test.ts greps src/delivery, src/jobs and src/core for `reason: '...'`
 * literals and fails when one is missing, so adding a reason means adding it here.
 */
export const DEAD_LETTER_REASONS = [
  'attempts_exhausted',
  'non_retryable',
  'non_retryable_status',
  'timeout',
  'ssrf_blocked',
  'invalid_payload',
  'invalid_headers',
  'invalid_request',
  'invalid_signing_secret',
  'no_signing_secret',
  'too_many_redirects',
  'unsupported_redirect',
] as const;
