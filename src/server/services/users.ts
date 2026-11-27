import { hash } from "bcryptjs";
import * as usersRepo from "@/server/repositories/users";
import * as accessRepo from "@/server/repositories/access";
import * as companiesRepo from "@/server/repositories/companies";
import * as managerAgentRepo from "@/server/repositories/managerAgentAssignments";
import * as campaignsService from "@/server/services/campaigns";
import * as metaAdsCampaignsService from "@/server/services/metaAdsCampaigns";
import * as managerDirectMessagesService from "@/server/services/managerDirectMessages";
import * as managerDirectMessageOptInsRepo from "@/server/repositories/managerDirectMessageOptIns";
import { withTransaction } from "@/server/repositories/contacts";
import { validateManagerCompanySelection } from "@/lib/campaignAssignment";
import { assertCompanyAccess, requireSession, UnauthorizedError } from "@/server/services/authorization";
import {
  DEFAULT_MODULES_BY_ROLE,
  AGENT_ONLINE_STATUSES,
  type RoleKey,
  type ModuleKey,
  type AgentOnlineStatus,
} from "@/server/constants";
import type { UserWithRole } from "@/server/repositories/users";

export async function getAssignableUsersForCompany(companyId: string) {
  await assertCompanyAccess(companyId);
  return usersRepo.findAssignableForCompany(companyId);
}

/** Shared by every write path that can assign a user as the owner of a lead
 * OR a conversation (contacts.assignContact/classifyContact/createContact,
 * social.updateConversationAssignee — and, going forward, any equivalent
 * Email/WhatsApp conversation-assignee path): a Call Center Manager may only
 * assign to a user on their own team (manager_agent_assignments), and a NEW
 * assignee must currently be marked Online (the Agent Online button's manual
 * status — no heartbeat/connection check involved). Without the team check,
 * a manager could bypass the UI's already-scoped options via a direct action
 * call with a tampered assignedUserId — this is what actually makes
 * "Manager 1 cannot assign to Manager 2's agents" true server-side, not just
 * hidden in the dropdown. The Online check is skipped when assignedUserId
 * already equals the current assignee: re-saving or classifying a lead must
 * never force a reassignment just because that agent has since gone
 * Offline — "never change an existing assignment" takes priority over the
 * Online gate for an unchanged value. Unassigning (null) is always allowed.
 * Kept here (not in contacts.ts, where it originated) specifically so it has
 * one single owner usable by both the contact-level and the conversation-
 * level assignment paths — never two competing copies of this rule. */
export async function assertManagerCanAssign(
  session: Awaited<ReturnType<typeof requireSession>>,
  assignedUserId: string | null,
  companyId: string,
  currentAssignedUserId: string | null
): Promise<void> {
  if (session.user.roleKey !== "CALL_CENTER_LEAD" || !assignedUserId) return;
  const link = await managerAgentRepo.findManagerForAgent(assignedUserId, companyId);
  if (link?.managerUserId !== session.user.id) {
    throw new UnauthorizedError("You can only assign leads to agents on your own team.");
  }
  if (assignedUserId === currentAssignedUserId) return;
  const target = await usersRepo.findById(assignedUserId);
  if (target?.availabilityStatus !== "ONLINE") {
    throw new Error("You can only assign new leads to agents who are Online.");
  }
}

/** Agent Online button. Self-only by design — there is no userId parameter,
 * so there's no tampered-client-request path to set someone else's status.
 * Restricted to CALL_CENTER_AGENT: the only role whose online/offline state
 * is ever shown to a Manager/Director/Superuser. Deliberately does not touch
 * Round Robin eligibility or any assignment logic — purely a visibility
 * signal (see constants.ts's AGENT_ONLINE_STATUSES comment). */
export async function setMyOnlineStatus(status: AgentOnlineStatus): Promise<void> {
  const session = await requireSession();
  if (session.user.roleKey !== "CALL_CENTER_AGENT") {
    throw new UnauthorizedError("Only Call Center Agents have an online status.");
  }
  if (!AGENT_ONLINE_STATUSES.includes(status)) {
    throw new Error(`Invalid status: ${status}`);
  }
  await usersRepo.setOnlineStatus(session.user.id, status);
}

/** Companion read for the Sidebar button's initial value — same self-only,
 * CALL_CENTER_AGENT-only scope as setMyOnlineStatus. Returns null for any
 * other role so the UI can cleanly render nothing rather than a meaningless
 * default. */
export async function getMyOnlineStatus(): Promise<AgentOnlineStatus | null> {
  const session = await requireSession();
  if (session.user.roleKey !== "CALL_CENTER_AGENT") return null;
  const user = await usersRepo.findById(session.user.id);
  return (user?.availabilityStatus as AgentOnlineStatus | undefined) ?? "OFFLINE";
}

/** Server-side guard for every "assign this lead/conversation/ticket to a
 * user" write path (contacts.assignContact/classifyContact/createContact,
 * social.updateConversationAssignee, tickets.updateTicketAssignee): a
 * Superuser is for management/monitoring, never a lead owner, so a tampered
 * client request can't assign to one even though findAssignableForCompany
 * already keeps them out of the dropdown. No-op for null/undefined —
 * unassigning is always fine. */
export async function assertAssignableUser(userId: string | null | undefined): Promise<void> {
  if (!userId) return;
  const target = await usersRepo.findById(userId);
  if (target?.roleKey === "SUPERUSER") {
    throw new UnauthorizedError("Leads cannot be assigned to a Superuser account.");
  }
}

/** CRM's "Assign Agent" dropdown specifically (hierarchy redesign phase 4)
 * — NOT a replacement for getAssignableUsersForCompany above, which Support
 * and Social Channels also call for their own assignee dropdowns and must
 * keep seeing the full company-wide list. Here, a Call Center Manager sees
 * only their own team (manager_agent_assignments) — "Manager should only
 * see agents who are under that manager." Every other role keeps today's
 * full assignable list, unchanged. */
export async function getAssignableAgentsForCrm(companyId: string) {
  const session = await assertCompanyAccess(companyId);
  if (session.user.roleKey === "CALL_CENTER_LEAD") {
    return usersRepo.findTeamForManager(session.user.id, companyId);
  }
  return usersRepo.findAssignableForCompany(companyId);
}

/** Call Center Managers available in this company — for the manager-
 * assignment dropdown (agent -> manager) and the campaign -> manager
 * dropdown. Read-only, so uses the same company-access gate as
 * getAssignableUsersForCompany (not restricted to Director/Superuser —
 * anyone who can see this company can see who manages it).
 *
 * Exception: a Call Center Manager only ever sees themselves here, never
 * their peers — they're only allowed to link an agent to themselves
 * (see setAgentManager), so showing other managers as options would just
 * be a dead end that setAgentManager rejects anyway. */
export async function getManagersForCompany(companyId: string) {
  const session = await assertCompanyAccess(companyId);
  if (session.user.roleKey === "CALL_CENTER_LEAD") {
    const self = await usersRepo.findById(session.user.id);
    return self ? [self] : [];
  }
  return usersRepo.findUsersByRoleForCompany(companyId, "CALL_CENTER_LEAD");
}

/** The manager currently linked to this agent in this company, or null. */
export async function getAgentManager(agentUserId: string, companyId: string): Promise<string | null> {
  await assertCompanyAccess(companyId);
  const row = await managerAgentRepo.findManagerForAgent(agentUserId, companyId);
  return row?.managerUserId ?? null;
}

/** This manager's team in this company — what the admin UI's "Team"
 * read-out shows, and what the manager-scoped Assign Agent dropdown and
 * Auto Assign Leads (later phases) will draw their eligible agents from. */
export async function getManagerTeam(managerUserId: string, companyId: string) {
  await assertCompanyAccess(companyId);
  return usersRepo.findTeamForManager(managerUserId, companyId);
}

export type SetAgentManagerInput = { agentUserId: string; companyId: string; managerUserId: string | null };

/** Links (or, with managerUserId null, unlinks) an agent to a manager within
 * one company. Director/Superuser can assign an agent to ANY manager in
 * that company (top-down reassignment). A Call Center Manager has a
 * narrower right: they may only claim an agent that is currently
 * unassigned (or already theirs), and only ever link it to *themselves* —
 * never hand an agent to a different manager, and never take an agent away
 * from another manager. That's what makes "Manager should be able to link
 * an agent under their own team" true without also granting general
 * reassignment power that belongs to Director/Superuser.
 *
 * Validates both ends server-side so a cross-company pairing is
 * structurally impossible, not just hidden in the UI: the agent must
 * actually hold CALL_CENTER_AGENT and have access to this company, and the
 * manager (when given) must hold CALL_CENTER_LEAD and have access to this
 * SAME company. */
export async function setAgentManager(input: SetAgentManagerInput): Promise<void> {
  const session = await assertCompanyAccess(input.companyId);

  if (session.user.roleKey === "CALL_CENTER_LEAD") {
    if (input.managerUserId !== null && input.managerUserId !== session.user.id) {
      throw new UnauthorizedError("You can only link agents to yourself.");
    }
    const current = await managerAgentRepo.findManagerForAgent(input.agentUserId, input.companyId);
    if (current && current.managerUserId !== session.user.id) {
      throw new UnauthorizedError("That agent is already assigned to another manager.");
    }
  } else if (session.user.roleKey !== "SUPERUSER" && session.user.roleKey !== "DIRECTOR") {
    // Director/Superuser fall through here with no extra check: Superuser's
    // bypass and a Director's own company grant are both already enforced
    // by assertCompanyAccess above (it's role-agnostic, so this branch is
    // what actually rejects everyone else -- Marketing, Agent, etc).
    throw new UnauthorizedError("You don't have permission to assign a manager.");
  }

  const agent = await usersRepo.findById(input.agentUserId);
  if (!agent || agent.roleKey !== "CALL_CENTER_AGENT") throw new Error("Target user is not a Call Center Agent.");
  const agentCompanyIds = await accessRepo.findCompanyIdsForUser(input.agentUserId);
  if (!agentCompanyIds.includes(input.companyId)) throw new Error("That agent does not have access to this company.");

  if (input.managerUserId === null) {
    await managerAgentRepo.removeManagerForAgent(input.agentUserId, input.companyId);
    return;
  }

  const manager = await usersRepo.findById(input.managerUserId);
  if (!manager || manager.roleKey !== "CALL_CENTER_LEAD") throw new Error("Target manager is not a Call Center Manager.");
  const managerCompanyIds = await accessRepo.findCompanyIdsForUser(input.managerUserId);
  if (!managerCompanyIds.includes(input.companyId)) throw new Error("That manager does not have access to this company.");

  await managerAgentRepo.setManagerForAgent(input.agentUserId, input.companyId, input.managerUserId);
}

export async function listUsers() {
  const session = await requireSession();
  if (session.user.roleKey !== "SUPERUSER") throw new UnauthorizedError("Only Superusers can view all users.");
  return usersRepo.findAll();
}

/** Director's own Settings > Users list: every Call Center Manager and
 * Call Center Agent in their own company/companies -- never other
 * Directors, Superusers, or Marketing, and never another company's users.
 * Scoped from the session's own companyIds, never a client-supplied value. */
export async function listUsersForDirector() {
  const session = await requireSession();
  if (session.user.roleKey !== "DIRECTOR") throw new UnauthorizedError("Only Directors can use this.");
  return usersRepo.findUsersByRolesForCompanies(session.user.companyIds, ["CALL_CENTER_LEAD", "CALL_CENTER_AGENT"]);
}

/** Authorization boundary shared by getUserAccess/updateUserPermissions/
 * resetUserPermissionsToRoleDefault: who may view or edit a target user's
 * company/module access.
 *  - Superuser: any target.
 *  - Director: only a CALL_CENTER_LEAD or CALL_CENTER_AGENT who already has
 *    access to one of the Director's own companies — never a peer Director,
 *    a Superuser, a Marketing user, or a user scoped to a company the
 *    Director doesn't have. Mirrors the same role pair createUser already
 *    lets a Director create.
 *  - Everyone else: no access.
 * `callerIsDirector` tells the caller whether company access may be touched
 * — only a Superuser may change which companies a user can reach; a
 * Director's own scope is itself company-bound, so they manage module
 * access only.
 */
async function assertCanManagePermissionsFor(userId: string): Promise<{ target: UserWithRole; callerIsDirector: boolean }> {
  const session = await requireSession();
  const target = await usersRepo.findById(userId);
  if (!target) throw new Error("User not found.");

  if (session.user.roleKey === "SUPERUSER") return { target, callerIsDirector: false };

  if (session.user.roleKey === "DIRECTOR") {
    if (target.roleKey !== "CALL_CENTER_LEAD" && target.roleKey !== "CALL_CENTER_AGENT") {
      throw new UnauthorizedError("Directors can only manage permissions for Call Center Managers or Agents.");
    }
    const targetCompanyIds = await accessRepo.findCompanyIdsForUser(userId);
    const sharesCompany = targetCompanyIds.some((id) => session.user.companyIds.includes(id));
    if (!sharesCompany) throw new UnauthorizedError("You can only manage permissions for users in your own company.");
    return { target, callerIsDirector: true };
  }

  throw new UnauthorizedError("Only Superusers and Directors can manage permissions.");
}

export async function getUserAccess(userId: string) {
  const { target } = await assertCanManagePermissionsFor(userId);
  if (target.roleKey === "SUPERUSER") return { companyIds: [], modules: [] as ModuleKey[], isSuperuser: true };

  const [companyIds, modules] = await Promise.all([
    accessRepo.findCompanyIdsForUser(userId),
    accessRepo.findModulesForUser(userId),
  ]);
  return { companyIds, modules: modules as ModuleKey[], isSuperuser: false };
}

export type UpdateUserPermissionsInput = {
  userId: string;
  companyIds: string[];
  modules: ModuleKey[];
};

export async function updateUserPermissions(input: UpdateUserPermissionsInput) {
  const { target, callerIsDirector } = await assertCanManagePermissionsFor(input.userId);
  if (target.roleKey === "SUPERUSER") {
    throw new Error("Superusers have implicit access to every company and module and cannot be edited.");
  }

  await accessRepo.replaceModuleAccess(input.userId, input.modules);

  if (!callerIsDirector) {
    const validCompanyIds = input.companyIds.length
      ? (await companiesRepo.findByIds(input.companyIds)).map((c) => c.id)
      : [];
    // "One Agent → One Company → One SIP Extension → Only Assigned Leads" —
    // enforced here, not just in the Configuración UI, so a direct API call
    // with a hand-crafted multi-company payload is rejected the same way a
    // UI misuse would be. Rejecting (rather than silently truncating to the
    // first id) matches this app's "never guess, never silently drop data"
    // convention elsewhere (e.g. ambiguous Zadarma failures) — the caller
    // gets a clear reason to fix the input, not a surprise partial result.
    if (target.roleKey === "CALL_CENTER_AGENT" && validCompanyIds.length > 1) {
      throw new Error("A Call Center Agent can only be assigned to one company. Remove the extra companies and try again.");
    }
    await accessRepo.replaceCompanyAccess(input.userId, validCompanyIds);
  }
}

/** "Reset by role" — overwrites the target's module grants with the
 * approved baseline for their role (see DEFAULT_MODULES_BY_ROLE). Deliberately
 * leaves company access, assigned contacts, and every other record
 * untouched — this resets what they can SEE inside a company they already
 * have, not which companies or clients they have. Same authorization
 * boundary as updateUserPermissions (Superuser: anyone; Director: their own
 * company's Managers/Agents only). Returns the applied module list so the
 * caller can update its UI without a second round trip. */
export async function resetUserPermissionsToRoleDefault(userId: string): Promise<ModuleKey[]> {
  const { target } = await assertCanManagePermissionsFor(userId);
  if (target.roleKey === "SUPERUSER") {
    throw new Error("Superusers have implicit access to every company and module and cannot be edited.");
  }
  const defaults = DEFAULT_MODULES_BY_ROLE[target.roleKey];
  await accessRepo.replaceModuleAccess(userId, defaults);
  return defaults;
}

export async function deactivateUser(userId: string) {
  const session = await requireSession();
  if (session.user.roleKey !== "SUPERUSER") throw new UnauthorizedError("Only Superusers can delete users.");
  if (session.user.id === userId) throw new Error("You cannot delete your own account.");

  const user = await usersRepo.findById(userId);
  if (!user) throw new Error("User not found.");
  await usersRepo.setActive(userId, false);
}

/** Changes an existing user's role. Mirrors the other admin-on-user actions
 * above (Superuser-only, can't target yourself — same restriction and same
 * error-message style as deactivateUser).
 *
 * Deliberate scope, resolved here rather than left open:
 *  - Company/module access is left untouched. A role change doesn't imply
 *    the admin wants access re-scoped, and guessing new defaults risks
 *    silently granting or revoking access nobody asked for — if access
 *    needs to change too, that's still a separate, explicit step via
 *    updateUserPermissions.
 *  - manager_agent_assignments rows ARE cleaned up (link removed, never the
 *    agent's assigned contacts/history) when a user stops being a
 *    CALL_CENTER_AGENT or CALL_CENTER_LEAD: unlike company/module access,
 *    those rows aren't a standing grant the admin configured — they only
 *    mean anything while both ends still hold the role they had when
 *    linked. findTeamForManager/findManyByManagerScope read this table
 *    directly without re-checking either side's current role, so a stale
 *    row would keep surfacing a demoted agent in a team/CRM scope, or keep
 *    a demoted manager's old team pointed at them.
 *  - Blocks demoting the very last active Superuser, so this can't be used
 *    to lock everyone out of admin access.
 */
export async function updateUserRole(userId: string, newRoleKey: RoleKey): Promise<void> {
  const session = await requireSession();
  if (session.user.roleKey !== "SUPERUSER") throw new UnauthorizedError("Only Superusers can change roles.");
  if (session.user.id === userId) throw new Error("You cannot change your own role.");

  const user = await usersRepo.findById(userId);
  if (!user) throw new Error("User not found.");
  if (user.roleKey === newRoleKey) return;

  if (user.roleKey === "SUPERUSER") {
    const allUsers = await usersRepo.findAll();
    const activeSuperusers = allUsers.filter((u) => u.roleKey === "SUPERUSER" && u.isActive);
    if (activeSuperusers.length <= 1) throw new Error("Cannot change the role of the last Superuser.");
  }

  const roleId = await usersRepo.findRoleIdByKey(newRoleKey);
  if (!roleId) throw new Error("Unknown role.");
  await usersRepo.setRole(userId, roleId);

  if (user.roleKey === "CALL_CENTER_AGENT" && newRoleKey !== "CALL_CENTER_AGENT") {
    await managerAgentRepo.removeAllAssignmentsForAgent(userId);
  }
  if (user.roleKey === "CALL_CENTER_LEAD" && newRoleKey !== "CALL_CENTER_LEAD") {
    await managerAgentRepo.removeAllAssignmentsForManager(userId);
    // Non-Campaign Direct Message Round Robin: same cleanup reasoning —
    // this opt-in only means anything while the user still holds
    // CALL_CENTER_LEAD. Belt-and-suspenders only: the eligibility query
    // itself already re-checks the role live, so a missed cleanup here
    // could never silently make a demoted user eligible again.
    await managerDirectMessageOptInsRepo.removeAllForManager(userId);
  }
}

export type CreateUserInput = {
  fullName: string;
  email: string;
  password: string;
  roleKey: RoleKey;
  // Ignored for SUPERUSER — that role has implicit access to every company/module (see authorization.ts).
  // Also ignored for CALL_CENTER_LEAD — a Manager's company is resolved from
  // `companyId` below instead (see resolveManagerCompanyId's doc comment for why).
  companyIds: string[];
  modules: ModuleKey[];
  // CALL_CENTER_LEAD (Manager) creation only: the single company this
  // Manager is being created for, and the campaigns (within that same
  // company) to assign them as owner of. Ignored for every other roleKey.
  companyId?: string;
  // Section A: Manual Lead Campaigns — internal CRM campaigns.ownerId.
  campaignIds?: string[];
  // Section B: Meta Ads Campaigns (via Metricool) — a COMPLETELY SEPARATE
  // assignment system (meta_ads_campaign_assignments), never mixed with
  // campaignIds above. `id` is Meta's own external campaign id (opaque
  // string, never a CRM uuid); `name` is only ever used as a hint for
  // validateMetaAdsCampaignsForCompany to re-fetch and confirm against —
  // the live name it finds is what's actually stored, never this one.
  metaAdsCampaigns?: { id: string; name: string }[];
  // Non-Campaign Direct Message Round Robin opt-in — a THIRD, completely
  // independent toggle from Section A/B above (separate table, no shared
  // state). Ignored for every role except CALL_CENTER_LEAD.
  directMessageOptIn?: boolean;
};

/** Resolves the single company a new Manager (CALL_CENTER_LEAD) is created
 * for. Deliberately NOT resolveCreateUserCompanyIds's "every one of the
 * creator's companies" behavior (used for every other creatable role): a
 * Manager's campaigns.ownerId is scoped to exactly one company, so granting
 * a brand-new Manager access to a multi-company Director's OTHER companies
 * too would silently let that Manager see/own campaigns nobody intended them
 * to manage. This is the one, explicit fix the multi-company review called
 * for — scoped only to CALL_CENTER_LEAD creation, so Agent creation and
 * every other existing path is completely unchanged.
 *
 *  - Director: companyId must be one of the Director's OWN companyIds — the
 *    client's value is only ever an index into that real, session-derived
 *    set, never trusted standalone.
 *  - Superuser: companyId must be a real, existing company, looked up by id
 *    (not merely assumed well-formed because it parses as a uuid).
 *  - Every other creator role: never reaches here — resolveCreateUserCompanyIds
 *    already rejects a CALL_CENTER_LEAD target for any creator who isn't a
 *    Director or Superuser before this function is ever called. */
async function resolveManagerCompanyId(
  session: Awaited<ReturnType<typeof requireSession>>,
  requestedCompanyId: string | undefined
): Promise<string> {
  // DIRECTOR branch is fully covered by this pure check — see
  // validateManagerCompanySelection's own tests. SUPERUSER additionally
  // needs the real DB existence check below, which can't be expressed
  // without a DB call.
  const roleKey = session.user.roleKey === "DIRECTOR" ? "DIRECTOR" : "SUPERUSER";
  const validation = validateManagerCompanySelection(roleKey, session.user.companyIds, requestedCompanyId);
  if (!validation.ok) {
    throw roleKey === "DIRECTOR" ? new UnauthorizedError(validation.message) : new Error(validation.message);
  }

  if (roleKey === "SUPERUSER") {
    const company = await companiesRepo.findById(validation.companyId);
    if (!company) throw new Error("Unknown company.");
  }

  return validation.companyId;
}

/** Who may create which role, and for which company — the server-side
 * matrix (never trust the client's roleKey/companyIds for a non-Superuser
 * creator):
 *
 *  - Superuser: any role, any company (unchanged).
 *  - Director: CALL_CENTER_LEAD or CALL_CENTER_AGENT only, and ALWAYS for
 *    their own company/companies -- the client's companyIds is ignored
 *    entirely and replaced with the Director's own session.user.companyIds,
 *    so there is no way to request a different company.
 *  - Call Center Manager: CALL_CENTER_AGENT only, same ignore-the-client-
 *    input treatment for company.
 *  - everyone else: cannot create users at all.
 *
 * A Manager's newly created agent is also auto-linked to the Manager
 * themselves (manager_agent_assignments), so the agent is immediately
 * usable for assignment -- this is exactly the missing step that silently
 * broke Mazhar's setup earlier (an agent created but never linked to a
 * manager, invisible to the manager-scoped Assign Agent dropdown).
 *
 * Exported only so tests can exercise it directly (no session/DB mocking
 * framework in this repo — same idiom as zadarmaWebrtcAuth's
 * resolveFullSipLogin export) — confirms Manager Campaign Assignment's
 * CALL_CENTER_LEAD-only changes left every other role's company resolution
 * completely unchanged. */
export function resolveCreateUserCompanyIds(session: Awaited<ReturnType<typeof requireSession>>, requestedRoleKey: RoleKey): string[] {
  const creatorRole = session.user.roleKey;

  if (creatorRole === "SUPERUSER") return []; // validated/looked-up below, from input.companyIds

  if (creatorRole === "DIRECTOR") {
    if (requestedRoleKey !== "CALL_CENTER_LEAD" && requestedRoleKey !== "CALL_CENTER_AGENT") {
      throw new UnauthorizedError("Directors can only create Call Center Managers or Call Center Agents.");
    }
    if (session.user.companyIds.length === 0) throw new Error("You don't have a company assigned.");
    return session.user.companyIds;
  }

  if (creatorRole === "CALL_CENTER_LEAD") {
    if (requestedRoleKey !== "CALL_CENTER_AGENT") {
      throw new UnauthorizedError("Managers can only create Call Center Agents.");
    }
    if (session.user.companyIds.length === 0) throw new Error("You don't have a company assigned.");
    return session.user.companyIds;
  }

  throw new UnauthorizedError("You don't have permission to add users.");
}

export async function createUser(input: CreateUserInput) {
  const session = await requireSession();
  const isSuperuserCreator = session.user.roleKey === "SUPERUSER";

  // Throws for any creator role that isn't allowed to make this roleKey at all.
  const forcedCompanyIds = resolveCreateUserCompanyIds(session, input.roleKey);

  const fullName = input.fullName.trim();
  const email = input.email.trim().toLowerCase();
  if (!fullName) throw new Error("Full name is required.");
  if (!email) throw new Error("Email is required.");
  if (input.password.length < 8) throw new Error("Password must be at least 8 characters.");
  if (await usersRepo.existsByEmail(email)) throw new Error("A user with that email already exists.");

  const roleId = await usersRepo.findRoleIdByKey(input.roleKey);
  if (!roleId) throw new Error("Unknown role.");

  const passwordHash = await hash(input.password, 12);

  // Manager (CALL_CENTER_LEAD) creation: a single, explicit company (see
  // resolveManagerCompanyId) plus optional campaign assignments, all inside
  // one transaction — an invalid companyId/campaignId rolls back the whole
  // creation instead of leaving a user row with no access or only some of
  // the requested campaigns assigned. Every other role keeps the exact
  // unchanged path below (resolveCreateUserCompanyIds' "all of the
  // Director's companies" behavior is untouched for CALL_CENTER_AGENT etc).
  if (input.roleKey === "CALL_CENTER_LEAD") {
    const companyId = await resolveManagerCompanyId(session, input.companyId);
    const campaignIds = input.campaignIds ?? [];

    // Section B's live Metricool validation happens HERE, before any
    // transaction opens — an external network call has no business holding
    // a Postgres transaction open (see validateMetaAdsCampaignsForCompany's
    // doc comment). The validated result uses Metricool's own live campaign
    // names, never whatever the client claimed.
    const validatedMetaAdsCampaigns = await metaAdsCampaignsService.validateMetaAdsCampaignsForCompany(
      companyId,
      input.metaAdsCampaigns ?? []
    );

    return withTransaction(async (tx) => {
      const user = await usersRepo.createInTx(tx, { fullName, email, passwordHash, roleId });
      await accessRepo.grantCompanyAccessInTx(tx, user.id, [companyId]);
      await accessRepo.grantModuleAccessInTx(tx, user.id, input.modules);
      // Section A (Manual Lead Campaigns) and Section B (Meta Ads Campaigns)
      // are written to two completely separate tables here — neither call
      // ever touches the other's storage, by construction.
      await campaignsService.assignCampaignsToManagerInTx(tx, companyId, user.id, campaignIds);
      await metaAdsCampaignsService.assignMetaAdsCampaignsToManagerInTx(tx, companyId, user.id, validatedMetaAdsCampaigns, session.user.id);
      if (input.directMessageOptIn) {
        await managerDirectMessagesService.optInInTx(tx, user.id, companyId, session.user.id);
      }
      return user;
    });
  }

  const user = await usersRepo.create({ fullName, email, passwordHash, roleId });

  if (input.roleKey !== "SUPERUSER") {
    const validCompanyIds = isSuperuserCreator
      ? input.companyIds.length
        ? (await companiesRepo.findByIds(input.companyIds)).map((c) => c.id)
        : []
      : forcedCompanyIds;
    await Promise.all([
      accessRepo.grantCompanyAccess(user.id, validCompanyIds),
      accessRepo.grantModuleAccess(user.id, input.modules),
    ]);

    if (session.user.roleKey === "CALL_CENTER_LEAD" && input.roleKey === "CALL_CENTER_AGENT") {
      await managerAgentRepo.setManagerForAgent(user.id, forcedCompanyIds[0], session.user.id);
    }
  }

  return user;
}
