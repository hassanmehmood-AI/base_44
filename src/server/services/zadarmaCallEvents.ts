import { getDb } from "@/db";
import * as zadarmaCallEventsRepo from "@/server/repositories/zadarmaCallEvents";
import type { ZadarmaCallEvent } from "@/server/repositories/zadarmaCallEvents";
import * as zadarmaNumbersRepo from "@/server/repositories/zadarmaNumbers";
import * as zadarmaExtensionsRepo from "@/server/repositories/zadarmaExtensions";
import * as contactsRepo from "@/server/repositories/contacts";
import * as companiesRepo from "@/server/repositories/companies";
import * as callsRepo from "@/server/repositories/calls";
import * as activitiesRepo from "@/server/repositories/activities";
import * as zadarmaProvider from "@/server/integrations/zadarma";
import type { CallDirection, CallStatus } from "@/server/constants";
import { phoneEquals, type CountryCode } from "@/lib/phone";

/** Turns verified Zadarma PBX webhook events into automatic `calls` history
 * — the real-integration counterpart to whatsapp.ts's
 * stagePendingEvents/processPendingWhapiEvents, same durable-staging shape.
 *
 * IMPORTANT, stated plainly rather than glossed over: this has never been
 * exercised against a real Zadarma webhook delivery, because no webhook
 * subscription has been registered on the account yet (that's a one-time
 * Zadarma-side configuration step, deliberately not done as part of this
 * phase). The signature scheme (zadarma.ts's verifyWebhookSignature) and
 * the field names read below (caller_id/called_did/destination/internal/
 * duration/disposition/call_start/pbx_call_id) are the best evidence
 * available from Zadarma's own SDK source, not a confirmed live shape —
 * every field is read defensively (?. / ?? fallbacks) so a missing or
 * renamed field degrades to "couldn't auto-log this one," never a crash
 * and never a fabricated value. */

/** Strips everything but digits — the same "normalize don't guess" idiom
 * contacts.ts's findEmailsAndPhonesByCompanyId already documents for phone
 * matching (numbers aren't stored normalized in this app). Exported for
 * tests. */
export function normalizePhoneDigits(raw: string | null | undefined): string {
  return (raw ?? "").replace(/\D/g, "");
}

/** Matches two phone numbers that may differ only by a leading `+`,
 * spacing, or a leading country-code/trunk digit some providers add or drop
 * — exact digit-suffix comparison, never a fuzzy/partial match shorter than
 * 7 digits (too easy to collide). Exported for tests.
 *
 * Kept as its own function (not folded into matchesContactPhone below) and
 * still used as-is by zadarmaExtensionOnboarding.ts's Caller ID check —
 * Phase 5 deliberately does not touch that call site (see this file's own
 * module comment update below). */
export function phonesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const da = normalizePhoneDigits(a);
  const db = normalizePhoneDigits(b);
  if (da.length < 7 || db.length < 7) return false;
  const shorter = da.length <= db.length ? da : db;
  const longer = da.length <= db.length ? db : da;
  return longer.endsWith(shorter);
}

/** Phase 5 of centralized phone normalization (see lib/phone.ts) — the
 * contact-matching counterpart. Deliberately layered, never a replacement:
 * tries the stricter, country-aware phoneEquals() FIRST (reusing phone.ts
 * directly, per the "one centralized point" requirement) — this is the
 * real correctness gain, since it can tell apart two different countries'
 * numbers that happen to share the same trailing digits, which the old
 * digit-suffix check could not. Falls back to the EXISTING phonesMatch,
 * completely unchanged, whenever phoneEquals can't decide (most commonly:
 * a legacy local-format contact phone with no country embedded, and no
 * companyCountry available to supply one) — this is what guarantees every
 * call that matches correctly TODAY keeps matching after this change,
 * confirmed against real data: as of this phase, roughly 84% of this CRM's
 * contact phone numbers are still legacy local-format, not yet E.164 (see
 * Phase 3/4's normalization, which only applies going forward). Exported
 * for tests. */
export function matchesContactPhone(contactPhone: string | null | undefined, incomingNumber: string, companyCountry: CountryCode | undefined): boolean {
  if (contactPhone && phoneEquals(contactPhone, incomingNumber, companyCountry)) return true;
  return phonesMatch(contactPhone, incomingNumber);
}

/** Zadarma's documented `disposition` values (per its API reference) mapped
 * to this app's own CallStatus enum. Returns null for an unrecognized
 * value — callers must never guess a status for a disposition they don't
 * actually recognize. Exported for tests.
 *
 * Zadarma writes "no answer" with a space ("no_answer" is still accepted).
 * An unanswered or caller-cancelled INBOUND call is one this team missed;
 * the same values on an OUTBOUND call keep their previous meaning. */
export function mapDispositionToStatus(disposition: string | undefined, direction: CallDirection = "OUTBOUND"): CallStatus | null {
  switch (disposition) {
    case "answered":
      return "COMPLETED";
    case "no answer":
    case "no_answer":
      return direction === "INBOUND" ? "MISSED" : "NO_ANSWER";
    case "cancel":
      return direction === "INBOUND" ? "MISSED" : "FAILED";
    case "busy":
    case "failed":
      return "FAILED";
    default:
      return null;
  }
}

/** Walks `cause` because drizzle wraps the Postgres error. Same check as
 * zadarmaExtensionOnboarding.ts, kept here to avoid an import cycle. */
function isUniqueViolation(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur && typeof cur === "object" && depth < 5; cur = (cur as { cause?: unknown }).cause, depth++) {
    if ((cur as { code?: string }).code === "23505") return true;
  }
  return false;
}

/** The webhook route's ONLY job for each inbound notification: verify the
 * signature, then get it durably staged before attempting anything else.
 * Returns false (never throws) when the signature doesn't check out — the
 * route must reject the request without this function's caller ever
 * reaching the staging insert. */
export function verifySignature(eventType: string, fields: Record<string, string | undefined>, signatureHeader: string | null): boolean {
  return zadarmaProvider.verifyWebhookSignature(eventType, fields, signatureHeader);
}

export async function stageEvent(eventType: string, fields: Record<string, string | undefined>): Promise<ZadarmaCallEvent> {
  const pbxCallId = fields.pbx_call_id ?? null;
  return zadarmaCallEventsRepo.insertPending(eventType, pbxCallId, fields);
}

const MAX_PROCESS_ATTEMPTS = 5;

/** Mirrors whatsapp.ts's processPendingWhapiEvents exactly: safe to call
 * repeatedly/overlapping (claim's conditional UPDATE means only one caller
 * ever wins a given row), bounded retry count before giving up. */
export async function processPendingCallEvents(limit = 25): Promise<{ attempted: number; processed: number; abandoned: number; failed: number; autoLogged: number }> {
  const pending = await zadarmaCallEventsRepo.findPending(limit);
  let processed = 0;
  let abandoned = 0;
  let failed = 0;
  let autoLogged = 0;

  for (const candidate of pending) {
    const claimed = await zadarmaCallEventsRepo.claim(candidate.id);
    if (!claimed) continue;

    try {
      const logged = await processOneEvent(claimed);
      if (logged) autoLogged++;
      await zadarmaCallEventsRepo.markProcessed(claimed.id);
      processed++;
    } catch (e) {
      failed++;
      const message = e instanceof Error ? e.message : "Unknown error.";
      if (claimed.attempts + 1 >= MAX_PROCESS_ATTEMPTS) {
        await zadarmaCallEventsRepo.markAbandoned(claimed.id, message);
        abandoned++;
      } else {
        await zadarmaCallEventsRepo.recordAttemptFailure(claimed.id, message);
      }
      console.error(`[zadarma webhook] failed to process event ${claimed.id} (attempt ${claimed.attempts + 1}):`, e);
    }
  }

  return { attempted: pending.length, processed, abandoned, failed, autoLogged };
}

/** Only NOTIFY_END (inbound finished) and NOTIFY_OUT_END (outbound
 * finished) carry enough information to auto-log a `calls` row — every
 * other event type (START/INTERNAL/ANSWER/RECORD) is durably staged above
 * but has no further action here YET; it's marked PROCESSED with no side
 * effect rather than silently dropped, so the staged payload stays
 * available for whenever a later phase needs it (e.g. a recording-URL
 * lookup off NOTIFY_RECORD). Returns true iff a `calls` row was actually
 * created. */
async function processOneEvent(event: ZadarmaCallEvent): Promise<boolean> {
  const fields = event.rawPayload as Record<string, string | undefined>;
  if (event.eventType === "NOTIFY_END") return autoLogInboundCall(fields);
  if (event.eventType === "NOTIFY_OUT_END") return autoLogOutboundCall(fields, event.receivedAt);
  return false;
}

async function createCallFromMatch(input: {
  companyId: string;
  counterpartNumber: string;
  direction: CallDirection;
  disposition: string | undefined;
  duration: string | undefined;
  pbxCallId: string | null;
  startedAt: Date;
  /** The agent who owns the SIP extension this call went through, if known
   * — only ever resolvable for outbound calls (via zadarma_extensions'
   * userId). Inbound calls still have no "agent" to attribute to until
   * someone actually answers, so this stays undefined for those. */
  calledByUserId?: string;
}): Promise<boolean> {
  const status = mapDispositionToStatus(input.disposition, input.direction);
  if (!status) return false; // unrecognized disposition — never guess

  // Server-side, re-derived every time from this company's OWN configured
  // country (see services/companies.ts's setCompanyCountry) — never
  // trusted from any caller, same "verified server-side" rule already
  // applied to Phase 4's CSV import. A company with no country configured
  // yet simply falls through to matchesContactPhone's existing phonesMatch
  // fallback, never a crash, never a guess.
  const company = await companiesRepo.findById(input.companyId);
  const companyCountry = (company?.country as CountryCode | null) ?? undefined;

  const candidates = await contactsRepo.findIdsAndPhonesByCompanyId(input.companyId);
  const match = candidates.find((c) => matchesContactPhone(c.phone, input.counterpartNumber, companyCountry));
  if (!match) return false; // no existing contact — documented limitation, never fabricate one

  const durationSeconds = input.duration ? Number.parseInt(input.duration, 10) : null;

  try {
    const call = await callsRepo.create({
      companyId: input.companyId,
      contactId: match.id,
      direction: input.direction,
      phoneNumber: input.counterpartNumber,
      status,
      durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : null,
      outcome: null,
      notes: "Auto-logged from a verified Zadarma webhook.",
      calledBy: input.calledByUserId ?? null,
      startedAt: input.startedAt,
      endedAt: new Date(),
      pbxCallId: input.pbxCallId,
    });
    // An activity-timeline entry is only created when there's a real user
    // to attribute it to (activities.createdBy is NOT NULL) — i.e. outbound
    // calls resolved to the agent's own extension. Inbound calls still have
    // no agent to attribute to at this point, so they only get the `calls`
    // row, not a timeline entry — documented limitation, not an oversight.
    if (input.calledByUserId) {
      await activitiesRepo.create(getDb(), {
        companyId: input.companyId,
        contactId: match.id,
        type: "CALL",
        channel: "CALL",
        outcome: null,
        notes: "Auto-logged from a verified Zadarma webhook.",
        createdBy: input.calledByUserId,
      });
    }
    return Boolean(call);
  } catch (e) {
    if (isUniqueViolation(e)) return false; // already logged by a prior/overlapping delivery of this same call — not an error
    throw e;
  }
}

/** Phase 5 fix: findActiveByNumber alone is an EXACT string match against
 * zadarma_numbers.number, which is confirmed (live query against this CRM's
 * own data) to be stored WITHOUT a leading "+" (e.g. "34865443004"). If
 * Zadarma's webhook ever sends `called_did` WITH a "+" (a real, plausible
 * format difference — this exact mismatch is what Phase 2's Caller ID fix
 * already had to work around for a different field), the exact lookup
 * would silently find nothing and the inbound call would never be logged
 * at all, with no error anywhere. Tries the exact (fast, indexed) lookup
 * first; only falls back to a digit-suffix scan over the small set of
 * currently-ACTIVE numbers when that exact lookup finds nothing — never
 * the other way around, so this can only ever resolve a company in a
 * strict superset of cases the old code already handled, never fewer.
 * Exported for tests. */
export async function resolveCompanyForDialedNumber(calledDid: string): Promise<string | undefined> {
  const exact = await zadarmaNumbersRepo.findActiveByNumber(calledDid);
  if (exact?.companyId) return exact.companyId;

  const activeNumbers = await zadarmaNumbersRepo.findAllActive();
  const fallbackMatch = activeNumbers.find((n) => phonesMatch(n.number, calledDid));
  return fallbackMatch?.companyId ?? undefined;
}

/** NOTIFY_END: caller_id is the external party, called_did is the
 * company's own Zadarma number that was dialed — resolved to a company via
 * resolveCompanyForDialedNumber above (an exact lookup with a digit-suffix
 * fallback, the reverse of calls.ts's own company->number lookup). */
async function autoLogInboundCall(fields: Record<string, string | undefined>): Promise<boolean> {
  const calledDid = fields.called_did;
  const callerId = fields.caller_id;
  if (!calledDid || !callerId) return false;

  const companyId = await resolveCompanyForDialedNumber(calledDid);
  if (!companyId) return false;

  const callStart = fields.call_start ? new Date(fields.call_start) : new Date();
  return createCallFromMatch({
    companyId,
    counterpartNumber: callerId,
    direction: "INBOUND",
    disposition: fields.disposition,
    duration: fields.duration,
    pbxCallId: fields.pbx_call_id ?? null,
    startedAt: Number.isNaN(callStart.getTime()) ? new Date() : callStart,
  });
}

/** How far before the estimated call start an assignment change is still
 * treated as "after" the call began. The estimate (webhook receipt time
 * minus reported duration) can only run LATE — webhook delivery latency adds
 * to it, never subtracts — so the window shifts attribution toward the
 * holder at the earlier instant. Kept small because a reassignment within
 * seconds of a call starting is rare. */
export const CALL_START_SKEW_MS = 15_000;

/** Call-start instant measured on ONE clock: the moment this CRM received
 * NOTIFY_OUT_END minus the call's reported duration. Zadarma's own
 * `call_start` field is a local-time string with no timezone, so comparing
 * it against this CRM's UTC audit timestamps could be off by hours —
 * deliberately not used for attribution. Exported for direct testing. */
export function estimateCallStartedAt(receivedAt: Date, duration: string | undefined): Date {
  const seconds = duration ? Number.parseInt(duration, 10) : 0;
  const safeSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  return new Date(receivedAt.getTime() - safeSeconds * 1000 - CALL_START_SKEW_MS);
}

type ExtensionHolderState = { status: string | null; userId: string | null; companyId: string | null };

/** Who held an extension at instant `at`, from its append-only audit
 * history (zadarma_extension_events, oldest first):
 *   - the newest event at-or-before `at` → its "to" state;
 *   - otherwise (every event is after `at`) → the first event's "from"
 *     state, i.e. what the row looked like before any recorded change;
 *   - no history at all (rows predating the audit table, never changed
 *     since) → the row's current state, exactly the old behaviour.
 * Returns the holder only if the extension was ACTIVE for a company at that
 * instant — a call is never attributed to a revoked/unassigned state.
 * Pure and exported for direct testing. */
export function resolveExtensionHolderAt(
  current: ExtensionHolderState,
  events: { createdAt: Date; fromStatus: string | null; fromUserId: string | null; fromCompanyId: string | null; toStatus: string; toUserId: string | null; toCompanyId: string | null }[],
  at: Date
): { companyId: string; userId: string | null } | null {
  let state: ExtensionHolderState = current;
  if (events.length > 0) {
    const sorted = [...events].sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
    const before = sorted.filter((e) => e.createdAt.getTime() <= at.getTime());
    if (before.length > 0) {
      const last = before[before.length - 1];
      state = { status: last.toStatus, userId: last.toUserId, companyId: last.toCompanyId };
    } else {
      const first = sorted[0];
      state = { status: first.fromStatus, userId: first.fromUserId, companyId: first.fromCompanyId };
    }
  }
  if (state.status !== "ACTIVE" || !state.companyId) return null;
  return { companyId: state.companyId, userId: state.userId };
}

/** NOTIFY_OUT_END: `internal` is the agent's own SIP extension (not a phone
 * number) — resolved to a company via the extension this CRM itself
 * created in Phase 1 (zadarma_extensions), never a phone-number lookup,
 * since the Caller ID isn't one of this event's documented fields.
 * `destination` is the external party that was called.
 *
 * The company/agent are those that held the extension when the call
 * STARTED (resolveExtensionHolderAt over its audit history), not merely its
 * current state — so a call already in progress when the extension was
 * unassigned ("Delete SIP") or reassigned is still logged, and credited to
 * the agent who actually made it. */
async function autoLogOutboundCall(fields: Record<string, string | undefined>, receivedAt: Date): Promise<boolean> {
  const internal = fields.internal;
  const destination = fields.destination;
  if (!internal || !destination) return false;

  const extension = await zadarmaExtensionsRepo.findBySipExtension(internal);
  if (!extension) return false;
  const events = await zadarmaExtensionsRepo.findEventsByExtensionId(extension.id);
  const holder = resolveExtensionHolderAt(extension, events, estimateCallStartedAt(receivedAt, fields.duration));
  if (!holder) return false;

  const callStart = fields.call_start ? new Date(fields.call_start) : new Date();
  return createCallFromMatch({
    companyId: holder.companyId,
    counterpartNumber: destination,
    direction: "OUTBOUND",
    disposition: fields.disposition,
    duration: fields.duration,
    pbxCallId: fields.pbx_call_id ?? null,
    startedAt: Number.isNaN(callStart.getTime()) ? new Date() : callStart,
    calledByUserId: holder.userId ?? undefined,
  });
}
