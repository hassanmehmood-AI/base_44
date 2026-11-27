// Pure decision logic for Manager Campaign Assignment — deliberately free of
// any DB/network/session dependency so it's testable without this repo's
// (nonexistent) mocking framework, same idiom as zadarmaExtensionOnboarding's
// evaluateReactivation/classifyError. Used by both the server (validation
// before a write) and the client (confirmation-before-reassignment UI), so
// the two surfaces can never silently disagree about what counts as a
// cross-manager reassignment.

export type CampaignOwnerInfo = { id: string; ownerId: string | null };
export type CampaignCompanyInfo = { id: string; companyId: string };

/** Every selected campaign that already has an owner other than
 * `excludeOwnerId` — the set that requires an explicit "this will reassign
 * it" confirmation before the write.
 *
 * `excludeOwnerId` is omitted during Manager CREATION (the new Manager
 * doesn't exist yet, so ANY existing owner on a selected campaign means it
 * would be moved away from whoever has it today) and passed as the current
 * Manager's own id from the Manager Campaigns panel (so re-adding a campaign
 * that already belongs to THIS Manager never triggers a pointless
 * "reassign from themselves to themselves" warning). */
export function findCampaignsNeedingReassignmentConfirmation<T extends CampaignOwnerInfo>(
  campaigns: T[],
  selectedIds: ReadonlySet<string> | string[],
  excludeOwnerId?: string
): T[] {
  const idSet = selectedIds instanceof Set ? selectedIds : new Set(selectedIds);
  return campaigns.filter((c) => idSet.has(c.id) && !!c.ownerId && c.ownerId !== excludeOwnerId);
}

export type CampaignCompanyValidation = { ok: true } | { ok: false; message: string };

/** Confirms every requested campaign id both exists and belongs to
 * `companyId` — the server-side "never trust the client" re-check that runs
 * even though the UI's picker is already scoped to the same company (see
 * campaignsService.assignCampaignsToManagerInTx). Deduplicates `requestedIds`
 * before comparing counts, so passing the same id twice can never produce a
 * false "not found". */
export function validateCampaignsBelongToCompany<T extends CampaignCompanyInfo>(
  foundCampaigns: T[],
  requestedIds: string[],
  companyId: string
): CampaignCompanyValidation {
  const uniqueIds = [...new Set(requestedIds)];
  if (uniqueIds.length === 0) return { ok: true };
  if (foundCampaigns.length !== uniqueIds.length) {
    return { ok: false, message: "One or more selected campaigns could not be found." };
  }
  if (foundCampaigns.some((c) => c.companyId !== companyId)) {
    return { ok: false, message: "One or more selected campaigns do not belong to this Manager's company." };
  }
  return { ok: true };
}

export type ManagerCompanySelection = { ok: true; companyId: string } | { ok: false; message: string };

/** The pure half of resolving which single company a new Manager
 * (CALL_CENTER_LEAD) is created for — a Director's `requestedCompanyId` must
 * be one of their OWN companies, never trusted standalone, and never
 * silently widened to "every company the Director has" the way Agent
 * creation still works. A Superuser's requestedCompanyId still needs a real
 * DB existence check afterwards (see usersService.resolveManagerCompanyId) —
 * that part isn't expressible here without a DB call, so it's intentionally
 * left out of this pure function. */
export function validateManagerCompanySelection(
  creatorRoleKey: "DIRECTOR" | "SUPERUSER",
  creatorCompanyIds: string[],
  requestedCompanyId: string | undefined
): ManagerCompanySelection {
  if (!requestedCompanyId) return { ok: false, message: "Select a company for this Manager." };
  if (creatorRoleKey === "DIRECTOR" && !creatorCompanyIds.includes(requestedCompanyId)) {
    return { ok: false, message: "You don't have access to that company." };
  }
  return { ok: true, companyId: requestedCompanyId };
}
