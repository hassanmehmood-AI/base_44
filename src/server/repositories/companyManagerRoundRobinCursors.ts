import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { companyManagerRoundRobinCursors } from "@/db/schema";

/** Same shape as roundRobinCursors.ts (Agent pool) and
 * campaignRoundRobinCursors.ts (per-campaign Agent pool) — a THIRD,
 * independent cursor for the Manager pool. Ensures a cursor row exists, then
 * locks it with SELECT ... FOR UPDATE. Must be called inside the same
 * transaction that will later call setLastAssigned() AND that reads which
 * conversations currently need assignment — the lock is what makes two
 * concurrent conversions for the same company serialize instead of racing
 * onto the same rotation slot. */
export async function lockCursor(tx: ReturnType<typeof getDb>, companyId: string): Promise<{ lastAssignedManagerId: string | null }> {
  await tx.insert(companyManagerRoundRobinCursors).values({ companyId }).onConflictDoNothing();
  const [row] = await tx
    .select({ lastAssignedManagerId: companyManagerRoundRobinCursors.lastAssignedManagerId })
    .from(companyManagerRoundRobinCursors)
    .where(eq(companyManagerRoundRobinCursors.companyId, companyId))
    .for("update");
  return { lastAssignedManagerId: row?.lastAssignedManagerId ?? null };
}

export async function setLastAssigned(tx: ReturnType<typeof getDb>, companyId: string, managerId: string): Promise<void> {
  await tx
    .update(companyManagerRoundRobinCursors)
    .set({ lastAssignedManagerId: managerId, updatedAt: new Date() })
    .where(eq(companyManagerRoundRobinCursors.companyId, companyId));
}
