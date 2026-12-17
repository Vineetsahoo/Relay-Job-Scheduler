import { toPublicProject, toPublicWorker, toPublicOrganization, toPublicHeartbeat } from '../../src/security/publicShapes';
import { assertOrgRole, hasAnyOrgRole } from '../../src/security/roles';

describe('allowlist mappers', () => {
  it('toPublicProject returns only the allowlisted fields, whatever the doc holds', () => {
    const out = toPublicProject({
      _id: 'x',
      id: 'p',
      organization_id: 'o',
      name: 'n',
      created_at: new Date(0),
      api_key_hash: 'h',
      api_key_prefix: 'rk_live_abcd',
      api_key: 'plain',
      signing_secret: 'v1:a:b:c',
      signing_secret_prev: 'v1:d:e:f',
      future_secret: 'z',
    });
    expect(Object.keys(out).sort()).toEqual(
      ['api_key_prefix', 'created_at', 'id', 'name', 'organization_id', 'signing_secret_set'].sort()
    );
    expect(out.api_key_prefix).toBe('rk_live_abcd');
    expect(out.signing_secret_set).toBe(true);
  });

  it('reports no key and no secret when absent', () => {
    const out = toPublicProject({ id: 'p', organization_id: 'o', name: 'n', created_at: new Date(0), api_key_hash: null, api_key_prefix: null });
    expect(out.api_key_prefix).toBeNull();
    expect(out.signing_secret_set).toBe(false);
  });

  it('worker, org and heartbeat mappers drop unknown fields', () => {
    expect(toPublicWorker({ id: 'w', secret_token: 's', name: 'n' }, true)).not.toHaveProperty('secret_token');
    expect(toPublicOrganization({ id: 'o', name: 'n', created_by: 'u', stripe_key: 'k' }, 'owner')).toEqual({
      id: 'o', name: 'n', role: 'owner', created_at: undefined,
    });
    expect(toPublicHeartbeat({ id: 'h', worker_id: 'w', active_jobs: 1, created_at: 1, extra: 1 })).not.toHaveProperty('extra');
  });
});

describe('roles', () => {
  const dbWith = (member: any) => ({ collection: () => ({ findOne: async () => member }) }) as any;
  it('assertOrgRole passes only for an allowed role', async () => {
    await expect(assertOrgRole(dbWith({ role: 'admin' }), 'u', 'o', ['owner', 'admin'])).resolves.toBeUndefined();
    await expect(assertOrgRole(dbWith({ role: 'member' }), 'u', 'o', ['owner', 'admin'])).rejects.toMatchObject({ status: 403 });
    await expect(assertOrgRole(dbWith({ role: 'root' }), 'u', 'o', ['owner', 'admin'])).rejects.toMatchObject({ status: 403 });
    await expect(assertOrgRole(dbWith(null), 'u', 'o', ['owner'])).rejects.toMatchObject({ status: 403 });
  });
  it('hasAnyOrgRole is true only when a row matches', async () => {
    expect(await hasAnyOrgRole(dbWith({ role: 'owner' }), 'u', ['owner'])).toBe(true);
    expect(await hasAnyOrgRole(dbWith(null), 'u', ['owner'])).toBe(false);
  });
});
