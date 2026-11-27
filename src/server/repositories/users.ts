import { eq, ne, and, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { users, roles, userCompanyAccess, managerAgentAssignments, managerDirectMessageOptIns } from "@/db/schema";
import { ROUND_ROBIN_ELIGIBLE_ROLES, type RoleKey, type AgentOnlineStatus } from "@/server/constants";

export type User = typeof users.$inferSelect;
export type UserWithRole = User & { roleKey: RoleKey };

export async function findByEmail(email: string): Promise<UserWithRole | undefined> {
  const [row] = await getDb()
    .select({ user: users, roleKey: roles.key })
    .from(users)
    .innerJoin(roles, eq(users.roleId, roles.id))
    .where(eq(users.email, email))
    .limit(1);
  return row ? { ...row.user, roleKey: row.roleKey as RoleKey } : undefined;
}

export async function findById(id: string): Promise<UserWithRole | undefined> {
  const [row] = await getDb()
    .select({ user: users, roleKey: roles.key })
    .from(users)
    .innerJoin(roles, eq(users.roleId, roles.id))
    .where(eq(users.id, id))
    .limit(1);
  return row ? { ...row.user, roleKey: row.roleKey as RoleKey } : undefined;
}

export async function existsByEmail(email: string): Promise<boolean> {
  const [row] = await getDb().select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
  return !!row;
}

export async function findAll(): Promise<UserWithRole[]> {
  const rows = await getDb()
    .select({ user: users, roleKey: roles.key })
    .from(users)
    .innerJoin(roles, eq(users.roleId, roles.id))
    .orderBy(users.fullName);
  return rows.map((r) => ({ ...r.user, roleKey: r.roleKey as RoleKey }));
}

export async function setActive(userId: string, isActive: boolean): Promise<void> {
  await getDb().update(users).set({ isActive, updatedAt: new Date() }).where(eq(users.id, userId));
}

/** Agent Online button — the manual status column only. Callers must already
 * have verified userId is the caller's own id (see services/users.ts's
 * setMyOnlineStatus) — this function itself performs no authorization, same
 * convention as setActive/setRole above. */
export async function setOnlineStatus(userId: string, status: AgentOnlineStatus): Promise<void> {
  await getDb().update(users).set({ availabilityStatus: status, updatedAt: new Date() }).where(eq(users.id, userId));
}

export async function setRole(userId: string, roleId: string): Promise<void> {
  await getDb().update(users).set({ roleId, updatedAt: new Date() }).where(eq(users.id, userId));
}

export async function findRoleIdByKey(roleKey: RoleKey): Promise<string | undefined> {
  const [row] = await getDb().select({ id: roles.id }).from(roles).where(eq(roles.key, roleKey)).limit(1);
  return row?.id;
}

export async function create(input: {
  fullName: string;
  email: string;
  passwordHash: string;
  roleId: string;
}): Promise<User> {
  const [row] = await getDb().insert(users).values(input).returning();
  return row;
}

/** Same as create, but runs inside an existing transaction — used by the
 * Manager-creation flow so the new user row, its company/module access, and
 * its initial campaign assignments all commit or roll back together. */
export async function createInTx(
  tx: ReturnType<typeof getDb>,
  input: { fullName: string; email: string; passwordHash: string; roleId: string }
): Promise<User> {
  const [row] = await tx.insert(users).values(input).returning();
  return row;
}

/** Real, active accounts a Superuser could switch into — excludes other
 * Superusers by design (no impersonating a fellow admin) and excludes
 * inactive/deactivated accounts. */
export async function findImpersonatableUsers(): Promise<UserWithRole[]> {
  const db = getDb();
  const rows = await db
    .select({ user: users, roleKey: roles.key })
    .from(users)
    .innerJoin(roles, eq(users.roleId, roles.id))
    .where(and(eq(users.isActive, true), ne(roles.key, "SUPERUSER")))
    .orderBy(users.fullName);
  return rows.map((r) => ({ ...r.user, roleKey: r.roleKey as RoleKey }));
}

/** Candidates for automatic Round Robin assignment for this company: active,
 * explicitly granted this company (Superuser's implicit access does NOT
 * count here — Superuser is deliberately excluded from auto-assignment),
 * holding one of ROUND_ROBIN_ELIGIBLE_ROLES, AND currently marked ONLINE
 * (the Agent Online button's manual status — see constants.ts's
 * AGENT_ONLINE_STATUSES comment; no heartbeat/connection check involved).
 * Ordered by id for a stable, deterministic rotation order. Takes the db/tx
 * handle explicitly so the caller can run this inside the same transaction
 * as the cursor lock. */
export async function findEligibleForRoundRobin(
  db: ReturnType<typeof getDb>,
  companyId: string
): Promise<{ id: string }[]> {
  return db
    .select({ id: users.id })
    .from(users)
    .innerJoin(roles, eq(users.roleId, roles.id))
    .innerJoin(userCompanyAccess, eq(userCompanyAccess.userId, users.id))
    .where(
      and(
        eq(users.isActive, true),
        eq(userCompanyAccess.companyId, companyId),
        inArray(roles.key, ROUND_ROBIN_ELIGIBLE_ROLES),
        eq(users.availabilityStatus, "ONLINE")
      )
    )
    .orderBy(users.id);
}

/** Active users holding a specific role, explicitly granted this company —
 * used for the manager-hierarchy admin UI (e.g. "which Call Center Managers
 * exist in this company" for the manager-assignment dropdown). */
export async function findUsersByRoleForCompany(companyId: string, roleKey: RoleKey): Promise<UserWithRole[]> {
  const rows = await getDb()
    .select({ user: users, roleKey: roles.key })
    .from(users)
    .innerJoin(roles, eq(users.roleId, roles.id))
    .innerJoin(userCompanyAccess, eq(userCompanyAccess.userId, users.id))
    .where(and(eq(users.isActive, true), eq(userCompanyAccess.companyId, companyId), eq(roles.key, roleKey)))
    .orderBy(users.fullName);
  return rows.map((r) => ({ ...r.user, roleKey: r.roleKey as RoleKey }));
}

/** Active users holding any of the given roles, explicitly granted any of
 * the given companies — the Director-facing Settings > Users list ("all
 * Managers and Agents in my company"). Deliberately excludes other roles
 * (Director, Superuser, Marketing) even if present in those companies. */
export async function findUsersByRolesForCompanies(companyIds: string[], roleKeys: RoleKey[]): Promise<UserWithRole[]> {
  if (companyIds.length === 0 || roleKeys.length === 0) return [];
  const rows = await getDb()
    .select({ user: users, roleKey: roles.key })
    .from(users)
    .innerJoin(roles, eq(users.roleId, roles.id))
    .innerJoin(userCompanyAccess, eq(userCompanyAccess.userId, users.id))
    .where(and(inArray(userCompanyAccess.companyId, companyIds), inArray(roles.key, roleKeys)))
    .orderBy(users.fullName);
  // dedupe: a user could technically match on more than one of their granted companies
  const byId = new Map(rows.map((r) => [r.user.id, { ...r.user, roleKey: r.roleKey as RoleKey }]));
  return [...byId.values()];
}

/** This manager's agents in this company, via manager_agent_assignments —
 * the admin UI's "Team" read-out on a Manager's row. */
export async function findTeamForManager(managerUserId: string, companyId: string): Promise<UserWithRole[]> {
  const rows = await getDb()
    .select({ user: users, roleKey: roles.key })
    .from(managerAgentAssignments)
    .innerJoin(users, eq(users.id, managerAgentAssignments.agentUserId))
    .innerJoin(roles, eq(users.roleId, roles.id))
    .where(and(eq(managerAgentAssignments.managerUserId, managerUserId), eq(managerAgentAssignments.companyId, companyId)))
    .orderBy(users.fullName);
  return rows.map((r) => ({ ...r.user, roleKey: r.roleKey as RoleKey }));
}

/** Candidates for manager-scoped "Auto Assign Leads" Round Robin
 * (campaign-level, not company-level): active agents actually linked to
 * this manager via manager_agent_assignments in this company — never a
 * manager's agents from another company, never other managers, never
 * Director/Superuser/Marketing (they're simply not in this table at all) —
 * AND currently marked ONLINE (same manual status check as
 * findEligibleForRoundRobin above; no heartbeat/connection check involved).
 * Same stable orderBy(users.id) as findEligibleForRoundRobin, for the same
 * deterministic-rotation reason. Takes the db/tx handle explicitly so the
 * caller can run this inside the same transaction as the cursor lock. */
export async function findEligibleForManagerRoundRobin(
  db: ReturnType<typeof getDb>,
  companyId: string,
  managerUserId: string
): Promise<{ id: string }[]> {
  return db
    .select({ id: users.id })
    .from(users)
    .innerJoin(managerAgentAssignments, eq(managerAgentAssignments.agentUserId, users.id))
    .where(
      and(
        eq(users.isActive, true),
        eq(managerAgentAssignments.companyId, companyId),
        eq(managerAgentAssignments.managerUserId, managerUserId),
        eq(users.availabilityStatus, "ONLINE")
      )
    )
    .orderBy(users.id);
}

/** Non-Campaign Direct Message Round Robin's eligible pool: active
 * CALL_CENTER_LEAD users, explicitly granted this company
 * (user_company_access), who have opted in (manager_direct_message_opt_ins).
 * Deliberately NOT gated on availabilityStatus — unlike Agent Round Robin,
 * no UI exists for a Manager to ever set this (setMyOnlineStatus is
 * CALL_CENTER_AGENT-only), so every Manager's value sits permanently at its
 * OFFLINE default; gating on it here would make every Manager permanently
 * ineligible. Always re-checks isActive/role/company-access live rather
 * than trusting the opt-in row alone — same defense-in-depth as
 * findEligibleForManagerRoundRobin, so a deactivated or reassigned Manager
 * is never silently still eligible just because their opt-in row wasn't
 * cleaned up. Takes the db/tx handle explicitly so the caller can run this
 * inside the same transaction as the cursor lock. */
export async function findEligibleForManagerDirectMessageRoundRobin(db: ReturnType<typeof getDb>, companyId: string): Promise<{ id: string }[]> {
  return db
    .select({ id: users.id })
    .from(users)
    .innerJoin(roles, eq(users.roleId, roles.id))
    .innerJoin(userCompanyAccess, eq(userCompanyAccess.userId, users.id))
    .innerJoin(managerDirectMessageOptIns, and(eq(managerDirectMessageOptIns.managerUserId, users.id), eq(managerDirectMessageOptIns.companyId, companyId)))
    .where(and(eq(users.isActive, true), eq(roles.key, "CALL_CENTER_LEAD"), eq(userCompanyAccess.companyId, companyId)))
    .orderBy(users.id);
}

/** Users a contact in this company could sensibly be assigned to: anyone
 * explicitly granted this company, excluding Superuser unconditionally — a
 * Superuser's role is management/monitoring/assigning, never receiving
 * leads, so they're excluded even in the (currently nonexistent, but not
 * structurally prevented) case where one happens to hold a userCompanyAccess
 * row for this company. Superuser's implicit everywhere-access (see
 * authorization.ts's isSuperuser) is a separate mechanism for read/write
 * authorization only and is untouched by this exclusion. Same exclusion
 * convention already applied to findImpersonatableUsers,
 * findEligibleForRoundRobin, and findUsersByRolesForCompanies. */
export async function findAssignableForCompany(companyId: string): Promise<UserWithRole[]> {
  const rows = await getDb()
    .select({ user: users, roleKey: roles.key })
    .from(users)
    .innerJoin(roles, eq(users.roleId, roles.id))
    .innerJoin(userCompanyAccess, eq(userCompanyAccess.userId, users.id))
    .where(and(eq(users.isActive, true), eq(userCompanyAccess.companyId, companyId), ne(roles.key, "SUPERUSER")))
    .orderBy(users.fullName);
  return rows.map((r) => ({ ...r.user, roleKey: r.roleKey as RoleKey }));
}
