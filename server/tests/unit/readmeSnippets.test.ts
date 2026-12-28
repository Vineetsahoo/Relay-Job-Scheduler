import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { buildSignatureHeader } from '../../src/delivery/signing';

/**
 * The receiver snippets in README.md are documentation people copy into production, so they run
 * here against signatures produced by the server's own signing code. Snippets are found by the
 * `verify-snippet` marker in the fence's info string.
 */

const ROOT = path.resolve(__dirname, '../../..');
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

function snippet(lang: string): string {
  const m = new RegExp('```' + lang + ' verify-snippet\\n([\\s\\S]*?)```').exec(README);
  if (!m) throw new Error(`README.md has no \`${lang} verify-snippet\` block`);
  return m[1];
}

const SECRET = 'whsec_test_secret';
const BODY = Buffer.from('{"hello":"relay","n":"caf\u00e9"}');
const nowSec = () => Math.floor(Date.now() / 1000);

type Verify = (raw: Buffer, headers: Record<string, string>, secret: string) => boolean;

function loadNode(): Verify {
  const mod = { exports: {} as any };
  new Function('require', 'module', `${snippet('js')}\nmodule.exports = verifyRelay;`)(require, mod);
  return mod.exports as Verify;
}

function signed(secrets: string[], ts: number, body: Buffer = BODY) {
  return { 'relay-timestamp': String(ts), 'relay-signature': buildSignatureHeader(secrets, ts, body) };
}

describe('README Node snippet', () => {
  const verify = loadNode();

  it('accepts a valid signature', () => {
    expect(verify(BODY, signed([SECRET], nowSec()), SECRET)).toBe(true);
  });

  it('accepts a body-less request signed as the empty string', () => {
    expect(verify(Buffer.alloc(0), signed([SECRET], nowSec(), Buffer.alloc(0)), SECRET)).toBe(true);
  });

  it('accepts either entry during a rotation overlap', () => {
    const ts = nowSec();
    const headers = signed(['new-secret', SECRET], ts, BODY);
    expect(verify(BODY, headers, SECRET)).toBe(true);
    expect(verify(BODY, headers, 'new-secret')).toBe(true);
  });

  it('rejects a tampered body', () => {
    expect(verify(Buffer.from('{"hello":"evil"}'), signed([SECRET], nowSec()), SECRET)).toBe(false);
  });

  it('rejects a wrong secret', () => {
    expect(verify(BODY, signed([SECRET], nowSec()), 'other')).toBe(false);
  });

  it('rejects an old or future timestamp, and accepts one inside the tolerance', () => {
    expect(verify(BODY, signed([SECRET], nowSec() - 301), SECRET)).toBe(false);
    expect(verify(BODY, signed([SECRET], nowSec() + 301), SECRET)).toBe(false);
    expect(verify(BODY, signed([SECRET], nowSec() - 290), SECRET)).toBe(true);
  });

  it('rejects missing or malformed headers without throwing', () => {
    expect(verify(BODY, {}, SECRET)).toBe(false);
    expect(verify(BODY, { 'relay-timestamp': String(nowSec()), 'relay-signature': 'v1=zz' }, SECRET)).toBe(false);
    expect(verify(BODY, { 'relay-timestamp': 'abc', 'relay-signature': 'v1=' + 'a'.repeat(64) }, SECRET)).toBe(false);
  });
});

const hasPython = spawnSync('python3', ['--version']).status === 0;
const pyIt = hasPython ? it : it.skip;

describe('README Python snippet', () => {
  function run(raw: Buffer, headers: Record<string, string>, secret: string): boolean {
    const driver = `
import base64, json, sys
${snippet('python')}
d = json.load(sys.stdin)
ok = verify_relay(base64.b64decode(d["body"]), d["headers"], d["secret"])
print("true" if ok else "false")
`;
    const res = spawnSync('python3', ['-I', '-c', driver], {
      input: JSON.stringify({ body: raw.toString('base64'), headers, secret }),
      encoding: 'utf8',
    });
    if (res.status !== 0) throw new Error(`python failed: ${res.stderr}`);
    return res.stdout.trim() === 'true';
  }
  const py = (ts: number, secrets = [SECRET]) => ({
    'Relay-Timestamp': String(ts),
    'Relay-Signature': buildSignatureHeader(secrets, ts, BODY),
  });

  pyIt('accepts a valid signature and a rotation overlap', () => {
    expect(run(BODY, py(nowSec()), SECRET)).toBe(true);
    expect(run(BODY, py(nowSec(), ['new-secret', SECRET]), SECRET)).toBe(true);
  });

  pyIt('rejects a tampered body, a wrong secret and an old timestamp', () => {
    expect(run(Buffer.from('{"hello":"evil"}'), py(nowSec()), SECRET)).toBe(false);
    expect(run(BODY, py(nowSec()), 'other')).toBe(false);
    expect(run(BODY, py(nowSec() - 301), SECRET)).toBe(false);
  });

  pyIt('rejects malformed headers without raising', () => {
    expect(run(BODY, {}, SECRET)).toBe(false);
    expect(run(BODY, { 'Relay-Timestamp': String(nowSec()), 'Relay-Signature': 'v1=\u00e9' }, SECRET)).toBe(false);
  });
});
