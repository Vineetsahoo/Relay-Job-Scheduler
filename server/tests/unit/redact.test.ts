import { redactHeaders } from '../../src/security/redact';

describe('redactHeaders', () => {
  it('redacts auth, token, key, secret and cookie headers only', () => {
    expect(redactHeaders({ Authorization: 'x', 'X-Api-Key': 'y', Accept: 'z' })).toEqual({
      Authorization: '••••',
      'X-Api-Key': '••••',
      Accept: 'z',
    });
  });

  it('matches case-insensitively and by substring', () => {
    const out = redactHeaders({
      COOKIE: 'a',
      'Set-Cookie': 'b',
      'X-Auth-Token': 'c',
      'X-Webhook-Secret': 'd',
      'Content-Type': 'application/json',
    });
    expect(out).toEqual({
      COOKIE: '••••',
      'Set-Cookie': '••••',
      'X-Auth-Token': '••••',
      'X-Webhook-Secret': '••••',
      'Content-Type': 'application/json',
    });
  });

  it('also covers password, signature, session, credential, bearer and jwt names', () => {
    const names = ['X-Password', 'X-Hub-Signature-256', 'X-Session-Id', 'X-Credential', 'X-Bearer', 'X-Jwt'];
    const out = redactHeaders(Object.fromEntries(names.map((n) => [n, 'v'])));
    expect(Object.values(out)).toEqual(names.map(() => '••••'));
  });

  it('does not mutate its input and handles an empty record', () => {
    const input = { Authorization: 'x' };
    redactHeaders(input);
    expect(input.Authorization).toBe('x');
    expect(redactHeaders({})).toEqual({});
  });

  it('keeps a __proto__ header name as an own key', () => {
    const out = redactHeaders(JSON.parse('{"__proto__":"v"}'));
    expect(Object.keys(out)).toEqual(['__proto__']);
    expect(({} as Record<string, unknown>).v).toBeUndefined();
  });
});
