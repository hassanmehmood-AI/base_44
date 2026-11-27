import * as cursorRepo from "@/server/repositories/companyManagerRoundRobinCursors";
import * as usersRepo from "@/server/repositories/users";
import * as conversationsRepo from "@/server/repositories/conversations";
import { withTransaction } from "@/server/repositories/contacts";
import { getDb } from "@/db";

/** Pure rotation step for Non-Campaign Direct Message Round Robin — identical
 * math to campaignRoundRobin.ts's pickAndAdvance and services/roundRobin.ts's
 * pickNextAgents, over a THIRD, independent pool/cursor (opted-in Managers,
 * never Agents). Exported so tests can exercise the rotation logic directly
 * without a database (same idiom as campaignRoundRobin.ts's own pure
 * function — this one takes no tx itself; the cursor write still needs one,
 * done by the caller via cursorRepo.setLastAssigned).
 *
 * Deliberately does NOT acquire the cursor lock itself — the caller
 * (managerDirectMessages.ts) must call companyManagerRoundRobinCursors.lockCursor()
 * first, in the same transaction, BEFORE reading whether this conversation
 * still needs assignment — same race-closing discipline as both existing
 * Round Robin mechanisms. */
export function pickNextManager(eligible: { id: string }[], lastAssignedManagerId: string | null): string | null {
  if (eligible.length === 0) return null;

  let startIndex = 0;
  if (lastAssignedManagerId) {
    const idx = eligible.findIndex((m) => m.id === lastAssignedManagerId);
    // idx === -1 means the last-assigned manager is no longer eligible
    // (deactivated, role changed, opted out) — correctly restarts the
    // rotation from the first currently-eligible manager, same self-healing
    // behavior as both existing Round Robin cursors.
    startIndex = idx === -1 ? 0 : (idx + 1) % eligible.length;
  }
  return eligible[startIndex].id;
}

export type AssignConversationResult =
  | { assigned: true; managerId: string }
  | { assigned: false; reason: "already_assigned" | "no_eligible_manager" };

/** Assigns ONE conversation to the next eligible Manager in rotation, inside
 * an existing transaction. Called exactly once, right after
 * whatsapp.ts/email.ts's createContactAndLinkConversation successfully links
 * a brand-new, campaign-less contact — see that function's own doc comment
 * for why that moment structurally guarantees "non-campaign" without any
 * separate classification check. Never reassigns an already-assigned
 * conversation (checked by the caller passing the conversation's CURRENT
 * assignedUserId) — preserving existing assignments, same rule as every
 * other auto-assignment path in this codebase. Assigns the CONVERSATION
 * only — never creates or touches any contact/activity record, deliberately
 * independent of contact-level assignment (see this feature's own
 * investigation, requirement #10). */
export async function assignConversationToEligibleManager(
  tx: ReturnType<typeof getDb>,
  companyId: string,
  currentAssignedUserId: string | null
): Promise<AssignConversationResult> {
  if (currentAssignedUserId) return { assigned: false, reason: "already_assigned" };

  const cursor = await cursorRepo.lockCursor(tx, companyId);
  const eligible = await usersRepo.findEligibleForManagerDirectMessageRoundRobin(tx, companyId);
  const managerId = pickNextManager(eligible, cursor.lastAssignedManagerId);
  if (!managerId) return { assigned: false, reason: "no_eligible_manager" };

  await cursorRepo.setLastAssigned(tx, companyId, managerId);
  return { assigned: true, managerId };
}

/** Entry point called by whatsapp.ts/email.ts's createContactAndLinkConversation,
 * right after a brand-new, campaign-less contact is linked — the one safe
 * trigger point this feature's investigation settled on (that moment
 * structurally guarantees "non-campaign": a freshly created contact is
 * never linked into campaign_contacts). Deliberately best-effort and
 * isolated, same "a non-critical enrichment step can never fail the
 * already-succeeded core operation" philosophy as
 * whatsapp.ts's maybeEnrichConversationIdentity/avatarCapture — a failure
 * here is logged, never rethrown, so a Manager-pool hiccup can never break
 * contact creation that already committed. Re-reads the conversation's
 * CURRENT assignedUserId from inside the transaction (never trusts a
 * possibly-stale value the caller might pass) so an already-assigned
 * conversation is never silently reassigned. */
export async function tryAssignNonCampaignConversation(conversationId: string, companyId: string): Promise<void> {
  try {
    await withTransaction(async (tx) => {
      const currentAssignedUserId = await conversationsRepo.findAssignedUserIdInTx(tx, conversationId);
      const result = await assignConversationToEligibleManager(tx, companyId, currentAssignedUserId ?? null);
      if (result.assigned) {
        await conversationsRepo.updateAssigneeInTx(tx, conversationId, result.managerId);
      }
    });
  } catch (e) {
    console.error("[non-campaign direct message round robin] failed to assign conversation:", e instanceof Error ? e.message : e);
  }
}
