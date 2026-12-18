import { Router } from 'express';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { getDb } from '../db/client';
import { asyncHandler, ApiError } from '../middleware/errors';
import { ADMIN_ROLES, OrgRole, assertOrgRole } from '../security/roles';
import { generateApiKey, newEncryptedSigningSecret, SIGNING_SECRET_OVERLAP_MS } from '../security/apiKeys';
import { toPublicOrganization, toPublicProject } from '../security/publicShapes';

const router = Router();

/** Throws 403 unless req.user belongs to the given organization. */
async function assertOrgMember(userId: string, organizationId: string) {
  const db = getDb();
  const member = await db.collection('organization_members').findOne({
    organization_id: organizationId,
    user_id: userId,
  });
  if (!member) throw new ApiError(403, 'Not a member of this organization');
}

/** Throws 403 unless req.user belongs to the org that owns the given project. */
async function assertProjectAccess(userId: string, projectId: string) {
  const db = getDb();
  const project = await db.collection('projects').findOne({ id: projectId });
  if (!project) throw new ApiError(403, 'No access to this project');

  const member = await db.collection('organization_members').findOne({
    organization_id: project.organization_id,
    user_id: userId,
  });
  if (!member) throw new ApiError(403, 'No access to this project');
}

/** Throws 403 unless req.user holds one of `roles` in the org that owns the project (a missing project is also 403). */
async function assertProjectRole(userId: string, projectId: string, roles: OrgRole[]) {
  const db = getDb();
  const project = await db.collection('projects').findOne({ id: projectId }, { projection: { organization_id: 1 } });
  if (!project) throw new ApiError(403, 'No access to this project');
  await assertOrgRole(db, userId, project.organization_id as string, roles);
}

// GET /api/organizations — orgs the current user belongs to
router.get(
  '/organizations',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const memberships = await db
      .collection('organization_members')
      .find({ user_id: req.user!.id })
      .toArray();

    const orgIds = memberships.map((m) => m.organization_id);
    const orgs = await db
      .collection('organizations')
      .find({ id: { $in: orgIds } })
      .sort({ created_at: 1 })
      .toArray();

    const roleMap = new Map(memberships.map((m) => [m.organization_id as string, m.role]));

    const data = orgs.map((o) => toPublicOrganization(o, roleMap.get(o.id as string)));

    res.json({ data });
  })
);

const createProjectSchema = z.object({
  organization_id: z.string().uuid(),
  name: z.string().min(1).max(255),
});

// POST /api/projects
router.post(
  '/projects',
  asyncHandler(async (req, res) => {
    const body = createProjectSchema.parse(req.body);
    await assertOrgMember(req.user!.id, body.organization_id);

    const db = getDb();
    const { secret, encrypted } = newEncryptedSigningSecret();
    const project = {
      id: uuidv4(),
      organization_id: body.organization_id,
      name: body.name,
      // No API key until an admin creates one. The first signing secret exists from the start and
      // is returned once in the creation response.
      api_key_hash: null,
      api_key_prefix: null,
      signing_secret: encrypted,
      created_at: new Date(),
    };

    await db.collection('projects').insertOne(project);
    // The only response that ever carries the plaintext, like the API key: shown once, so the
    // receiver can be configured. Every GET and list uses toPublicProject alone.
    res.status(201).json({ ...toPublicProject(project), signing_secret: secret });
  })
);

// GET /api/projects?organization_id=...
router.get(
  '/projects',
  asyncHandler(async (req, res) => {
    const organizationId = req.query.organization_id as string | undefined;
    if (!organizationId) throw new ApiError(400, 'organization_id query param is required');
    await assertOrgMember(req.user!.id, organizationId);

    const db = getDb();
    const projects = await db
      .collection('projects')
      .find({ organization_id: organizationId })
      .sort({ created_at: -1 })
      .toArray();

    res.json({ data: projects.map(toPublicProject) });
  })
);

// GET /api/projects/:id
router.get(
  '/projects/:id',
  asyncHandler(async (req, res) => {
    await assertProjectAccess(req.user!.id, req.params.id);
    const db = getDb();
    const project = await db.collection('projects').findOne({ id: req.params.id });
    if (!project) throw new ApiError(404, 'Project not found');
    res.json(toPublicProject(project));
  })
);

// POST /api/projects/:id/api-key — owner/admin. Replaces any previous key; the key is returned once.
router.post(
  '/projects/:id/api-key',
  asyncHandler(async (req, res) => {
    await assertProjectRole(req.user!.id, req.params.id, ADMIN_ROLES);
    const { key, hash, prefix } = generateApiKey();
    const result = await getDb()
      .collection('projects')
      .updateOne(
        { id: req.params.id },
        { $set: { api_key_hash: hash, api_key_prefix: prefix, api_key_created_at: new Date() }, $unset: { api_key: '' } }
      );
    if (result.matchedCount === 0) throw new ApiError(404, 'Project not found');
    res.status(201).json({ key, prefix });
  })
);

// DELETE /api/projects/:id/api-key — owner/admin. The project then has no key.
router.delete(
  '/projects/:id/api-key',
  asyncHandler(async (req, res) => {
    await assertProjectRole(req.user!.id, req.params.id, ADMIN_ROLES);
    const result = await getDb()
      .collection('projects')
      .updateOne(
        { id: req.params.id },
        { $set: { api_key_hash: null, api_key_prefix: null }, $unset: { api_key: '', api_key_created_at: '' } }
      );
    if (result.matchedCount === 0) throw new ApiError(404, 'Project not found');
    res.status(204).send();
  })
);

// POST /api/projects/:id/signing-secret/rotate — owner/admin. The current secret stays valid as
// `signing_secret_prev` for 24 h (deliveries sign with both). The new secret is returned once.
// Also the way to give a project without a secret (v1 data before the backfill) its first one.
router.post(
  '/projects/:id/signing-secret/rotate',
  asyncHandler(async (req, res) => {
    await assertProjectRole(req.user!.id, req.params.id, ADMIN_ROLES);
    const { secret, encrypted } = newEncryptedSigningSecret();
    const hours = SIGNING_SECRET_OVERLAP_MS / 3_600_000;
    // One pipeline update: the swap of current -> prev cannot interleave with another rotation.
    const result = await getDb()
      .collection('projects')
      .updateOne({ id: req.params.id }, [
        {
          $set: {
            signing_secret_prev: {
              $cond: [{ $eq: [{ $type: '$signing_secret' }, 'string'] }, '$signing_secret', '$$REMOVE'],
            },
            signing_secret_prev_expires_at: {
              $cond: [
                { $eq: [{ $type: '$signing_secret' }, 'string'] },
                { $dateAdd: { startDate: '$$NOW', unit: 'hour', amount: hours } },
                '$$REMOVE',
              ],
            },
            signing_secret: { $literal: encrypted },
          },
        },
      ]);
    if (result.matchedCount === 0) throw new ApiError(404, 'Project not found');
    res.json({ secret });
  })
);

export { assertProjectAccess, assertOrgMember, assertProjectRole };
export default router;
