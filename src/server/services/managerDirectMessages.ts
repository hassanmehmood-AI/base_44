import * as optInsRepo from "@/server/repositories/managerDirectMessageOptIns";
import { assertValidManager } from "@/server/services/campaigns";
import { assertDirectorOrSuperuser } from "@/server/services/authorization";
import { getDb } from "@/db";

/** Edit Manager's toggle state — Director (own company) / Superuser only,
 * same boundary as every other Manager-admin read in this feature set. */
export async function getManagerDirectMessageOptIn(managerUserId: string, companyId: string): Promise<boolean> {
  await assertDirectorOrSuperuser(companyId);
  return optInsRepo.isOptedIn(managerUserId, companyId);
}

/** Create/Edit Manager's toggle write — Director (own company) / Superuser
 * only. Re-validates managerUserId is actually a CALL_CENTER_LEAD with
 * access to this company (assertValidManager, shared with
 * campaignsService/metaAdsCampaignsService — never a parallel copy of the
 * same rule), same "never trust the client" discipline as Section A/B. */
export async function setManagerDirectMessageOptIn(managerUserId: string, companyId: string, enabled: boolean): Promise<void> {
  const session = await assertDirectorOrSuperuser(companyId);
  await assertValidManager(managerUserId, companyId);
  if (enabled) {
    await optInsRepo.optIn(managerUserId, companyId, session.user.id);
  } else {
    await optInsRepo.optOut(managerUserId, companyId);
  }
}

/** Same as the enabled branch of setManagerDirectMessageOptIn, but runs
 * inside an existing transaction — used by usersService.createUser so the
 * opt-in row commits or rolls back together with the new Manager's user
 * row, Section A campaigns, and Section B Meta Ads campaigns. The caller is
 * responsible for having already validated managerUserId/companyId (same
 * split as assignMetaAdsCampaignsToManagerInTx vs its pre-transaction
 * validation step) — creation-time, the "manager" IS the just-created user,
 * so assertValidManager would be redundant here. */
export async function optInInTx(tx: ReturnType<typeof getDb>, managerUserId: string, companyId: string, createdBy: string): Promise<void> {
  await optInsRepo.optInInTx(tx, managerUserId, companyId, createdBy);
}
