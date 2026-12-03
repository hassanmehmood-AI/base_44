import { and, asc, eq, inArray, isNull, type SQL } from "drizzle-orm";
import { getDb } from "@/db";
import { zadarmaExtensionEvents, zadarmaExtensions } from "@/db/schema";

export type ZadarmaExtension = typeof zadarmaExtensions.$inferSelect;
export type ZadarmaExtensionEvent = typeof zadarmaExtensionEvents.$inferSelect;

export type ZadarmaExtensionEventAction =
  | "ACTIVATED"
  | "LINKED_EXISTING"
  | "REASSIGNED"
  | "REVOKED"
  | "REACTIVATED"
  | "UNASSIGNED"
  | "ASSIGNED";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

type ExtensionState = Pick<ZadarmaExtension, "id" | "sipExtension" | "status" | "userId" | "companyId">;

async function insertEvent(
  tx: Tx,
  input: { action: ZadarmaExtensionEventAction; before: ExtensionState | null; after: ExtensionState; actorUserId: string | null }
): Promise<void> {
  await tx.insert(zadarmaExtensionEvents).values({
    extensionId: input.after.id,
    sipExtension: input.after.sipExtension ?? input.before?.sipExtension ?? null,
    action: input.action,
    fromStatus: input.before?.status ?? null,
    toStatus: input.after.status,
    fromUserId: input.before?.userId ?? null,
    toUserId: input.after.userId,
    fromCompanyId: input.before?.companyId ?? null,
    toCompanyId: input.after.companyId,
    actorUserId: input.actorUserId,
  });
}

/** The single write path for every audited state change of an existing
 * extension row. In ONE transaction:
 *   1. lock the row (SELECT … FOR UPDATE) — concurrent transitions on the
 *      same extension are serialized, never interleaved;
 *   2. apply the UPDATE guarded by `guard` (the expected current status /
 *      company / agent) — if the row no longer matches, nothing is written
 *      and `undefined` is returned, so a stale screen or a lost race can never
 *      act on a row that changed underneath it;
 *   3. append the audit event describing exactly before → after.
 * Any error (including a unique-index violation from the UPDATE) rolls back
 * both the update and the event. */
async function transition(input: {
  id: string;
  guard: SQL | undefined;
  set: Partial<typeof zadarmaExtensions.$inferInsert>;
  action: ZadarmaExtensionEventAction;
  actorUserId: string | null;
}): Promise<ZadarmaExtension | undefined> {
  return getDb().transaction(async (tx) => {
    const [before] = await tx.select().from(zadarmaExtensions).where(eq(zadarmaExtensions.id, input.id)).for("update");
    if (!before) return undefined;
    const [after] = await tx
      .update(zadarmaExtensions)
      .set({ ...input.set, updatedAt: new Date() })
      .where(input.guard ? and(eq(zadarmaExtensions.id, input.id), input.guard) : eq(zadarmaExtensions.id, input.id))
      .returning();
    if (!after) return undefined;
    await insertEvent(tx, { action: input.action, before, after, actorUserId: input.actorUserId });
    return after;
  });
}

export async function findById(id: string): Promise<ZadarmaExtension | undefined> {
  const [row] = await getDb().select().from(zadarmaExtensions).where(eq(zadarmaExtensions.id, id)).limit(1);
  return row;
}

/** The agent's current PENDING-or-ACTIVE extension, if any — what
 * createExtensionForAgent's duplicate guard checks against before ever
 * calling Zadarma. A user can have older FAILED/REVOKED rows too; those are
 * never considered here. */
export async function findActiveOrPendingByUserId(userId: string): Promise<ZadarmaExtension | undefined> {
  const [row] = await getDb()
    .select()
    .from(zadarmaExtensions)
    .where(and(eq(zadarmaExtensions.userId, userId), inArray(zadarmaExtensions.status, ["PENDING", "ACTIVE"])))
    .limit(1);
  return row;
}

/** The one extension an agent can actually use for browser calling right
 * now — strictly ACTIVE only (unlike findActiveOrPendingByUserId's broader
 * PENDING-or-ACTIVE check used by the duplicate-creation guard). Used by
 * zadarmaWebrtcAuth.ts before ever minting a WebRTC key: no ACTIVE row,
 * no key, full stop — never falls back to a PENDING/FAILED one. */
export async function findActiveByUserId(userId: string): Promise<ZadarmaExtension | undefined> {
  const [row] = await getDb()
    .select()
    .from(zadarmaExtensions)
    .where(and(eq(zadarmaExtensions.userId, userId), eq(zadarmaExtensions.status, "ACTIVE")))
    .limit(1);
  return row;
}

/** Looks up a real SIP extension number against every row this CRM has
 * ever tracked (any status) — used by "Add Existing SIP" to give a clear
 * "already linked to X" message instead of a raw unique-violation. The
 * real guarantee is still the global unique index on sipExtension; this is
 * only a friendlier pre-check. */
export async function findBySipExtension(sipExtension: string): Promise<ZadarmaExtension | undefined> {
  const [row] = await getDb().select().from(zadarmaExtensions).where(eq(zadarmaExtensions.sipExtension, sipExtension)).limit(1);
  return row;
}

export async function findByCompanyIds(companyIds: string[]): Promise<ZadarmaExtension[]> {
  if (companyIds.length === 0) return [];
  return getDb().select().from(zadarmaExtensions).where(inArray(zadarmaExtensions.companyId, companyIds));
}

/** Every extension this CRM has ever attempted to provision, for the
 * management table — including FAILED/REVOKED/UNASSIGNED, not just ACTIVE. */
export async function findAll(): Promise<ZadarmaExtension[]> {
  return getDb().select().from(zadarmaExtensions);
}

/** Full assignment history of one extension, oldest first — read-only. */
export async function findEventsByExtensionId(extensionId: string): Promise<ZadarmaExtensionEvent[]> {
  return getDb()
    .select()
    .from(zadarmaExtensionEvents)
    .where(eq(zadarmaExtensionEvents.extensionId, extensionId))
    .orderBy(asc(zadarmaExtensionEvents.createdAt));
}

/** The duplicate-creation guard: INSERT a PENDING placeholder BEFORE any
 * Zadarma call is made. The partial unique index on zadarma_extensions
 * (userId WHERE status IN ('PENDING','ACTIVE')) — see db/schema.ts — means a
 * double-click, a retried slow request, or two Superusers provisioning for
 * the same agent at once can only ever have ONE of those attempts succeed
 * here. Every other caller gets a unique-violation and must treat it as "an
 * extension for this agent already exists or is being created," never
 * proceed to call Zadarma's create/ endpoint. Mirrors
 * zadarmaNumbersRepo.insertPending exactly. (Not audited: a PENDING
 * placeholder isn't an assignment yet — ACTIVATED is recorded when it
 * becomes one, in markActive.) */
export async function insertPending(input: { companyId: string; userId: string; createdBy: string }): Promise<ZadarmaExtension> {
  const [row] = await getDb()
    .insert(zadarmaExtensions)
    .values({
      companyId: input.companyId,
      userId: input.userId,
      createdBy: input.createdBy,
      status: "PENDING",
    })
    .returning();
  return row;
}

/** "Add Existing SIP" — inserts directly as ACTIVE, no PENDING step, since
 * there's no creation call to wait on (the extension already exists on
 * Zadarma; this only ever records it). Caller ID is stored exactly as
 * Zadarma reported it at verification time — never forced to match the
 * target company, same "never silently modify" rule as everywhere else in
 * this feature. The global unique index on sipExtension and the partial
 * unique index on (userId WHERE status IN PENDING/ACTIVE) apply to this
 * insert exactly as they do to insertPending — a duplicate here surfaces
 * as the same unique-violation the service layer already knows to catch.
 * The insert and its LINKED_EXISTING audit event share one transaction. */
export async function insertExisting(input: {
  companyId: string;
  userId: string;
  sipExtension: string;
  sipPasswordEncrypted: string;
  callerIdNumber: string | null;
  createdBy: string;
}): Promise<ZadarmaExtension> {
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .insert(zadarmaExtensions)
      .values({
        companyId: input.companyId,
        userId: input.userId,
        sipExtension: input.sipExtension,
        sipPasswordEncrypted: input.sipPasswordEncrypted,
        callerIdNumber: input.callerIdNumber,
        createdBy: input.createdBy,
        status: "ACTIVE",
      })
      .returning();
    await insertEvent(tx, { action: "LINKED_EXISTING", before: null, after: row, actorUserId: input.createdBy });
    return row;
  });
}

export async function markActive(
  id: string,
  data: { sipExtension: string; sipPasswordEncrypted: string | null; callerIdNumber: string | null },
  actorUserId: string | null
): Promise<ZadarmaExtension | undefined> {
  return transition({
    id,
    guard: undefined,
    set: { ...data, status: "ACTIVE", lastError: null },
    action: "ACTIVATED",
    actorUserId,
  });
}

export async function markFailed(id: string, status: "FAILED" | "FAILED_NEEDS_MANUAL_CHECK", lastError: string): Promise<void> {
  await getDb()
    .update(zadarmaExtensions)
    .set({ status, lastError, updatedAt: new Date() })
    .where(eq(zadarmaExtensions.id, id));
}

/** Atomically claims a FAILED (never FAILED_NEEDS_MANUAL_CHECK) row for a
 * retry attempt, flipping it back to PENDING in the same statement — same
 * race-closer as zadarmaNumbersRepo.claimForRetry. */
export async function claimForRetry(id: string): Promise<ZadarmaExtension | undefined> {
  const [row] = await getDb()
    .update(zadarmaExtensions)
    .set({ status: "PENDING", updatedAt: new Date() })
    .where(and(eq(zadarmaExtensions.id, id), eq(zadarmaExtensions.status, "FAILED")))
    .returning();
  return row;
}

/** A Superuser confirming (outside this app, via Zadarma's own dashboard)
 * that an ambiguous create failure did NOT actually provision an extension
 * — only this moves FAILED_NEEDS_MANUAL_CHECK back to a normal FAILED that
 * claimForRetry can then pick up. Never automatic. */
export async function acknowledgeManualCheck(id: string): Promise<ZadarmaExtension | undefined> {
  const [row] = await getDb()
    .update(zadarmaExtensions)
    .set({ status: "FAILED", updatedAt: new Date() })
    .where(and(eq(zadarmaExtensions.id, id), eq(zadarmaExtensions.status, "FAILED_NEEDS_MANUAL_CHECK")))
    .returning();
  return row;
}

/** Reassigns an ACTIVE extension to a different agent/company — pure
 * CRM-side bookkeeping. The caller (service layer) is responsible for also
 * updating the real Caller ID via Zadarma's API when the company changes;
 * this function only ever updates our own row (plus its audit event). */
export async function reassign(
  id: string,
  companyId: string,
  userId: string,
  callerIdNumber: string | null,
  actorUserId: string | null
): Promise<ZadarmaExtension | undefined> {
  return transition({
    id,
    guard: eq(zadarmaExtensions.status, "ACTIVE"),
    set: { companyId, userId, callerIdNumber },
    action: "REASSIGNED",
    actorUserId,
  });
}

/** Restores a REVOKED row to ACTIVE in place — same id, same sipExtension/
 * sipPasswordEncrypted/createdAt/createdBy, nothing about its history
 * touched or deleted. Guarded on `status = 'REVOKED'`, same race-closer as
 * claimForRetry above: a double-click, or two Superusers reactivating the
 * same row at once, can only ever have one succeed — the loser gets
 * `undefined` back, never a corrupted state. `callerIdNumber` is always the
 * service layer's freshly re-verified value (confirmed to match the
 * company's current active number before this is ever called) — never the
 * old, possibly-stale stored value. */
export async function reactivate(id: string, callerIdNumber: string, actorUserId: string | null): Promise<ZadarmaExtension | undefined> {
  return transition({
    id,
    guard: eq(zadarmaExtensions.status, "REVOKED"),
    set: { status: "ACTIVE", callerIdNumber, lastError: null },
    action: "REACTIVATED",
    actorUserId,
  });
}

export async function markRevoked(id: string, actorUserId: string | null): Promise<ZadarmaExtension | undefined> {
  return transition({
    id,
    guard: eq(zadarmaExtensions.status, "ACTIVE"),
    set: { status: "REVOKED", callerIdNumber: null },
    action: "REVOKED",
    actorUserId,
  });
}

/** "Delete SIP" — detaches the agent from an ACTIVE or REVOKED extension
 * WITHOUT deleting the row: status → UNASSIGNED, user_id → NULL. Everything
 * else (sipExtension, sipPasswordEncrypted, callerIdNumber, companyId,
 * createdBy/createdAt) is left exactly as it was. CRM-only — no Zadarma call
 * is made anywhere on this path.
 *
 * The guard requires the row to STILL be in the exact status, company and
 * agent the Superuser confirmed in the UI. If a concurrent reassign,
 * revoke, reactivate or another unassign changed any of those first, this
 * writes nothing and returns `undefined` — it can never detach a different
 * agent, or act on an extension that has since moved to another company. */
export async function unassign(
  id: string,
  expected: { status: "ACTIVE" | "REVOKED"; companyId: string; userId: string },
  actorUserId: string
): Promise<ZadarmaExtension | undefined> {
  return transition({
    id,
    guard: and(
      eq(zadarmaExtensions.status, expected.status),
      eq(zadarmaExtensions.companyId, expected.companyId),
      eq(zadarmaExtensions.userId, expected.userId)
    ),
    set: { status: "UNASSIGNED", userId: null },
    action: "UNASSIGNED",
    actorUserId,
  });
}

/** Gives an UNASSIGNED extension to a new agent of the SAME company it
 * already belongs to — status → ACTIVE. Guarded on status = UNASSIGNED,
 * user_id IS NULL and company_id = the expected company, so two Superusers
 * assigning the same extension at once can only ever have one succeed, and
 * an extension can never be pulled into another company through this path.
 * The partial unique index (one PENDING/ACTIVE extension per agent) still
 * applies: if the agent got another extension in the meantime, the UPDATE
 * raises a unique violation and the whole transaction is rolled back.
 * `callerIdNumber` is the service layer's freshly verified value from
 * Zadarma (read-only) — nothing is written to Zadarma here. */
export async function assignUnassigned(
  id: string,
  input: { companyId: string; userId: string; callerIdNumber: string },
  actorUserId: string
): Promise<ZadarmaExtension | undefined> {
  return transition({
    id,
    guard: and(eq(zadarmaExtensions.status, "UNASSIGNED"), isNull(zadarmaExtensions.userId), eq(zadarmaExtensions.companyId, input.companyId)),
    set: { status: "ACTIVE", userId: input.userId, callerIdNumber: input.callerIdNumber, lastError: null },
    action: "ASSIGNED",
    actorUserId,
  });
}
