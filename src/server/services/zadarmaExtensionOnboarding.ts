import * as companiesRepo from "@/server/repositories/companies";
import * as usersRepo from "@/server/repositories/users";
import * as zadarmaExtensionsRepo from "@/server/repositories/zadarmaExtensions";
import type { ZadarmaExtension } from "@/server/repositories/zadarmaExtensions";
import * as zadarmaNumbersRepo from "@/server/repositories/zadarmaNumbers";
import * as zadarmaProvider from "@/server/integrations/zadarma";
import { requireSession, UnauthorizedError } from "@/server/services/authorization";
import { ProviderNotConfiguredError } from "@/server/integrations/errors";
import * as zadarmaSecretBox from "@/server/crypto/zadarmaSecretBox";
import { phonesMatch } from "@/server/services/zadarmaCallEvents";

/** SIP/PBX extension management — the in-CRM replacement for manually
 * creating/assigning extensions in Zadarma's own dashboard. Structurally
 * mirrors zadarmaNumberOnboarding.ts (same PENDING-first/unique-index/
 * state-machine design, same typed-error classification), because
 * POST /v1/pbx/internal/create/ is the same kind of paid, non-idempotent
 * call as order/ for numbers.
 *
 * Every real write (create / set-caller-id / delete-caller-id) runs through
 * zadarma.ts's functions, each of which refuses to touch the network unless
 * ZADARMA_LIVE_PBX_PROVISIONING="true" (see zadarma.ts's
 * assertLivePbxProvisioningEnabled). That gate is off by default — this
 * service calls the REAL functions either way, it never has a separate
 * "mock mode" of its own. With the gate off, createExtensionForAgent still
 * inserts a PENDING row, still calls the real createPbxExtension(), and
 * that real call throws ZadarmaProvisioningDisabledError before any network
 * request is built — which this service surfaces as a clear
 * "provisioning_disabled" result, then marks the row FAILED (a clean,
 * understood, safely-retryable rejection, never ambiguous) rather than
 * leaving a dangling PENDING row. */

async function assertSuperuser() {
  const session = await requireSession();
  if (session.user.roleKey !== "SUPERUSER") {
    throw new UnauthorizedError("Only Superusers can manage Zadarma SIP extensions.");
  }
  return session;
}

/** drizzle-orm (0.44+) wraps every driver error in a DrizzleQueryError whose
 * own message embeds the full SQL text AND its bound parameters, with the
 * original Postgres error on `.cause`. So the 23505 code must be looked for
 * on the cause too — checking only the top-level error missed every real
 * unique violation, letting it fall through as a raw error whose message
 * (query + params) could reach the UI. Exported for direct testing. */
export function isUniqueViolation(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur && typeof cur === "object" && depth < 5; cur = (cur as { cause?: unknown }).cause, depth++) {
    if ((cur as { code?: string }).code === "23505") return true;
  }
  return false;
}

/** Same classification as zadarmaNumberOnboarding.ts's isAmbiguousFailure:
 * a clean, understood rejection FROM Zadarma (auth/rate-limit/API error, or
 * our own provisioning-disabled gate) means Zadarma never actually ran the
 * request — safely retryable (FAILED). Only a genuine network-level
 * failure, where no real response ever arrived, is ambiguous
 * (FAILED_NEEDS_MANUAL_CHECK) — exported so tests can exercise it directly,
 * same idiom as whapiOnboarding.test.ts / zadarmaNumberOnboarding.ts. */
export function isAmbiguousFailure(e: unknown): boolean {
  if (e instanceof zadarmaProvider.ZadarmaProvisioningDisabledError) return false;
  if (e instanceof zadarmaProvider.ZadarmaAuthError) return false;
  if (e instanceof zadarmaProvider.ZadarmaRateLimitError) return false;
  if (e instanceof zadarmaProvider.ZadarmaApiError) return false;
  return true;
}

export type ZadarmaExtensionErrorReason =
  | "not_configured"
  | "unauthorized"
  | "provisioning_disabled"
  | "auth"
  | "rate_limit"
  | "network"
  | "error";

export function classifyError(e: unknown): { reason: ZadarmaExtensionErrorReason; message: string } {
  if (e instanceof ProviderNotConfiguredError) return { reason: "not_configured", message: e.message };
  if (e instanceof UnauthorizedError) return { reason: "unauthorized", message: "Only Superusers can manage Zadarma SIP extensions." };
  if (e instanceof zadarmaProvider.ZadarmaProvisioningDisabledError) return { reason: "provisioning_disabled", message: e.message };
  if (e instanceof zadarmaProvider.ZadarmaAuthError) return { reason: "auth", message: e.message };
  if (e instanceof zadarmaProvider.ZadarmaRateLimitError) return { reason: "rate_limit", message: e.message };
  if (e instanceof zadarmaProvider.ZadarmaNetworkError) return { reason: "network", message: e.message };
  // A drizzle query error's message embeds the SQL text and its bound
  // parameters (which can include the encrypted SIP password) — never
  // surface it; log it server-side instead.
  if (e instanceof Error && e.message.startsWith("Failed query:")) {
    console.error("[zadarma extensions] database error:", e);
    return { reason: "error", message: "Unexpected database error — nothing was changed. Please refresh and try again." };
  }
  if (e instanceof Error) return { reason: "error", message: e.message };
  return { reason: "error", message: "Unknown error." };
}

// ---------------------------------------------------------------------------
// Read-only — safe to call freely, no cost.
// ---------------------------------------------------------------------------

export type ExtensionLimitCheck = {
  liveProvisioningEnabled: boolean;
  existingExtensionCount: number;
  existingExtensionNumbers: number[];
};

/** Pre-flight check shown to the Superuser BEFORE the create button is even
 * enabled (requirement #10/#11). Calls the real, free, read-only
 * listPbxExtensions() — this is the live count, not a guess. Zadarma
 * documents a free-plan allowance (commonly 5) but exposes no "limit
 * remaining" field, so this deliberately shows the live count and lets the
 * Superuser judge against their own known plan tier rather than asserting a
 * number this code can't actually confirm. */
export async function checkExtensionLimits(): Promise<ExtensionLimitCheck> {
  await assertSuperuser();
  if (!zadarmaProvider.isZadarmaConfigured()) {
    return { liveProvisioningEnabled: false, existingExtensionCount: 0, existingExtensionNumbers: [] };
  }
  const { numbers } = await zadarmaProvider.listPbxExtensions();
  return {
    liveProvisioningEnabled: zadarmaProvider.isLivePbxProvisioningEnabled(),
    existingExtensionCount: numbers.length,
    existingExtensionNumbers: numbers,
  };
}

export async function listExtensions(): Promise<ZadarmaExtension[]> {
  await assertSuperuser();
  return zadarmaExtensionsRepo.findAll();
}

/** DB-only status per company, for the Configuración management table —
 * same role as zadarmaNumberOnboarding's getProvisioningStatusForCompanies. */
export async function getExtensionsForCompanies(companyIds: string[]): Promise<ZadarmaExtension[]> {
  await assertSuperuser();
  return zadarmaExtensionsRepo.findByCompanyIds(companyIds);
}

/** The agent picker's data source — reuses the exact same "active,
 * non-Superuser users with access to this company" list already used
 * elsewhere in the app (assignment dropdowns), so the UI never shows an
 * agent who doesn't actually belong to the selected company. */
export async function getAssignableAgents(companyId: string) {
  await assertSuperuser();
  return usersRepo.findAssignableForCompany(companyId);
}

/** Best-effort extraction of a Caller ID from getPbxExtensionInfo()'s
 * response — its exact field names are NOT confirmed live (see zadarma.ts's
 * ZadarmaPbxExtensionInfo comment), so this tries the handful of plausible
 * names Zadarma's docs/API reference suggest and returns null rather than
 * fabricating one if none of them are present. Exported only so tests can
 * exercise it directly, same idiom as this file's classifyError. */
export function extractCallerId(info: zadarmaProvider.ZadarmaPbxExtensionInfo): string | null {
  for (const key of ["caller_id", "callerid", "callerId", "caller_id_number"]) {
    const value = info[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Write — real provisioning, gated by zadarma.ts's
// ZADARMA_LIVE_PBX_PROVISIONING (see this file's module comment).
// ---------------------------------------------------------------------------

export type ConnectExistingExtensionResult =
  | { ok: true; sipExtension: string; callerIdNumber: string | null; callerIdMismatch: boolean }
  | {
      ok: false;
      reason: "not_configured" | "already_linked" | "already_has_extension" | "not_found_on_account" | "no_number" | ZadarmaExtensionErrorReason;
      message: string;
    };

/** "Add Existing SIP" — Feature 1. Never calls any real write endpoint
 * (no create, no setExtensionCallerId, no password change): it only reads
 * (to verify) and writes to this CRM's own database. Caller ID is recorded
 * exactly as Zadarma reports it right now — never forced to match the
 * company, per the explicit "never silently modify a mismatched Caller ID"
 * instruction. A mismatch is surfaced in the result, not corrected. */
export async function connectExistingExtension(input: {
  companyId: string;
  userId: string;
  sipExtension: string;
  sipPassword: string;
}): Promise<ConnectExistingExtensionResult> {
  const session = await assertSuperuser();

  if (!zadarmaProvider.isZadarmaConfigured()) {
    return { ok: false, reason: "not_configured", message: "Zadarma is not configured yet (missing ZADARMA_API_KEY/ZADARMA_API_SECRET)." };
  }

  const company = await companiesRepo.findById(input.companyId);
  if (!company) throw new Error("Company not found.");

  // Defense in depth — same re-check as createExtensionForAgent, never
  // trusts that the client-side picker's own filtering was respected.
  const assignable = await usersRepo.findAssignableForCompany(input.companyId);
  if (!assignable.some((u) => u.id === input.userId)) {
    throw new UnauthorizedError("This user is not an assignable agent for the selected company.");
  }

  // Friendly pre-checks before touching the database — the real guarantee
  // is still the unique indexes below, these just give a clearer reason
  // than a raw unique-violation would.
  const alreadyLinked = await zadarmaExtensionsRepo.findBySipExtension(input.sipExtension);
  if (alreadyLinked) {
    const hint = alreadyLinked.status === "UNASSIGNED" ? " It is currently unassigned — use its Assign action instead of linking it again." : "";
    return { ok: false, reason: "already_linked", message: `Extension ${input.sipExtension} is already linked in this CRM (status: ${alreadyLinked.status}).${hint}` };
  }
  const agentExisting = await zadarmaExtensionsRepo.findActiveOrPendingByUserId(input.userId);
  if (agentExisting) {
    return { ok: false, reason: "already_has_extension", message: "This agent already has an extension in progress or active — one agent can only hold one." };
  }

  // Verify the extension genuinely exists on the real, connected Zadarma
  // account BEFORE ever saving anything — never trust a typed-in number.
  let verified: { numbers: number[] };
  try {
    verified = await zadarmaProvider.listPbxExtensions();
  } catch (e) {
    const { reason, message } = classifyError(e);
    return { ok: false, reason, message };
  }
  if (!verified.numbers.some((n) => String(n) === input.sipExtension)) {
    return { ok: false, reason: "not_found_on_account", message: `Extension ${input.sipExtension} was not found among this Zadarma account's real extensions.` };
  }

  // Best-effort: fetch its current info/Caller ID for display — a failure
  // here never blocks linking (the extension's existence is already
  // confirmed above via the list call), it just means the Caller ID shows
  // as unknown rather than a specific value.
  let callerIdNumber: string | null = null;
  try {
    const info = await zadarmaProvider.getPbxExtensionInfo(input.sipExtension);
    callerIdNumber = extractCallerId(info);
  } catch {
    callerIdNumber = null;
  }

  const activeNumber = await zadarmaNumbersRepo.findActiveByCompanyId(input.companyId);
  const callerIdMismatch = callerIdNumber !== null && callerIdNumber !== (activeNumber?.number ?? null);

  const sipPasswordEncrypted = zadarmaSecretBox.encryptSecret(input.sipPassword);

  try {
    const row = await zadarmaExtensionsRepo.insertExisting({
      companyId: input.companyId,
      userId: input.userId,
      sipExtension: input.sipExtension,
      sipPasswordEncrypted,
      callerIdNumber,
      createdBy: session.user.id,
    });
    return { ok: true, sipExtension: row.sipExtension as string, callerIdNumber, callerIdMismatch };
  } catch (e) {
    if (isUniqueViolation(e)) {
      return { ok: false, reason: "already_linked", message: "This extension or agent was linked by another request just now — no duplicate was created." };
    }
    throw e;
  }
}

export type CreateExtensionResult =
  | { ok: true; sipExtension: string }
  | {
      ok: false;
      reason: "not_configured" | "already_exists" | "provisioning_disabled" | "needs_manual_check" | "no_number" | "error";
      message: string;
    };

/** Performs the real create + Caller ID call for an already-claimed PENDING
 * row. Shared by createExtensionForAgent (a fresh row) and retryCreate (a
 * row reclaimed from FAILED) — mirrors zadarmaNumberOnboarding.ts's
 * provisionClaimedRow precisely. */
async function provisionClaimedRow(row: ZadarmaExtension, company: { id: string }, actorUserId: string): Promise<CreateExtensionResult> {
  const activeNumber = await zadarmaNumbersRepo.findActiveByCompanyId(company.id);
  if (!activeNumber?.number) {
    await zadarmaExtensionsRepo.markFailed(row.id, "FAILED", "This company has no active Zadarma number to assign as Caller ID yet.");
    return { ok: false, reason: "no_number", message: "This company has no active Zadarma number yet — buy/assign one before creating an extension for its agents." };
  }

  try {
    const created = await zadarmaProvider.createPbxExtension({ quantity: 1 });
    const extension = created[0];
    if (!extension?.number) {
      await zadarmaExtensionsRepo.markFailed(row.id, "FAILED_NEEDS_MANUAL_CHECK", "Zadarma's create response didn't clearly confirm a new extension number — check the Zadarma dashboard before retrying.");
      return { ok: false, reason: "needs_manual_check", message: "Zadarma's response didn't clearly confirm a new extension. Check the Zadarma dashboard before retrying — do not create again." };
    }

    await zadarmaProvider.setExtensionCallerId(extension.number, activeNumber.number);

    const sipPasswordEncrypted = extension.password ? zadarmaSecretBox.encryptSecret(extension.password) : null;
    await zadarmaExtensionsRepo.markActive(row.id, {
      sipExtension: extension.number,
      sipPasswordEncrypted,
      callerIdNumber: activeNumber.number,
    }, actorUserId);
    return { ok: true, sipExtension: extension.number };
  } catch (e) {
    const { reason, message } = classifyError(e);
    if (reason === "provisioning_disabled") {
      // A clean, understood refusal from our own gate — exactly what
      // isAmbiguousFailure(e) below would also conclude, spelled out here
      // for clarity: nothing was ever sent to Zadarma, so FAILED (safely
      // retryable once the gate is enabled), never FAILED_NEEDS_MANUAL_CHECK.
      await zadarmaExtensionsRepo.markFailed(row.id, "FAILED", message);
      return { ok: false, reason: "provisioning_disabled", message };
    }
    if (isAmbiguousFailure(e)) {
      await zadarmaExtensionsRepo.markFailed(row.id, "FAILED_NEEDS_MANUAL_CHECK", `Ambiguous failure (possibly created on Zadarma's side): ${message}`);
      return {
        ok: false,
        reason: "needs_manual_check",
        message: "Zadarma's response was inconclusive (timeout or network error) — it's unknown whether an extension was actually created. Check the Zadarma dashboard for an unexpected extension/charge before retrying.",
      };
    }
    await zadarmaExtensionsRepo.markFailed(row.id, "FAILED", message);
    return { ok: false, reason: "error", message };
  }
}

/** The one entry point that can trigger a real, potentially-chargeable
 * Zadarma write. Duplicate-creation guard: insertPending is attempted
 * FIRST, before any Zadarma call — the partial unique index on
 * zadarma_extensions (userId WHERE status IN ('PENDING','ACTIVE')) means a
 * double-click or two Superusers provisioning for the same agent at once
 * can only ever have one attempt win that insert. */
export async function createExtensionForAgent(input: { companyId: string; userId: string }): Promise<CreateExtensionResult> {
  const session = await assertSuperuser();

  if (!zadarmaProvider.isZadarmaConfigured()) {
    return { ok: false, reason: "not_configured", message: "Zadarma is not configured yet (missing ZADARMA_API_KEY/ZADARMA_API_SECRET)." };
  }

  const company = await companiesRepo.findById(input.companyId);
  if (!company) throw new Error("Company not found.");

  // Defense in depth: never trust that the agent picker's own filtering was
  // respected client-side — re-check server-side that this user actually
  // belongs to this company before creating anything for them.
  const assignable = await usersRepo.findAssignableForCompany(input.companyId);
  if (!assignable.some((u) => u.id === input.userId)) {
    throw new UnauthorizedError("This user is not an assignable agent for the selected company.");
  }

  let row: ZadarmaExtension;
  try {
    row = await zadarmaExtensionsRepo.insertPending({ companyId: input.companyId, userId: input.userId, createdBy: session.user.id });
  } catch (e) {
    if (isUniqueViolation(e)) {
      return { ok: false, reason: "already_exists", message: "This agent already has an extension in progress or active — no new one was created." };
    }
    throw e;
  }

  return provisionClaimedRow(row, company, session.user.id);
}

/** Manual retry for a create that previously failed cleanly (status FAILED,
 * never FAILED_NEEDS_MANUAL_CHECK — see confirmNoChargeOccurred). */
export async function retryCreateExtension(extensionRowId: string): Promise<CreateExtensionResult> {
  const session = await assertSuperuser();
  const row = await zadarmaExtensionsRepo.claimForRetry(extensionRowId);
  if (!row || !row.companyId) {
    return { ok: false, reason: "error", message: "No retryable extension found — it may already be active, still in progress, or waiting on a manual check." };
  }
  const company = await companiesRepo.findById(row.companyId);
  if (!company) {
    return { ok: false, reason: "error", message: "This extension's company no longer exists." };
  }
  return provisionClaimedRow(row, company, session.user.id);
}

/** The explicit, human action that unblocks retrying after an ambiguous
 * failure — a Superuser confirms (by checking Zadarma's own dashboard) that
 * no extension was actually created for this attempt. Never automatic. */
export async function confirmNoExtensionChargeOccurred(extensionRowId: string): Promise<{ ok: boolean; message: string }> {
  await assertSuperuser();
  const row = await zadarmaExtensionsRepo.acknowledgeManualCheck(extensionRowId);
  if (!row) {
    return { ok: false, message: "No extension creation awaiting manual confirmation was found." };
  }
  return { ok: true, message: "Acknowledged — this extension can now be retried." };
}

export type ReassignResult = { ok: true } | { ok: false; reason: ZadarmaExtensionErrorReason | "no_number"; message: string };

/** Moves an ACTIVE extension to a different agent/company, including
 * updating its real Caller ID to the new company's number. Requires its own
 * explicit Superuser confirmation at the UI layer before this is called —
 * see requirement #14. */
export async function reassignExtension(extensionRowId: string, newCompanyId: string, newUserId: string): Promise<ReassignResult> {
  const session = await assertSuperuser();

  const company = await companiesRepo.findById(newCompanyId);
  if (!company) throw new Error("Company not found.");
  const assignable = await usersRepo.findAssignableForCompany(newCompanyId);
  if (!assignable.some((u) => u.id === newUserId)) {
    throw new UnauthorizedError("This user is not an assignable agent for the selected company.");
  }

  const current = await zadarmaExtensionsRepo.findById(extensionRowId);
  if (!current || current.status !== "ACTIVE" || !current.sipExtension) {
    return { ok: false, reason: "error", message: "Extension not found, or it isn't an active provisioned extension." };
  }

  const activeNumber = await zadarmaNumbersRepo.findActiveByCompanyId(newCompanyId);
  if (!activeNumber?.number) {
    return { ok: false, reason: "no_number", message: "The destination company has no active Zadarma number yet." };
  }

  try {
    await zadarmaProvider.setExtensionCallerId(current.sipExtension, activeNumber.number);
  } catch (e) {
    const { reason, message } = classifyError(e);
    return { ok: false, reason, message };
  }

  const row = await zadarmaExtensionsRepo.reassign(extensionRowId, newCompanyId, newUserId, activeNumber.number, session.user.id);
  if (!row) return { ok: false, reason: "error", message: "Reassignment failed to save." };
  return { ok: true };
}

export type ReactivateExtensionReason =
  | "not_revoked"
  | "company_not_found"
  | "not_assignable"
  | "already_has_extension"
  | "not_found_on_account"
  | "caller_id_mismatch"
  | "caller_id_ambiguous"
  | "no_number"
  | ZadarmaExtensionErrorReason;

export type ReactivateExtensionResult =
  | { ok: true; sipExtension: string; callerIdNumber: string }
  | { ok: false; reason: ReactivateExtensionReason; message: string };

const AMBIGUOUS_CALLER_ID_VALUES = new Set(["external line", "unknown", "n/a", "none", ""]);

/** Requirement: Zadarma can report a Caller ID value that isn't a real,
 * comparable phone number at all — "External line" (observed terminology
 * for a non-DID-routed extension), "Unknown", or simply absent — and none
 * of those may ever be silently treated as "it matches," since that would
 * quietly re-enable browser calling under an unverified Caller ID. Exported
 * for direct testing, same idiom as extractCallerId above. */
export function isAmbiguousCallerId(value: string): boolean {
  return AMBIGUOUS_CALLER_ID_VALUES.has(value.trim().toLowerCase());
}

/** Pure decision for reactivateExtension below — given every fact already
 * resolved (the row's current status, whether the target agent already
 * holds a DIFFERENT active/pending extension, whether Zadarma's account
 * still lists this exact number, and what Caller ID Zadarma reports for it
 * right now versus the target company's own active number), decides
 * whether reactivation may proceed. Exported so every branch — including
 * the ambiguous-Caller-ID case — is directly unit-testable without a real
 * database or network call, same idiom as extractCallerId/classifyError
 * above. Never mutates anything; reactivateExtension is solely responsible
 * for the actual DB write once this returns `ok: true`. Order matters:
 * status is checked first so a non-revoked row is refused before any
 * Caller ID reasoning even runs. */
export function evaluateReactivation(input: {
  currentStatus: ZadarmaExtension["status"] | undefined;
  agentAlreadyHasExtension: boolean;
  existsOnZadarmaAccount: boolean;
  reportedCallerId: string | null;
  companyActiveNumber: string | null;
}): { ok: true } | { ok: false; reason: ReactivateExtensionReason; message: string } {
  if (input.currentStatus !== "REVOKED") {
    return { ok: false, reason: "not_revoked", message: "This extension isn't currently revoked — only a revoked extension can be reactivated." };
  }
  if (input.agentAlreadyHasExtension) {
    return { ok: false, reason: "already_has_extension", message: "This agent already has a different extension in progress or active — one agent can only hold one." };
  }
  if (!input.existsOnZadarmaAccount) {
    return {
      ok: false,
      reason: "not_found_on_account",
      message: "This extension was not found among this Zadarma account's real extensions — it may have been removed on Zadarma's side.",
    };
  }
  if (!input.companyActiveNumber) {
    return { ok: false, reason: "no_number", message: "This company has no active Zadarma number to verify the Caller ID against." };
  }
  // Ambiguous/absent BEFORE exact-match — an unclear value must never fall
  // through to the mismatch branch (which would at least name two real
  // numbers); it gets its own distinct, more honest reason instead.
  if (!input.reportedCallerId || isAmbiguousCallerId(input.reportedCallerId)) {
    return {
      ok: false,
      reason: "caller_id_ambiguous",
      message: `Zadarma reported an unclear Caller ID ("${input.reportedCallerId ?? "none"}") for this extension — reactivation requires a confirmed, unambiguous match with ${input.companyActiveNumber}. Verify manually in the Zadarma dashboard before retrying.`,
    };
  }
  // phonesMatch (not strict equality) — Zadarma reports a Caller ID with a
  // leading "+" while zadarma_numbers.number is stored without one (both
  // are the same real number); a naive !== comparison treats that as a
  // mismatch and refuses a reactivation that should actually succeed. This
  // is the same "may differ only by a leading +/spacing" normalization
  // zadarmaCallEvents.ts already uses for the identical problem elsewhere.
  if (!phonesMatch(input.reportedCallerId, input.companyActiveNumber)) {
    return {
      ok: false,
      reason: "caller_id_mismatch",
      message: `This extension's current Caller ID (${input.reportedCallerId}) doesn't match this company's active Zadarma number (${input.companyActiveNumber}) — reactivation refused rather than silently relinking under a different Caller ID.`,
    };
  }
  return { ok: true };
}

/** "Reactivate" — restores a previously REVOKED extension (one whose real
 * SIP number this CRM confirms still exists on the connected Zadarma
 * account) back to ACTIVE, reusing the exact same database row rather than
 * creating a new one. The SIP number's global unique index (see
 * schema.ts's zadarma_extensions_sip_idx) would reject a second row for the
 * same number regardless, by design — this is the supported path for "I
 * revoked this by mistake" or "this agent is back," never a workaround for
 * that index.
 *
 * Like connectExistingExtension, this NEVER calls a real write endpoint on
 * Zadarma — no create, no setExtensionCallerId, no deleteExtensionCallerId,
 * no password change. Only the confirmed read-only, free, never-gated
 * listPbxExtensions()/getPbxExtensionInfo() calls, plus this CRM's own
 * database. The row's stored sipPasswordEncrypted (from its original
 * creation) is left completely untouched — browser calling (getWebrtcKey)
 * never needs it, only the SIP login string.
 *
 * Unlike connectExistingExtension's best-effort Caller ID check (a mismatch
 * there is merely surfaced, never blocking), reactivation treats the
 * Caller ID check as a hard gate — see evaluateReactivation above. Browser
 * calling must never be silently re-enabled under an unverified Caller ID. */
export async function reactivateExtension(extensionRowId: string): Promise<ReactivateExtensionResult> {
  const session = await assertSuperuser();

  const current = await zadarmaExtensionsRepo.findById(extensionRowId);
  if (!current) {
    return { ok: false, reason: "not_revoked", message: "Extension not found." };
  }
  if (!zadarmaProvider.isZadarmaConfigured()) {
    return { ok: false, reason: "not_configured", message: "Zadarma is not configured yet (missing ZADARMA_API_KEY/ZADARMA_API_SECRET)." };
  }

  // Cheap, local checks first — never spend a real Zadarma API call on a
  // row that's refused for a reason already known from this CRM's own
  // database (same "cheap before expensive" discipline as
  // connectExistingExtension above). The exact same status check runs
  // again inside evaluateReactivation below for the real path, so it's
  // never bypassed — this is purely a short-circuit, not a second source
  // of truth for the decision itself.
  if (current.status !== "REVOKED" || !current.sipExtension || !current.companyId || !current.userId) {
    return {
      ok: false,
      reason: "not_revoked",
      message: "This extension isn't currently revoked, or it's missing required data — only a revoked extension with its original SIP number, company, and agent can be reactivated.",
    };
  }

  const company = await companiesRepo.findById(current.companyId);
  if (!company) {
    return { ok: false, reason: "company_not_found", message: "This extension's company no longer exists — reactivation refused." };
  }
  const assignable = await usersRepo.findAssignableForCompany(current.companyId);
  if (!assignable.some((u) => u.id === current.userId)) {
    return { ok: false, reason: "not_assignable", message: "The agent this extension was assigned to is no longer assignable to its company." };
  }

  // current.status is REVOKED (just confirmed above), so this can only
  // ever match a DIFFERENT row belonging to the same agent — never this one.
  const agentExisting = await zadarmaExtensionsRepo.findActiveOrPendingByUserId(current.userId);

  let verified: { numbers: number[] };
  try {
    verified = await zadarmaProvider.listPbxExtensions();
  } catch (e) {
    const { reason, message } = classifyError(e);
    return { ok: false, reason, message };
  }
  const existsOnZadarmaAccount = verified.numbers.some((n) => String(n) === current.sipExtension);

  let reportedCallerId: string | null = null;
  if (existsOnZadarmaAccount) {
    try {
      const info = await zadarmaProvider.getPbxExtensionInfo(current.sipExtension);
      reportedCallerId = extractCallerId(info);
    } catch (e) {
      const { reason, message } = classifyError(e);
      return { ok: false, reason, message };
    }
  }

  const activeNumber = await zadarmaNumbersRepo.findActiveByCompanyId(current.companyId);

  const decision = evaluateReactivation({
    currentStatus: current.status,
    agentAlreadyHasExtension: Boolean(agentExisting),
    existsOnZadarmaAccount,
    reportedCallerId,
    companyActiveNumber: activeNumber?.number ?? null,
  });
  if (!decision.ok) return decision;

  // decision.ok guarantees reportedCallerId is a real, non-ambiguous string
  // equal to companyActiveNumber — safe to persist as-is.
  try {
    const row = await zadarmaExtensionsRepo.reactivate(extensionRowId, reportedCallerId as string, session.user.id);
    if (!row) {
      return { ok: false, reason: "error", message: "Reactivation failed to save — the extension may no longer be revoked." };
    }
    return { ok: true, sipExtension: row.sipExtension as string, callerIdNumber: reportedCallerId as string };
  } catch (e) {
    if (isUniqueViolation(e)) {
      return { ok: false, reason: "already_has_extension", message: "This agent was given another extension by a different request just now — reactivation was not applied." };
    }
    throw e;
  }
}

export type RevokeResult = { ok: true } | { ok: false; reason: ZadarmaExtensionErrorReason; message: string };

/** Revokes an ACTIVE extension — see deleteExtensionCallerId's comment in
 * zadarma.ts for exactly what this can and can't do against the real
 * Zadarma account (there is no "delete extension" API; this clears its
 * Caller ID and marks it REVOKED here, which is what actually stops the CRM
 * from using it). Requires its own explicit Superuser confirmation at the
 * UI layer — see requirement #14. */
export async function revokeExtension(extensionRowId: string): Promise<RevokeResult> {
  const session = await assertSuperuser();
  const current = await zadarmaExtensionsRepo.findById(extensionRowId);
  if (!current || current.status !== "ACTIVE" || !current.sipExtension) {
    return { ok: false, reason: "error", message: "Extension not found, or it isn't an active provisioned extension." };
  }

  try {
    await zadarmaProvider.deleteExtensionCallerId(current.sipExtension);
  } catch (e) {
    const { reason, message } = classifyError(e);
    return { ok: false, reason, message };
  }

  const row = await zadarmaExtensionsRepo.markRevoked(extensionRowId, session.user.id);
  if (!row) return { ok: false, reason: "error", message: "Revoke failed to save." };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// "Delete SIP" (unassign) and "Assign" — CRM-only. Neither function ever
// calls a Zadarma WRITE endpoint: no Caller ID change, no password change, no
// routing change. assignUnassignedExtension only uses the read-only, free,
// never-gated listPbxExtensions()/getPbxExtensionInfo() calls to verify.
// ---------------------------------------------------------------------------

export type UnassignExtensionReason = "not_found" | "not_unassignable" | "stale" | "conflict" | ZadarmaExtensionErrorReason;
export type UnassignExtensionResult = { ok: true; sipExtension: string } | { ok: false; reason: UnassignExtensionReason; message: string };

/** Pure decision for unassignExtension — exported for direct testing.
 * `expected*` is what the Superuser saw (and confirmed) in the UI; any
 * difference from the row's current state means the screen is stale and the
 * action is refused rather than applied to something else. */
export function evaluateUnassign(input: {
  row: Pick<ZadarmaExtension, "status" | "companyId" | "userId" | "sipExtension"> | undefined;
  expectedCompanyId: string;
  expectedUserId: string;
}): { ok: true; status: "ACTIVE" | "REVOKED" } | { ok: false; reason: UnassignExtensionReason; message: string } {
  const { row } = input;
  if (!row) return { ok: false, reason: "not_found", message: "Extension not found." };
  if ((row.status !== "ACTIVE" && row.status !== "REVOKED") || !row.sipExtension) {
    return {
      ok: false,
      reason: "not_unassignable",
      message: `Only an active or revoked extension can be unassigned (this one is ${row.status}).`,
    };
  }
  if (!row.userId || !row.companyId) {
    return { ok: false, reason: "not_unassignable", message: "This extension has no agent assigned — nothing to unassign." };
  }
  if (row.companyId !== input.expectedCompanyId || row.userId !== input.expectedUserId) {
    return {
      ok: false,
      reason: "stale",
      message: "This extension's company or agent changed since this page was loaded — nothing was changed. Refresh and try again.",
    };
  }
  return { ok: true, status: row.status };
}

/** "Delete SIP" — removes the agent's SIP assignment in the CRM only.
 *
 * The row is never deleted: status → UNASSIGNED, user_id → NULL, and every
 * other field (SIP number, stored encrypted password, Caller ID, company,
 * creator) is kept. Historical calls/activities reference users and
 * companies directly, never this row, so they are untouched. One audit event
 * records who held it, who removed it, and when (in the same transaction).
 *
 * Effect on calling: zadarmaWebrtcAuth only mints keys for an ACTIVE row of
 * the requesting agent, so the agent can no longer START browser calling.
 * A WebRTC session or call already in progress can't be detected or ended
 * from here — the UI warns about this before confirming — and a call that
 * ends after this point is still attributed to this agent (see
 * zadarmaCallEvents.ts's resolveExtensionHolderAt).
 *
 * Zadarma is not contacted at all. */
export async function unassignExtension(input: {
  extensionRowId: string;
  expectedCompanyId: string;
  expectedUserId: string;
}): Promise<UnassignExtensionResult> {
  const session = await assertSuperuser();

  const current = await zadarmaExtensionsRepo.findById(input.extensionRowId);
  const decision = evaluateUnassign({ row: current, expectedCompanyId: input.expectedCompanyId, expectedUserId: input.expectedUserId });
  if (!decision.ok) return decision;

  const row = await zadarmaExtensionsRepo.unassign(
    input.extensionRowId,
    { status: decision.status, companyId: input.expectedCompanyId, userId: input.expectedUserId },
    session.user.id
  );
  if (!row) {
    return {
      ok: false,
      reason: "conflict",
      message: "This extension was changed by another request just now — nothing was unassigned. Refresh and try again.",
    };
  }
  return { ok: true, sipExtension: row.sipExtension as string };
}

export type AssignExtensionReason =
  | "not_found"
  | "not_unassigned"
  | "wrong_company"
  | "not_assignable"
  | "already_has_extension"
  | "not_found_on_account"
  | "caller_id_mismatch"
  | "caller_id_ambiguous"
  | "no_number"
  | "conflict"
  | ZadarmaExtensionErrorReason;
export type AssignExtensionResult =
  | { ok: true; sipExtension: string; callerIdNumber: string }
  | { ok: false; reason: AssignExtensionReason; message: string };

const NO_ZADARMA_CHANGE_NOTE =
  "No Zadarma settings were changed. Correcting the Caller ID on Zadarma requires a separate, explicitly authorized change.";

/** Cheap, local-only half of the assignment decision (no Zadarma call) —
 * run first so a request refused for a reason this CRM already knows never
 * spends a Zadarma API call. Exported for direct testing. */
export function evaluateAssignmentLocal(input: {
  row: Pick<ZadarmaExtension, "status" | "companyId" | "userId" | "sipExtension"> | undefined;
  targetCompanyId: string;
  agentAssignable: boolean;
  agentAlreadyHasExtension: boolean;
}): { ok: true } | { ok: false; reason: AssignExtensionReason; message: string } {
  const { row } = input;
  if (!row) return { ok: false, reason: "not_found", message: "Extension not found." };
  if (row.status !== "UNASSIGNED" || row.userId !== null || !row.sipExtension) {
    return { ok: false, reason: "not_unassigned", message: "Only an unassigned extension can be assigned this way — refresh, it may have changed." };
  }
  if (!row.companyId || row.companyId !== input.targetCompanyId) {
    return {
      ok: false,
      reason: "wrong_company",
      message: "An unassigned extension can only be assigned to an agent of the company it already belongs to.",
    };
  }
  if (!input.agentAssignable) {
    return { ok: false, reason: "not_assignable", message: "This user is not an active, assignable agent of this extension's company." };
  }
  if (input.agentAlreadyHasExtension) {
    return { ok: false, reason: "already_has_extension", message: "This agent already has an extension in progress or active — one agent can only hold one." };
  }
  return { ok: true };
}

/** Full assignment decision: local checks, then the Zadarma-verified facts.
 * Same hard Caller ID gate as evaluateReactivation — an absent/ambiguous/
 * mismatched Caller ID refuses the assignment instead of enabling browser
 * calling under an unverified Caller ID, and nothing is "fixed" on Zadarma
 * automatically. Exported for direct testing. */
export function evaluateAssignment(input: {
  row: Pick<ZadarmaExtension, "status" | "companyId" | "userId" | "sipExtension"> | undefined;
  targetCompanyId: string;
  agentAssignable: boolean;
  agentAlreadyHasExtension: boolean;
  existsOnZadarmaAccount: boolean;
  reportedCallerId: string | null;
  companyActiveNumber: string | null;
}): { ok: true } | { ok: false; reason: AssignExtensionReason; message: string } {
  const local = evaluateAssignmentLocal(input);
  if (!local.ok) return local;
  if (!input.existsOnZadarmaAccount) {
    return {
      ok: false,
      reason: "not_found_on_account",
      message: "This extension was not found among this Zadarma account's real extensions — it may have been removed on Zadarma's side. It can't be assigned.",
    };
  }
  if (!input.companyActiveNumber) {
    return { ok: false, reason: "no_number", message: "This company has no active Zadarma number to verify the extension's Caller ID against." };
  }
  if (!input.reportedCallerId || isAmbiguousCallerId(input.reportedCallerId)) {
    return {
      ok: false,
      reason: "caller_id_ambiguous",
      message: `Zadarma reports no clear Caller ID ("${input.reportedCallerId ?? "none"}") for this extension, so it can't be safely assigned — it must match ${input.companyActiveNumber}. This is expected for an extension that was revoked (revoking clears its Caller ID). ${NO_ZADARMA_CHANGE_NOTE}`,
    };
  }
  if (!phonesMatch(input.reportedCallerId, input.companyActiveNumber)) {
    return {
      ok: false,
      reason: "caller_id_mismatch",
      message: `This extension's Caller ID on Zadarma (${input.reportedCallerId}) doesn't match this company's active number (${input.companyActiveNumber}), so it can't be safely assigned. ${NO_ZADARMA_CHANGE_NOTE}`,
    };
  }
  return { ok: true };
}

/** "Assign" — gives an UNASSIGNED extension to an eligible agent of the
 * same company, reusing the same row. Verifies against Zadarma (read-only)
 * that the extension still exists there and that its Caller ID still matches
 * the company's active number; refuses with a clear reason otherwise. The
 * final write is guarded (status UNASSIGNED, no agent, same company) and
 * audited in one transaction; a concurrent assignment of the same extension
 * or the same agent loses cleanly. */
export async function assignUnassignedExtension(input: {
  extensionRowId: string;
  companyId: string;
  userId: string;
}): Promise<AssignExtensionResult> {
  const session = await assertSuperuser();

  if (!zadarmaProvider.isZadarmaConfigured()) {
    return { ok: false, reason: "not_configured", message: "Zadarma is not configured yet (missing ZADARMA_API_KEY/ZADARMA_API_SECRET)." };
  }

  const current = await zadarmaExtensionsRepo.findById(input.extensionRowId);
  const assignable = await usersRepo.findAssignableForCompany(input.companyId);
  const agentExisting = await zadarmaExtensionsRepo.findActiveOrPendingByUserId(input.userId);
  const localFacts = {
    row: current,
    targetCompanyId: input.companyId,
    agentAssignable: assignable.some((u) => u.id === input.userId),
    agentAlreadyHasExtension: Boolean(agentExisting),
  };
  const local = evaluateAssignmentLocal(localFacts);
  if (!local.ok) return local;
  const sipExtension = current!.sipExtension as string;

  let verified: { numbers: number[] };
  try {
    verified = await zadarmaProvider.listPbxExtensions();
  } catch (e) {
    const { reason, message } = classifyError(e);
    return { ok: false, reason, message };
  }
  const existsOnZadarmaAccount = verified.numbers.some((n) => String(n) === sipExtension);

  let reportedCallerId: string | null = null;
  if (existsOnZadarmaAccount) {
    try {
      reportedCallerId = extractCallerId(await zadarmaProvider.getPbxExtensionInfo(sipExtension));
    } catch (e) {
      const { reason, message } = classifyError(e);
      return { ok: false, reason, message };
    }
  }

  const activeNumber = await zadarmaNumbersRepo.findActiveByCompanyId(input.companyId);
  const decision = evaluateAssignment({
    ...localFacts,
    existsOnZadarmaAccount,
    reportedCallerId,
    companyActiveNumber: activeNumber?.number ?? null,
  });
  if (!decision.ok) return decision;

  try {
    const row = await zadarmaExtensionsRepo.assignUnassigned(
      input.extensionRowId,
      { companyId: input.companyId, userId: input.userId, callerIdNumber: reportedCallerId as string },
      session.user.id
    );
    if (!row) {
      return { ok: false, reason: "conflict", message: "This extension was assigned or changed by another request just now — nothing was changed. Refresh and try again." };
    }
    return { ok: true, sipExtension: row.sipExtension as string, callerIdNumber: reportedCallerId as string };
  } catch (e) {
    if (isUniqueViolation(e)) {
      return { ok: false, reason: "already_has_extension", message: "This agent was given another extension by a different request just now — nothing was changed." };
    }
    throw e;
  }
}
