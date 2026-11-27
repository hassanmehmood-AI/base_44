import { and, desc, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { campaigns, companies, users } from "@/db/schema";

export type Campaign = typeof campaigns.$inferSelect;
export type NewCampaign = typeof campaigns.$inferInsert;
export type CampaignWithJoins = Campaign & { companyName: string; ownerName: string | null };

const baseSelect = {
  campaign: campaigns,
  companyName: companies.name,
  ownerName: users.fullName,
};

function toJoined(row: { campaign: Campaign; companyName: string; ownerName: string | null }): CampaignWithJoins {
  return { ...row.campaign, companyName: row.companyName, ownerName: row.ownerName };
}

export async function findManyByCompanyIds(companyIds: string[]): Promise<CampaignWithJoins[]> {
  if (companyIds.length === 0) return [];
  const rows = await getDb()
    .select(baseSelect)
    .from(campaigns)
    .innerJoin(companies, eq(campaigns.companyId, companies.id))
    .leftJoin(users, eq(campaigns.ownerId, users.id))
    .where(inArray(campaigns.companyId, companyIds))
    .orderBy(desc(campaigns.createdAt));
  return rows.map(toJoined);
}

/** Campaign list scoped to a Call Center Manager: only campaigns they're
 * assigned to (ownerId = them), within their allowed companies — the
 * Manager-level equivalent of findManyByCompanyIds(). */
export async function findManyByCompanyIdsAndOwner(companyIds: string[], ownerId: string): Promise<CampaignWithJoins[]> {
  if (companyIds.length === 0) return [];
  const rows = await getDb()
    .select(baseSelect)
    .from(campaigns)
    .innerJoin(companies, eq(campaigns.companyId, companies.id))
    .leftJoin(users, eq(campaigns.ownerId, users.id))
    .where(and(inArray(campaigns.companyId, companyIds), eq(campaigns.ownerId, ownerId)))
    .orderBy(desc(campaigns.createdAt));
  return rows.map(toJoined);
}

export async function findCompanyIdById(id: string): Promise<string | undefined> {
  const [row] = await getDb().select({ companyId: campaigns.companyId }).from(campaigns).where(eq(campaigns.id, id)).limit(1);
  return row?.companyId;
}

/** Looks up multiple campaigns by id at once — used by the Manager-creation
 * assignment flow to validate every selected campaign id in a single round
 * trip (confirming each one actually belongs to the company the new Manager
 * is being created for) before any write happens. Returns fewer rows than
 * requested ids if some ids don't exist — the caller must check the count,
 * never assume a 1:1 match. */
export async function findManyByIds(ids: string[]): Promise<Campaign[]> {
  if (ids.length === 0) return [];
  return getDb().select().from(campaigns).where(inArray(campaigns.id, ids));
}

/** Same as findManyByIds, but runs inside an existing transaction — used by
 * the Manager-creation flow so the "do these campaigns really belong to this
 * company" check and the ownerId writes that follow are part of the same
 * atomic transaction as the new user row itself. */
export async function findManyByIdsInTx(tx: ReturnType<typeof getDb>, ids: string[]): Promise<Campaign[]> {
  if (ids.length === 0) return [];
  return tx.select().from(campaigns).where(inArray(campaigns.id, ids));
}

export async function findOwnerIdById(id: string): Promise<string | null | undefined> {
  const [row] = await getDb().select({ ownerId: campaigns.ownerId }).from(campaigns).where(eq(campaigns.id, id)).limit(1);
  return row?.ownerId;
}

export async function create(data: NewCampaign): Promise<Campaign> {
  const [row] = await getDb().insert(campaigns).values(data).returning();
  return row;
}

export async function updateStatus(id: string, status: string): Promise<Campaign> {
  const [row] = await getDb().update(campaigns).set({ status }).where(eq(campaigns.id, id)).returning();
  return row;
}

/** Reassigns the campaign's manager (ownerId) — the only field this touches.
 * Never cascades to campaign_contacts/contacts/activities: historical lead
 * assignments stay exactly as they were, by construction (no other table is
 * written here). */
export async function updateOwner(id: string, ownerId: string | null): Promise<Campaign> {
  const [row] = await getDb().update(campaigns).set({ ownerId }).where(eq(campaigns.id, id)).returning();
  return row;
}

/** Same as updateOwner, but runs inside an existing transaction — used by the
 * Manager-creation flow so every selected campaign's ownerId write commits or
 * rolls back together with the new user row. */
export async function updateOwnerInTx(tx: ReturnType<typeof getDb>, id: string, ownerId: string | null): Promise<Campaign> {
  const [row] = await tx.update(campaigns).set({ ownerId }).where(eq(campaigns.id, id)).returning();
  return row;
}
