import { Db } from 'mongodb';
import { ApiError } from '../middleware/errors';

/**
 * Organization role checks (spec S4, S8).
 *
 * Authorization is decided by the user's row in `organization_members`, never by
 * anything the client sends. assertOrgRole fails closed: no membership, an unknown
 * role value or a role outside the allowed list are all the same 403, so a caller
 * cannot tell "not a member" from "member without the role". Credential routes
 * (API key, signing secret) and the worker views require owner or admin.
 */

export type OrgRole = 'owner' | 'admin' | 'member';

export const ADMIN_ROLES: OrgRole[] = ['owner', 'admin'];

/** Throws 403 unless the user holds one of `roles` in the organization. */
export async function assertOrgRole(db: Db, userId: string, orgId: string, roles: OrgRole[]): Promise<void> {
  const member = await db.collection('organization_members').findOne({ organization_id: orgId, user_id: userId });
  if (!member || !roles.includes(member.role as OrgRole)) {
    throw new ApiError(403, 'Insufficient role for this action');
  }
}

/** True when the user holds one of `roles` in at least one organization (for install-wide resources). */
export async function hasAnyOrgRole(db: Db, userId: string, roles: OrgRole[]): Promise<boolean> {
  const member = await db.collection('organization_members').findOne({ user_id: userId, role: { $in: roles } });
  return member !== null;
}
