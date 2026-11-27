import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { metaAdsCampaignAssignments } from "@/db/schema";

export type MetaAdsCampaignAssignment = typeof metaAdsCampaignAssignments.$inferSelect;

export async function findByCompanyId(companyId: string): Promise<MetaAdsCampaignAssignment[]> {
  return getDb().select().from(metaAdsCampaignAssignments).where(eq(metaAdsCampaignAssignments.companyId, companyId));
}

/** The Manager Campaigns panel / Create Manager review's data source for
 * Section B — every Meta Ads campaign this specific manager currently owns,
 * within one company. Reads ONLY this table, never the live Metricool API —
 * this is what keeps an already-saved assignment visible even if Metricool's
 * account later disconnects or the campaign becomes unavailable. */
export async function findByManagerId(managerUserId: string, companyId: string): Promise<MetaAdsCampaignAssignment[]> {
  return getDb()
    .select()
    .from(metaAdsCampaignAssignments)
    .where(and(eq(metaAdsCampaignAssignments.companyId, companyId), eq(metaAdsCampaignAssignments.managerUserId, managerUserId)));
}

export async function findByCompanyAndCampaignIds(companyId: string, metaCampaignIds: string[]): Promise<MetaAdsCampaignAssignment[]> {
  if (metaCampaignIds.length === 0) return [];
  return getDb()
    .select()
    .from(metaAdsCampaignAssignments)
    .where(and(eq(metaAdsCampaignAssignments.companyId, companyId), inArray(metaAdsCampaignAssignments.metaCampaignId, metaCampaignIds)));
}

/** Upserts one (company, metaCampaignId) -> manager assignment — mirrors
 * campaigns.ownerId's own "reassigning is an UPDATE, never a delete+recreate"
 * model via the unique index on (companyId, metaCampaignId). Never touches
 * any other row, same "pure ownership pointer" guarantee as
 * campaignsRepo.updateOwner. */
export async function upsert(input: {
  companyId: string;
  managerUserId: string;
  metaCampaignId: string;
  metaCampaignName: string | null;
  createdBy: string;
}): Promise<MetaAdsCampaignAssignment> {
  const [row] = await getDb()
    .insert(metaAdsCampaignAssignments)
    .values(input)
    .onConflictDoUpdate({
      target: [metaAdsCampaignAssignments.companyId, metaAdsCampaignAssignments.metaCampaignId],
      set: {
        managerUserId: input.managerUserId,
        metaCampaignName: input.metaCampaignName,
        updatedAt: new Date(),
      },
    })
    .returning();
  return row;
}

/** Same as upsert, but runs inside an existing transaction — used by the
 * Manager-creation flow so every selected Meta Ads campaign's assignment
 * commits or rolls back together with the new user row, same pattern as
 * campaignsRepo.updateOwnerInTx. */
export async function upsertInTx(
  tx: ReturnType<typeof getDb>,
  input: { companyId: string; managerUserId: string; metaCampaignId: string; metaCampaignName: string | null; createdBy: string }
): Promise<MetaAdsCampaignAssignment> {
  const [row] = await tx
    .insert(metaAdsCampaignAssignments)
    .values(input)
    .onConflictDoUpdate({
      target: [metaAdsCampaignAssignments.companyId, metaAdsCampaignAssignments.metaCampaignId],
      set: {
        managerUserId: input.managerUserId,
        metaCampaignName: input.metaCampaignName,
        updatedAt: new Date(),
      },
    })
    .returning();
  return row;
}

export async function remove(companyId: string, metaCampaignId: string): Promise<void> {
  await getDb()
    .delete(metaAdsCampaignAssignments)
    .where(and(eq(metaAdsCampaignAssignments.companyId, companyId), eq(metaAdsCampaignAssignments.metaCampaignId, metaCampaignId)));
}
