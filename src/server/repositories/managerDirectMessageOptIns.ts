import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { managerDirectMessageOptIns } from "@/db/schema";

export type ManagerDirectMessageOptIn = typeof managerDirectMessageOptIns.$inferSelect;

export async function isOptedIn(managerUserId: string, companyId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: managerDirectMessageOptIns.id })
    .from(managerDirectMessageOptIns)
    .where(and(eq(managerDirectMessageOptIns.managerUserId, managerUserId), eq(managerDirectMessageOptIns.companyId, companyId)))
    .limit(1);
  return !!row;
}

/** Idempotent — opting in twice is a safe no-op (onConflictDoNothing on the
 * unique (managerUserId, companyId) pair), same convention as
 * accessRepo.grantCompanyAccess. */
export async function optIn(managerUserId: string, companyId: string, createdBy: string): Promise<void> {
  await getDb()
    .insert(managerDirectMessageOptIns)
    .values({ managerUserId, companyId, createdBy })
    .onConflictDoNothing();
}

/** Same as optIn, but runs inside an existing transaction — used by the
 * Manager-creation flow so the opt-in row commits or rolls back together
 * with the new user row, same pattern as the Manager Campaign Assignment /
 * Meta Ads Campaign Assignment *InTx repo functions. */
export async function optInInTx(tx: ReturnType<typeof getDb>, managerUserId: string, companyId: string, createdBy: string): Promise<void> {
  await tx.insert(managerDirectMessageOptIns).values({ managerUserId, companyId, createdBy }).onConflictDoNothing();
}

export async function optOut(managerUserId: string, companyId: string): Promise<void> {
  await getDb()
    .delete(managerDirectMessageOptIns)
    .where(and(eq(managerDirectMessageOptIns.managerUserId, managerUserId), eq(managerDirectMessageOptIns.companyId, companyId)));
}

/** Cleans up every opt-in row for this user across every company — used
 * when a user stops being a CALL_CENTER_LEAD (role change), same convention
 * as managerAgentAssignmentsRepo.removeAllAssignmentsForManager: this row
 * only means anything while the user still holds that role. */
export async function removeAllForManager(managerUserId: string): Promise<void> {
  await getDb().delete(managerDirectMessageOptIns).where(eq(managerDirectMessageOptIns.managerUserId, managerUserId));
}
