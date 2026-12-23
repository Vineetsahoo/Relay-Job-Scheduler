import type { AddressInfo } from 'net';
import { buildSignatureHeader } from '../../src/delivery/signing';
import { verifySignature } from '../../../scripts/echo-receiver/verify';
import { createEchoServer, Delivery } from '../../../scripts/echo-receiver/receiver';

// The echo receiver re-implements verification so its image builds alone; this keeps it honest.
describe('echo receiver verification parity with src/delivery/signing', () => {
  const body = Buffer.from('{"hello":"wörld"}');
  const ts = 1_700_000_000;

  it('accepts what buildSignatureHeader produces, including a two-secret rotation header', () => {
    const header = buildSignatureHeader(['new-secret', 'old-secret'], ts, body);
    expect(verifySignature(header, 'old-secret', String(ts), body, ts)).toBe(true);
    expect(verifySignature(header, 'new-secret', String(ts), body, ts)).toBe(true);
  });

  it('rejects wrong secret, tampered body, stale timestamp, malformed input', () => {
    const header = buildSignatureHeader(['s'], ts, body);
    expect(verifySignature(header, 'other', String(ts), body, ts)).toBe(false);
    expect(verifySignature(header, 's', String(ts), Buffer.from('x'), ts)).toBe(false);
    expect(verifySignature(header, 's', String(ts), body, ts + 301)).toBe(false);
    expect(verifySignature(header, 's', String(ts), body, ts + 300)).toBe(true);
    expect(verifySignature(undefined, 's', String(ts), body, ts)).toBe(false);
    expect(verifySignature('v1=zz', 's', String(ts), body, ts)).toBe(false);
    expect(verifySignature(header, '', String(ts), body, ts)).toBe(false);
    expect(verifySignature(header, 's', 'abc', body, ts)).toBe(false);
  });
});

describe('echo receiver server', () => {
  async function post(failRate: number, signed: boolean, random = () => 0.5) {
    const seen: Delivery[] = [];
    const server = createEchoServer({ secret: 's3cret', failRate, random, onDelivery: (d) => seen.push(d) });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const body = JSON.stringify({ a: 1 });
    const ts = Math.floor(Date.now() / 1000);
    const res = await fetch(`http://127.0.0.1:${port}/hook`, {
      method: 'POST',
      body,
      headers: {
        'Relay-Job-Id': 'job-1',
        'Relay-Attempt': '2',
        'Relay-Timestamp': String(ts),
        'Relay-Signature': signed ? buildSignatureHeader(['s3cret'], ts, body) : 'v1=' + '0'.repeat(64),
      },
    });
    await new Promise((r) => server.close(r));
    return { status: res.status, seen };
  }

  it('200 for a valid signature, logging the job id and attempt', async () => {
    const { status, seen } = await post(0, true);
    expect(status).toBe(200);
    expect(seen).toEqual([expect.objectContaining({ job_id: 'job-1', attempt: 2, signature_valid: true, status: 200 })]);
  });
  it('500 when the random draw is under FAIL_RATE', async () => {
    expect((await post(0.6, true, () => 0.5)).status).toBe(500);
  });
  it('401 for a bad signature even with FAIL_RATE 0', async () => {
    expect((await post(0, false)).status).toBe(401);
  });
});
