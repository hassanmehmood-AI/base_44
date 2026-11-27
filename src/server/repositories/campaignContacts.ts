import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { campaignContacts, campaigns, contacts, pipelineStages, users } from "@/db/schema";

export type CampaignContact = typeof campaignContacts.$inferSelect;
export type CampaignMemberRow = {
  id: string;
  campaignId: string;
  contactId: string;
  addedAt: Date;
  contactName: string;
  phone: string | null;
  email: string | null;
  stageKey: string;
  assignedUserId: string | null;
  assignedUserName: string | null;
  lastContactAt: Date | null;
};

export async function findByCampaignId(campaignId: string): Promise<CampaignMemberRow[]> {
  const rows = await getDb()
    .select({
      id: campaignContacts.id,
      campaignId: campaignContacts.campaignId,
      contactId: campaignContacts.contactId,
      addedAt: campaignContacts.createdAt,
      contactName: contacts.name,
      phone: contacts.phone,
      email: contacts.email,
      stageKey: pipelineStages.key,
      assignedUserId: contacts.assignedUserId,
      assignedUserName: users.fullName,
      lastContactAt: contacts.lastContactAt,
    })
    .from(campaignContacts)
    .innerJoin(contacts, eq(campaignContacts.contactId, contacts.id))
    .innerJoin(pipelineStages, eq(contacts.pipelineStageId, pipelineStages.id))
    .leftJoin(users, eq(contacts.assignedUserId, users.id))
    .where(eq(campaignContacts.campaignId, campaignId))
    .orderBy(desc(campaignContacts.createdAt));
  return rows;
}

/** Idempotent — relies on the campaign_contacts_campaign_contact_idx unique
 * index so importing the same CSV twice (or a contact already in the
 * campaign) doesn't create duplicate membership rows. */
export async function addMany(campaignId: string, contactIds: string[]): Promise<void> {
  if (contactIds.length === 0) return;
  await getDb()
    .insert(campaignContacts)
    .values(contactIds.map((contactId) => ({ campaignId, contactId })))
    .onConflictDoNothing();
}

/** "Auto Assign Leads" eligible-lead pool — must be called inside the same
 * transaction as, and AFTER, campaignRoundRobinCursors.lockCursor() for
 * this campaignId: the cursor lock is what guarantees this read sees a
 * fresh, race-free snapshot (no other concurrent Auto Assign click for the
 * same campaign can be mid-flight when this runs). Never overwrites an
 * already-assigned lead by construction — only ever selects where
 * assignedUserId is null. */
export async function findUnassignedContactIdsInTx(tx: ReturnType<typeof getDb>, campaignId: string): Promise<string[]> {
  const rows = await tx
    .select({ contactId: campaignContacts.contactId })
    .from(campaignContacts)
    .innerJoin(contacts, eq(campaignContacts.contactId, contacts.id))
    .where(and(eq(campaignContacts.campaignId, campaignId), isNull(contacts.assignedUserId)));
  return rows.map((r) => r.contactId);
}

/** This contact's campaign-owning Manager, if the contact is linked to a
 * campaign at all — used by WhatsApp's automatic contact matching to route
 * an existing campaign lead's conversation to the SAME Manager the lead
 * already belongs to, preserving campaign-based team isolation. A contact
 * can only ever be linked into campaign_contacts once (confirmed: addMany's
 * one caller, importCampaignMembers, only ever passes freshly-created
 * contact ids — see Manager Campaign Assignment's own investigation), so
 * this never needs to pick "which campaign" among several. Returns
 * undefined for a contact with no campaign link, or one whose campaign has
 * no owner (ownerId null) — both treated identically by the caller
 * ("nothing confident to route to"). */
export async function findCampaignOwnerIdByContactId(contactId: string): Promise<string | null | undefined> {
  const [row] = await getDb()
    .select({ ownerId: campaigns.ownerId })
    .from(campaignContacts)
    .innerJoin(campaigns, eq(campaigns.id, campaignContacts.campaignId))
    .where(eq(campaignContacts.contactId, contactId))
    .limit(1);
  return row?.ownerId;
}

export async function findContactIdsByCampaignId(campaignId: string): Promise<string[]> {
  const rows = await getDb()
    .select({ contactId: campaignContacts.contactId })
    .from(campaignContacts)
    .where(eq(campaignContacts.campaignId, campaignId));
  return rows.map((r) => r.contactId);
}

export async function countMembersByCampaignIds(campaignIds: string[]): Promise<Map<string, number>> {
  if (campaignIds.length === 0) return new Map();
  const rows = await getDb()
    .select({ campaignId: campaignContacts.campaignId })
    .from(campaignContacts)
    .where(inArray(campaignContacts.campaignId, campaignIds));
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.campaignId, (counts.get(r.campaignId) ?? 0) + 1);
  return counts;
}
