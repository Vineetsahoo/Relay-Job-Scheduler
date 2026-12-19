import { Request } from 'express';
import qs from 'querystring';
import { queryString, requiredQueryString } from '../../src/utils/query';
import { ApiError } from '../../src/middleware/errors';

const req = (q: Record<string, unknown>) => ({ query: q }) as unknown as Request;

describe('queryString', () => {
  it('returns a plain string, and undefined for absent or empty', () => {
    expect(queryString(req({ a: 'x' }), 'a')).toBe('x');
    expect(queryString(req({}), 'a')).toBeUndefined();
    expect(queryString(req({ a: '' }), 'a')).toBeUndefined();
  });

  it('rejects objects and arrays with 400 (what the extended parser would produce)', () => {
    for (const v of [{ $ne: 'x' }, ['a', 'b'], { $in: ['a'] }]) {
      expect(() => queryString(req({ a: v }), 'a')).toThrow(ApiError);
      try {
        queryString(req({ a: v }), 'a');
      } catch (e) {
        expect((e as ApiError).status).toBe(400);
      }
    }
  });

  it('requiredQueryString is 400 when missing', () => {
    expect(() => requiredQueryString(req({}), 'queue_id')).toThrow('queue_id query param is required');
  });

  it('the simple parser keeps bracket syntax as a flat key, so no operator object exists', () => {
    const parsed = qs.parse('queue_id[$ne]=x&organization_id[$in][]=a');
    expect(parsed.queue_id).toBeUndefined();
    expect(Object.keys(parsed)).toEqual(['queue_id[$ne]', 'organization_id[$in][]']);
  });
});
