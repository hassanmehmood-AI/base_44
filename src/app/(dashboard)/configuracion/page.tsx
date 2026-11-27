import { auth } from "@/auth";
import { getDefaultPipelineStages } from "@/server/services/pipelineStages";
import * as companiesRepo from "@/server/repositories/companies";
import * as usersService from "@/server/services/users";
import * as metricoolOnboardingService from "@/server/services/metricoolOnboarding";
import * as whapiOnboardingService from "@/server/services/whapiOnboarding";
import * as zadarmaNumberOnboardingService from "@/server/services/zadarmaNumberOnboarding";
import type { RoleKey } from "@/server/constants";
import { ConfiguracionClient, type UserRow } from "./ConfiguracionClient";

export default async function ConfiguracionPage() {
  const [session, stages, companies] = await Promise.all([
    auth(),
    getDefaultPipelineStages(),
    companiesRepo.findAllActive(),
  ]);
  const isSuperuser = session?.user.roleKey === "SUPERUSER";
  // DB-only (no Metricool API call) — safe on every page load. Only fetched
  // for Superusers since that's who can see/act on it in the UI; everyone
  // else gets an empty list, same shape either way.
  const metricoolStatuses = isSuperuser
    ? await metricoolOnboardingService.getProvisioningStatusForCompanies(companies.map((c) => c.id))
    : [];
  // Same DB-only, Superuser-only pattern as metricoolStatuses above — see
  // whapiOnboardingService.getProvisioningStatusForCompanies.
  const whapiStatuses = isSuperuser
    ? await whapiOnboardingService.getProvisioningStatusForCompanies(companies.map((c) => c.id))
    : [];
  // Same DB-only, Superuser-only pattern as metricoolStatuses/whapiStatuses
  // above — see zadarmaNumberOnboardingService.getProvisioningStatusForCompanies.
  const zadarmaStatuses = isSuperuser
    ? await zadarmaNumberOnboardingService.getProvisioningStatusForCompanies(companies.map((c) => c.id))
    : [];
  const isDirector = session?.user.roleKey === "DIRECTOR";
  const isManager = session?.user.roleKey === "CALL_CENTER_LEAD";
  // Can this viewer create new users at all? Superuser (any), Director
  // (Managers/Agents, own company), Manager (Agents, own company) — see
  // usersService.createUser's matrix for the real, server-enforced rules.
  const canAddUsers = isSuperuser || isDirector || isManager;
  // Who may view/edit a user's company+module permissions (incl. "Reset by
  // role"): Superuser for anyone, Director for their own company's Managers
  // and Agents only — see usersService.assertCanManagePermissionsFor for the
  // actual enforced boundary; this flag only toggles the UI, the server call
  // is re-checked regardless.
  const canManagePermissions = isSuperuser || isDirector;

  // Agent Online button visibility (Manager Status panel) — null for every
  // role except CALL_CENTER_AGENT, the only role setMyOnlineStatus ever lets
  // set this. Computed directly from availabilityStatus; no extra query.
  const toOnlineFlag = (u: { roleKey: RoleKey; availabilityStatus: string }) =>
    u.roleKey === "CALL_CENTER_AGENT" ? u.availabilityStatus === "ONLINE" : null;

  let users: UserRow[];
  if (isSuperuser) {
    users = (await usersService.listUsers()).map((u) => ({
      id: u.id,
      fullName: u.fullName,
      email: u.email,
      roleKey: u.roleKey,
      isActive: u.isActive,
      isOnline: toOnlineFlag(u),
    }));
  } else if (isDirector) {
    // Every Manager/Agent in the Director's own company — never another company's users.
    users = (await usersService.listUsersForDirector()).map((u) => ({
      id: u.id,
      fullName: u.fullName,
      email: u.email,
      roleKey: u.roleKey,
      isActive: u.isActive,
      isOnline: toOnlineFlag(u),
    }));
  } else if (isManager && session!.user.companyIds[0]) {
    // Only the Manager's own linked team — not the whole company's roster.
    users = (await usersService.getManagerTeam(session!.user.id, session!.user.companyIds[0])).map((u) => ({
      id: u.id,
      fullName: u.fullName,
      email: u.email,
      roleKey: u.roleKey,
      isActive: u.isActive,
      isOnline: toOnlineFlag(u),
    }));
  } else {
    // Everyone else (Agent, Marketing, or a Manager with no company yet)
    // can't list other accounts at all — fall back to just themselves.
    users = session
      ? [
          {
            id: session.user.id,
            fullName: session.user.name,
            email: session.user.email,
            roleKey: session.user.roleKey,
            isActive: true,
            isOnline: null,
          },
        ]
      : [];
  }

  return (
    <ConfiguracionClient
      stages={stages}
      canManageStages={isSuperuser}
      companies={companies}
      metricoolStatuses={metricoolStatuses}
      whapiStatuses={whapiStatuses}
      zadarmaStatuses={zadarmaStatuses}
      canManageAdmin={isSuperuser}
      canAddUsers={canAddUsers}
      canManagePermissions={canManagePermissions}
      viewerRoleKey={session?.user.roleKey ?? "CALL_CENTER_AGENT"}
      // Director/Manager's own company, for the Manager/Team panels — a
      // Superuser viewer doesn't use this (they scope by the SELECTED
      // user's own company grants instead, fetched client-side).
      viewerCompanyId={session?.user.companyIds[0] ?? null}
      // Full company list for a Director viewer — unlike viewerCompanyId
      // (just the first one), the Manager-creation company picker needs
      // every company the Director actually has, since a Director can be
      // granted more than one (see Manager Campaign Assignment's explicit
      // company-selection requirement: never silently default to "all of
      // them" the way Agent creation still does).
      viewerCompanyIds={isDirector ? session!.user.companyIds : []}
      users={users}
      currentUserId={session?.user.id ?? ""}
    />
  );
}
