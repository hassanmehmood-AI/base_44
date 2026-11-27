import * as metaAdsAssignmentsRepo from "@/server/repositories/metaAdsCampaignAssignments";
import * as companySocialAccountsRepo from "@/server/repositories/companySocialAccounts";
import * as metricoolProvider from "@/server/integrations/metricool";
import { assertValidManager } from "@/server/services/campaigns";
import { assertDirectorOrSuperuser } from "@/server/services/authorization";
import { ProviderNotConfiguredError } from "@/server/integrations/errors";
import { getDb } from "@/db";

export type MetaAdsCampaignOption = metricoolProvider.MetaAdsCampaign & { assignedToManagerId: string | null; assignedToManagerName: string | null };

/** Resolves a company's Metricool blogId from whichever of its two possible
 * DM-connection rows exists (METRICOOL_FACEBOOK / METRICOOL_INSTAGRAM) —
 * confirmed live (2026-11-26) that both rows for the same company share the
 * identical blogId (it's a per-BRAND id, not per-connection-type), so either
 * one is equally valid. Returns null — never throws — when the company has
 * no Metricool connection at all, so callers can show a clear "not
 * connected" state instead of an error. */
async function resolveCompanyBlogId(companyId: string): Promise<string | null> {
  const accounts = await companySocialAccountsRepo.findByCompanyId(companyId);
  const metricoolAccount = accounts.find((a) => a.platform === "METRICOOL_FACEBOOK" || a.platform === "METRICOOL_INSTAGRAM");
  return metricoolAccount?.externalPageId ?? null;
}

export type ListMetaAdsCampaignsResult =
  | { ok: true; campaigns: MetaAdsCampaignOption[]; unrecognizedRowCount: number }
  | { ok: false; reason: "not_connected" | "not_configured" | "error"; message: string };

/** Section B's campaign picker (Create Manager modal + the Manager Meta Ads
 * panel's "add" control) — Director (own company) / Superuser only, same
 * boundary as campaignsService.listCampaignsForCompanyScoped, since this is
 * the Meta Ads equivalent of that same admin surface. Always a LIVE read
 * from Metricool (never cached), joined against this CRM's own assignment
 * table so the UI can show "already assigned to X" for Meta campaigns too —
 * mirrors listCampaignsForCompanyScoped's ownerName join exactly, just
 * against metaAdsCampaignAssignments instead of campaigns.ownerId. */
export async function listMetaAdsCampaignsForCompany(companyId: string): Promise<ListMetaAdsCampaignsResult> {
  await assertDirectorOrSuperuser(companyId);

  const blogId = await resolveCompanyBlogId(companyId);
  if (!blogId) return { ok: false, reason: "not_connected", message: "This company has no connected Metricool account yet." };

  let live: metricoolProvider.MetaAdsCampaignsResult;
  try {
    live = await metricoolProvider.listMetaAdsCampaigns(blogId);
  } catch (e) {
    if (e instanceof ProviderNotConfiguredError) return { ok: false, reason: "not_configured", message: e.message };
    return { ok: false, reason: "error", message: e instanceof Error ? e.message : "Could not reach Metricool." };
  }

  const existingAssignments = await metaAdsAssignmentsRepo.findByCompanyId(companyId);
  const assignmentByCampaignId = new Map(existingAssignments.map((a) => [a.metaCampaignId, a]));
  // Manager names are resolved by the caller (configuracion/actions.ts
  // already has the full manager list in scope) — kept out of this function
  // to avoid an extra users lookup here; see getCampaignsForCompanyAction's
  // equivalent pattern note for why ownerName is attached at the repo layer
  // for internal campaigns but is deliberately simpler here.
  const campaigns: MetaAdsCampaignOption[] = live.campaigns.map((c) => ({
    ...c,
    assignedToManagerId: assignmentByCampaignId.get(c.id)?.managerUserId ?? null,
    assignedToManagerName: null,
  }));

  return { ok: true, campaigns, unrecognizedRowCount: live.unrecognizedRowCount };
}

/** Manager Meta Ads panel's data source — every Meta Ads campaign this
 * specific manager currently owns, within one company. Reads ONLY this
 * CRM's own table, never Metricool live — this is what keeps an
 * already-saved assignment visible even if the Metricool account later
 * disconnects or the campaign becomes unavailable (an explicit requirement,
 * and the whole reason metaCampaignName is snapshotted at assignment time
 * rather than always re-fetched). */
export async function getMetaAdsAssignmentsForManager(managerUserId: string, companyId: string) {
  await assertDirectorOrSuperuser(companyId);
  return metaAdsAssignmentsRepo.findByManagerId(managerUserId, companyId);
}

/** Validates a batch of client-submitted Meta Ads campaigns against a FRESH
 * live Metricool fetch — the Meta Ads equivalent of
 * campaignsService.assignCampaignsToManagerInTx's "never trust the client"
 * re-check, adapted for an external id that has no internal companyId
 * column to compare against. Deliberately called BEFORE any DB transaction
 * opens (see usersService.createUser) — an external network call has no
 * business holding a Postgres transaction open. Returns the validated
 * campaigns using the LIVE name (never the client's claimed name), so a
 * stale/tampered name can never be stored. */
export async function validateMetaAdsCampaignsForCompany(
  companyId: string,
  requested: { id: string; name: string }[]
): Promise<{ id: string; name: string }[]> {
  if (requested.length === 0) return [];
  const live = await listMetaAdsCampaignsForCompany(companyId);
  if (!live.ok) throw new Error(`Could not verify Meta Ads campaigns for this company: ${live.message}`);

  const liveById = new Map(live.campaigns.map((c) => [c.id, c.name]));
  const validated: { id: string; name: string }[] = [];
  for (const r of requested) {
    const liveName = liveById.get(r.id);
    if (liveName === undefined) throw new Error("One or more selected Meta Ads campaigns are no longer available for this company.");
    validated.push({ id: r.id, name: liveName });
  }
  return validated;
}

/** Assigns a batch of ALREADY-VALIDATED Meta Ads campaigns to a manager,
 * inside an existing transaction — used by usersService.createUser right
 * after the new user row is inserted, same shape as
 * campaignsService.assignCampaignsToManagerInTx. Callers MUST validate via
 * validateMetaAdsCampaignsForCompany first — this function does no external
 * call and no re-validation, by design (see that function's own doc
 * comment on why the live check happens before the transaction opens). */
export async function assignMetaAdsCampaignsToManagerInTx(
  tx: ReturnType<typeof getDb>,
  companyId: string,
  managerUserId: string,
  validatedCampaigns: { id: string; name: string }[],
  createdBy: string
): Promise<void> {
  for (const c of validatedCampaigns) {
    await metaAdsAssignmentsRepo.upsertInTx(tx, {
      companyId,
      managerUserId,
      metaCampaignId: c.id,
      metaCampaignName: c.name,
      createdBy,
    });
  }
}

/** Manager Meta Ads panel's add/remove action — Director (own company) /
 * Superuser only. Assigning re-validates live (same rule as creation-time),
 * since this is a separate, lower-frequency admin action where a second
 * live call is an acceptable, expected cost (same trade-off this codebase
 * already makes for the Campañas page's one-at-a-time reassignCampaignManager
 * versus Manager creation's batch path). Passing managerUserId=null removes
 * the assignment entirely (the campaign becomes unowned). */
export async function setMetaAdsCampaignAssignment(
  companyId: string,
  metaCampaignId: string,
  metaCampaignName: string,
  managerUserId: string | null
): Promise<void> {
  const session = await assertDirectorOrSuperuser(companyId);
  if (managerUserId === null) {
    await metaAdsAssignmentsRepo.remove(companyId, metaCampaignId);
    return;
  }
  await assertValidManager(managerUserId, companyId);
  await metaAdsAssignmentsRepo.upsert({
    companyId,
    managerUserId,
    metaCampaignId,
    metaCampaignName,
    createdBy: session.user.id,
  });
}
