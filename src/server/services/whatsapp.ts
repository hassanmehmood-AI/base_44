import { timingSafeEqual } from "node:crypto";
import * as conversationsRepo from "@/server/repositories/conversations";
import * as messagesRepo from "@/server/repositories/messages";
import * as contactsRepo from "@/server/repositories/contacts";
import * as pipelineStagesRepo from "@/server/repositories/pipelineStages";
import * as whapiChannelsRepo from "@/server/repositories/whapiChannels";
import * as whapiInboundEventsRepo from "@/server/repositories/whapiInboundEvents";
import type { WhapiChannel } from "@/server/repositories/whapiChannels";
import * as whapiProvider from "@/server/integrations/whapi";
import * as avatarCapture from "@/server/services/avatarCapture";
import * as contactsService from "@/server/services/contacts";
import * as companiesRepo from "@/server/repositories/companies";
import { isGroupJid, extractPersonalPhoneNumber } from "@/server/services/whatsappJid";
import { decryptSecret } from "@/server/crypto/secretBox";
import { assertCompanyAccess, requireSession, UnauthorizedError } from "@/server/services/authorization";
import { getAllowedCompaniesForCurrentUser } from "@/server/services/companies";
import type { CountryCode } from "@/lib/phone";
import { getDefaultNewLeadStageId } from "@/lib/pipeline";

const CHANNEL = "WHATSAPP";

/** WhatsApp (Whapi.Cloud) conversations/messages — the WhatsApp equivalent
 * of services/social.ts, split into its own file because the two channels'
 * provider integrations, webhook formats, and credential models are
 * unrelated (see whapiOnboarding.ts's doc comment on the one structural
 * difference: a per-company secret token rather than Metricool's single
 * shared account token). Nothing here is called by, or changes the
 * behavior of, social.ts or the Metricool sync cron. This file DOES call
 * into avatarCapture.ts's existing, already-channel-agnostic queue (see
 * maybeFetchAndQueueAvatarIfNeeded below) — but only ever as a caller
 * passing a fresh WhatsApp-sourced url; avatarCapture.ts's own queueing,
 * retry-capping, and download logic is untouched, so Metricool/Meta's
 * existing avatar behavior is unaffected. */

export type IncomingWhapiMessage = {
  id: string;
  from_me?: boolean;
  type?: string;
  chat_id: string;
  timestamp?: number;
  text?: { body?: string };
  from?: string;
  from_name?: string;
};

export type IncomingWhapiPayload = {
  messages?: IncomingWhapiMessage[];
  channel_id?: string;
};

/** Constant-time comparison for the webhook's shared-secret header — the
 * compensating control for Whapi's lack of native webhook signing (see
 * integrations/whapi.ts's module doc comment and db/schema.ts's
 * whapiChannels comment). Returns false (never throws) on any length
 * mismatch so a malformed/missing header is just "not authentic," not a
 * crash. */
export function verifyWebhookSecret(expected: string, provided: string | null): boolean {
  if (!provided) return false;
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

/** Resolves which provisioned, ACTIVE channel a webhook call is for, and
 * verifies the request's secret header against that channel's own stored
 * secret — never a single global secret, so one company's channel being
 * compromised can't be used to forge events for another company's channel.
 * Returns undefined for any unknown/inactive channel OR a bad secret —
 * callers must reject the request without distinguishing the two reasons in
 * the HTTP response (never confirm to a caller whether a given channel_id
 * exists). */
export async function resolveAuthenticatedChannel(channelId: string | undefined, providedSecret: string | null): Promise<WhapiChannel | undefined> {
  if (!channelId) return undefined;
  const channel = await whapiChannelsRepo.findByChannelId(channelId);
  if (!channel || channel.status !== "ACTIVE" || !channel.encryptedWebhookSecret) return undefined;
  const expected = decryptSecret(channel.encryptedWebhookSecret);
  return verifyWebhookSecret(expected, providedSecret) ? channel : undefined;
}

/** The webhook route's ONLY job for each inbound message: get it durably
 * staged as fast as possible (see whapi_inbound_events' doc comment in
 * db/schema.ts) before attempting anything else. A duplicate delivery of a
 * message already staged is a harmless no-op (the unique index on
 * (whapiChannelId, externalMessageId) absorbs it) — detected here via the
 * unique-violation error code so the caller never has to special-case it. */
export async function stagePendingEvents(channel: WhapiChannel, payload: IncomingWhapiPayload): Promise<{ staged: number; duplicates: number }> {
  let staged = 0;
  let duplicates = 0;
  for (const message of payload.messages ?? []) {
    if (!message.id) continue;
    try {
      await whapiInboundEventsRepo.insertPending(channel.id, message.id, message);
      staged++;
    } catch (e) {
      if (isUniqueViolation(e)) {
        duplicates++;
        continue;
      }
      throw e;
    }
  }
  return { staged, duplicates };
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && (e as { code?: string }).code === "23505";
}

const MAX_PROCESS_ATTEMPTS = 5;

/** Turns durably-staged events into real conversations/messages — safe to
 * call repeatedly and from multiple overlapping triggers (the webhook
 * route's own after() dispatch, and the dedicated sweep cron for anything
 * left over from a crash — see api/cron/whapi-process-pending/route.ts):
 * whapiInboundEventsRepo.claim's conditional UPDATE means only one caller
 * ever successfully claims a given PENDING row.
 *
 * Idempotency has two independent layers, same proven approach as
 * services/social.ts's Metricool sync: (1) the staging insert's unique
 * index already prevented a duplicate row from ever existing, and (2) this
 * function also checks messages.metadata.externalId before inserting, so
 * even a staged-twice-somehow event (or a hand-run reprocessing) can never
 * create two message rows for the same WhatsApp message. */
export async function processPendingWhapiEvents(limit = 25): Promise<{ attempted: number; processed: number; abandoned: number; failed: number }> {
  const pending = await whapiInboundEventsRepo.findPending(limit);
  let processed = 0;
  let abandoned = 0;
  let failed = 0;

  for (const candidate of pending) {
    const claimed = await whapiInboundEventsRepo.claim(candidate.id);
    if (!claimed) continue; // another caller already claimed/resolved it

    try {
      await processOneEvent(claimed);
      await whapiInboundEventsRepo.markProcessed(claimed.id);
      processed++;
    } catch (e) {
      failed++;
      const message = e instanceof Error ? e.message : "Unknown error.";
      if (claimed.attempts + 1 >= MAX_PROCESS_ATTEMPTS) {
        await whapiInboundEventsRepo.markAbandoned(claimed.id, message);
        abandoned++;
      } else {
        await whapiInboundEventsRepo.recordAttemptFailure(claimed.id, message);
      }
      console.error(`[whapi webhook] failed to process event ${claimed.id} (attempt ${claimed.attempts + 1}):`, e);
    }
  }

  return { attempted: pending.length, processed, abandoned, failed };
}

/** Pure mapping from Whapi's raw webhook message shape to what this CRM
 * stores — exported only so the regression tests (whatsapp.test.ts) can
 * exercise it directly without a database, same idiom as social.ts's
 * exported sync helpers. Direction is derived strictly from the verified
 * `from_me` flag Whapi itself sets (never inferred from text/position),
 * matching the same philosophy as social.ts's resolveSyncedMessageDirection. */
export function mapIncomingMessage(message: IncomingWhapiMessage): { direction: "INBOUND" | "OUTBOUND"; body: string; senderLabel: string | null } {
  const direction = message.from_me ? "OUTBOUND" : "INBOUND";
  const body = message.type === "text" ? message.text?.body ?? "" : `[unsupported message type: ${message.type ?? "unknown"}]`;
  return { direction, body, senderLabel: direction === "INBOUND" ? message.from_name ?? null : null };
}

/** Pure decision for a brand-new conversation's initial subject — exported
 * so the regression tests can exercise it directly. This is the fix for
 * the confirmed-live bug where group conversations were labeled with one
 * member's name: a message's own `from_name` is only ever that one
 * member's name, never the group's real identity, so for a group this
 * deliberately returns null (left for maybeEnrichConversationIdentity's
 * getGroupInfo call to resolve properly, once, after creation) rather than
 * ever guessing from the triggering message. A personal chat's from_name
 * IS the actual contact's own name — unchanged, still used directly. */
export function resolveInitialConversationSubject(chatId: string, fromName: string | null | undefined): string | null {
  if (isGroupJid(chatId)) return null;
  return fromName ?? null;
}

/** Pure gate deciding whether a live Whapi profile-fetch call is worth
 * making at all — exported so the regression tests can exercise it without
 * a database or network call. Three conditions, all must hold:
 *  - direction === "INBOUND": never fetch for our own outbound echo — we
 *    already know our own brand has no "customer" avatar to speak of.
 *  - no customerAvatarKey yet: a permanently-captured avatar never needs
 *    re-fetching — this is what makes a long-running conversation's 50th
 *    inbound message cost zero extra Whapi calls, not one per message.
 *  - no customerAvatarPendingUrl yet: a capture already queued (awaiting
 *    its background download) must not trigger ANOTHER live profile fetch
 *    for every subsequent inbound message that arrives before that
 *    download completes — this is the difference between one Whapi call
 *    per conversation and one per message. */
export function shouldFetchContactAvatar(
  direction: "INBOUND" | "OUTBOUND",
  conversation: { customerAvatarKey: string | null; customerAvatarPendingUrl: string | null }
): boolean {
  return direction === "INBOUND" && !conversation.customerAvatarKey && !conversation.customerAvatarPendingUrl;
}

/** Best-effort, isolated from message processing by design: every failure
 * mode here (decrypt error, Whapi API error/timeout, a queueing error) is
 * caught and logged, never rethrown — so a Whapi identity/avatar-fetch
 * hiccup can never fail the message insert that already succeeded by the
 * time this is called (see processOneEvent, which calls this strictly
 * after its own messagesRepo.create has already committed). Mirrors the
 * same best-effort philosophy as avatarCapture.maybeQueuePendingCapture
 * itself, one layer up.
 *
 * Branches on whether this conversation's own JID is a group: a group's
 * real name/photo belongs to the GROUP (fetched via getGroupInfo against
 * the conversation's own externalThreadId), never to whichever individual
 * member happened to send the triggering message — that mismatch is
 * exactly the bug this branch fixes (confirmed live in this CRM's own
 * production data: several group conversations were mislabeled with one
 * member's name). `conversation.subject` is only ever overwritten here
 * when it's currently null/empty — this never blanks out or downgrades an
 * already-correct value, matching the same caller discipline
 * conversationsRepo.updateIdentity's own doc comment already requires for
 * Metricool's identical reconciliation pattern. */
async function maybeEnrichConversationIdentity(
  channel: WhapiChannel,
  conversation: Parameters<typeof avatarCapture.maybeQueuePendingCapture>[0] & { subject: string | null; customerAvatarUrl: string | null; externalThreadId: string | null },
  senderContactId: string
): Promise<void> {
  if (!channel.apiUrl || !channel.encryptedToken) return;
  try {
    const token = decryptSecret(channel.encryptedToken);

    if (isGroupJid(conversation.externalThreadId)) {
      const group = await whapiProvider.getGroupInfo(channel.apiUrl, token, conversation.externalThreadId!);
      if (group.name && !conversation.subject) {
        await conversationsRepo.updateIdentity(conversation.id, { subject: group.name, customerAvatarUrl: conversation.customerAvatarUrl });
      }
      const imageUrl = group.chatPicFull ?? group.chatPic;
      await avatarCapture.maybeQueuePendingCapture(conversation, imageUrl);
      return;
    }

    const profile = await whapiProvider.getContactProfile(channel.apiUrl, token, senderContactId);
    const imageUrl = profile.iconFull ?? profile.icon;
    await avatarCapture.maybeQueuePendingCapture(conversation, imageUrl);
  } catch (e) {
    console.error(`[whapi identity] failed to fetch/queue identity for conversation ${conversation.id}:`, e instanceof Error ? e.message : e);
  }
}

async function processOneEvent(event: whapiInboundEventsRepo.WhapiInboundEvent): Promise<void> {
  const channel = await whapiChannelsRepo.findById(event.whapiChannelId);
  if (!channel) throw new Error(`whapi_channels row ${event.whapiChannelId} no longer exists.`);

  const message = event.rawPayload as IncomingWhapiMessage;
  const { direction, body, senderLabel } = mapIncomingMessage(message);

  let conversation = await conversationsRepo.findByExternalThreadId(channel.companyId, CHANNEL, message.chat_id);
  if (!conversation) {
    conversation = await conversationsRepo.create({
      companyId: channel.companyId,
      channel: CHANNEL,
      externalThreadId: message.chat_id,
      subject: resolveInitialConversationSubject(message.chat_id, message.from_name),
      whapiChannelId: channel.id,
    });
  }

  const existing = await messagesRepo.findByConversationId(conversation.id);
  const alreadyStored = existing.some((m) => (m.metadata as { externalId?: string } | null)?.externalId === message.id);
  if (alreadyStored) return; // e.g. the echo of a message this CRM already sent via replyToWhatsappConversation

  const sentAt = message.timestamp ? new Date(message.timestamp * 1000) : new Date();
  await messagesRepo.create({
    conversationId: conversation.id,
    direction,
    senderLabel,
    body,
    metadata: { externalId: message.id },
    sentAt,
  });
  await conversationsRepo.updateLastMessageAt(conversation.id, sentAt);
  // Realtime push is the existing, channel-agnostic Postgres trigger
  // (0009_notify_new_message.sql fires on every messages insert) — nothing
  // new is needed here for the WebSocket side; see useWhatsappRealtime.ts.

  // Identity/avatar fetch+queue happens strictly AFTER the message above
  // has already committed — see maybeEnrichConversationIdentity's doc
  // comment for why this ordering is what makes a Whapi fetch failure
  // structurally unable to affect message delivery.
  if (shouldFetchContactAvatar(direction, conversation)) {
    await maybeEnrichConversationIdentity(channel, conversation, message.from ?? message.chat_id);
  }
}

export async function listWhatsappConversationsForCurrentUser() {
  await requireSession();
  const allowed = await getAllowedCompaniesForCurrentUser();
  return conversationsRepo.findManyByCompanyIdsAndChannel(allowed.map((c) => c.id), CHANNEL);
}

export async function getWhatsappConversation(id: string) {
  const conversation = await conversationsRepo.findById(id);
  if (!conversation) return undefined;
  await assertCompanyAccess(conversation.companyId);
  const messages = await messagesRepo.findByConversationId(id);
  return { conversation, messages };
}

/** The "contact association" step for WhatsApp — a brand-new inbound
 * WhatsApp conversation arrives with no CRM contact (just a chat_id/JID), so
 * an agent links it to an existing contact once identified. Deliberately
 * the same two guards as email.ts's equivalent linkConversationToContact:
 * a conversation can only be linked once, and — since messages are
 * append-only (see db/migrations/0001_append_only_triggers.sql), a
 * message's conversationId can never be reassigned — a contact that
 * already has a WhatsApp conversation can't take a second one, since
 * there'd be no safe way to merge the two threads' histories into one. */
export async function linkConversationToContact(conversationId: string, contactId: string) {
  const conversation = await conversationsRepo.findById(conversationId);
  if (!conversation) throw new UnauthorizedError("Conversation not found.");
  await assertCompanyAccess(conversation.companyId);
  if (conversation.contactId) throw new Error("This conversation is already linked to a contact.");

  const contactCompanyId = await contactsRepo.findCompanyIdById(contactId);
  if (!contactCompanyId || contactCompanyId !== conversation.companyId) {
    throw new Error("Contact must belong to the same company as this WhatsApp conversation.");
  }

  const existing = await conversationsRepo.findByContactIdAndChannel(contactId, CHANNEL);
  if (existing) {
    throw new Error(
      "This contact already has a WhatsApp conversation — open it from the Contacts list instead of linking a second thread."
    );
  }

  return conversationsRepo.updateContactId(conversationId, contactId);
}

/** Phase 6 of centralized phone normalization (see lib/phone.ts). Pure —
 * no DB, directly testable, same convention as Phase 4/5's
 * resolveImportRowPhone/matchesContactPhone. A WhatsApp JID's digits are
 * CONFIRMED (per whatsappJid.ts's own doc comment, backed by real observed
 * live data) to always be a complete international number (MSISDN) missing
 * only its leading "+" — never a local/domestic-format number the way a
 * CSV row or manually-typed number can be. Prepending "+" and normalizing
 * with NO country hint is therefore the CORRECT approach here, deliberately
 * unlike Phase 4/5's company-country fallback: applying the company's own
 * country to a WhatsApp number would be actively wrong (e.g. a Pakistani
 * WhatsApp number could be silently mis-parsed as a local Spanish one).
 * Returns null unchanged for anything extractPersonalPhoneNumber itself
 * already returns null for (a group chat, or an unresolvable JID shape) —
 * never a guess. */
export function buildWhatsappPhoneCandidate(jid: string | null | undefined): string | null {
  const digits = extractPersonalPhoneNumber(jid);
  return digits ? `+${digits}` : null;
}

/** The duplicate-phone pre-check for createContactAndLinkConversation below
 * — a NEW addition reversing that function's previous "deliberately does
 * NOT add a duplicate-contact check" design (see its own doc comment,
 * updated below), by explicit product decision. Reuses Phase 3's
 * checkDuplicatePhoneForCompany exactly as-is: the WhatsApp-derived
 * candidate already carries its own real country (see
 * buildWhatsappPhoneCandidate above), so passing this company's configured
 * country through is a safe no-op for the NEW number (confirmed in Phase 1:
 * an already-"+"-prefixed number always resolves from its own embedded
 * country, ignoring any hint) while still correctly helping normalize
 * EXISTING legacy, local-format candidate contacts for comparison — the
 * exact same company-country-as-fallback role it already plays in Phase
 * 4/5. Returns null (no warning) whenever there's nothing to compare — a
 * group chat, an unresolvable JID, or genuinely no match. */
export async function checkDuplicatePhoneForWhatsappConversation(conversationId: string): Promise<{ id: string; name: string } | null> {
  const conversation = await conversationsRepo.findById(conversationId);
  if (!conversation) throw new UnauthorizedError("Conversation not found.");
  await assertCompanyAccess(conversation.companyId);

  const candidate = buildWhatsappPhoneCandidate(conversation.externalThreadId);
  if (!candidate) return null;

  const company = await companiesRepo.findById(conversation.companyId);
  const companyCountry = (company?.country as CountryCode | null) ?? undefined;
  return contactsService.checkDuplicatePhoneForCompany(conversation.companyId, candidate, companyCountry);
}

/** Companion to linkConversationToContact above, for the "no matching
 * contact yet" case — creates a brand-new Contact and links it in one step.
 * Reuses contactsService.createContact as-is (same function the CRM's own
 * "New Contact" button and email.ts's equivalent use), so a WhatsApp-
 * originated contact gets the exact same round-robin auto-assignment and
 * Manager-ownership stamping as any other manually-created contact — no
 * parallel/competing assignment path.
 *
 * The caller (see canales/whatsapp/actions.ts) is expected to have already
 * called checkDuplicatePhoneForWhatsappConversation above and gotten either
 * no match or an explicit human confirmation to proceed anyway — this
 * function itself does not re-check, same "attempt → distinct reason →
 * explicit confirm → retry" split already used by the CRM's own
 * createContactAction. The "link to existing" option in the UI is still
 * offered first for exactly this reason. The new contact's phone is
 * pre-filled from the conversation's own JID (normalized to E.164 — see
 * buildWhatsappPhoneCandidate) when it's a resolvable personal chat; left
 * null for a group chat or any unresolvable JID shape. */
export async function createContactAndLinkConversation(conversationId: string, input: { name: string }) {
  const conversation = await conversationsRepo.findById(conversationId);
  if (!conversation) throw new UnauthorizedError("Conversation not found.");
  await assertCompanyAccess(conversation.companyId);
  if (conversation.contactId) throw new Error("This conversation is already linked to a contact.");
  if (!input.name.trim()) throw new Error("Name is required.");

  const stages = await pipelineStagesRepo.findDefaultPipelineStages();
  const defaultStageId = getDefaultNewLeadStageId(stages);
  if (!defaultStageId) throw new Error("No pipeline stages are configured — contact an administrator.");

  const phone = buildWhatsappPhoneCandidate(conversation.externalThreadId);

  const contact = await contactsService.createContact({
    companyId: conversation.companyId,
    name: input.name.trim(),
    phone,
    pipelineStageId: defaultStageId,
  });

  await conversationsRepo.updateContactId(conversationId, contact.id);
  return contact;
}

export async function replyToWhatsappConversation(conversationId: string, body: string) {
  const session = await requireSession();
  const conversation = await conversationsRepo.findById(conversationId);
  if (!conversation) throw new UnauthorizedError("Conversation not found.");
  await assertCompanyAccess(conversation.companyId);
  if (!conversation.externalThreadId) throw new Error("This conversation has no WhatsApp chat id to reply to.");
  if (!conversation.whapiChannelId) throw new Error("This conversation isn't linked to a WhatsApp channel.");

  const channel = await whapiChannelsRepo.findById(conversation.whapiChannelId);
  if (!channel || channel.status !== "ACTIVE" || !channel.apiUrl || !channel.encryptedToken) {
    throw new Error("This company's WhatsApp channel isn't active.");
  }

  const token = decryptSecret(channel.encryptedToken);
  const externalId = await whapiProvider.sendTextMessage(channel.apiUrl, token, conversation.externalThreadId, body);

  const now = new Date();
  await messagesRepo.create({
    conversationId: conversation.id,
    direction: "OUTBOUND",
    senderLabel: session.user.name,
    body,
    createdBy: session.user.id,
    sentAt: now,
    metadata: { externalId },
  });
  await conversationsRepo.updateLastMessageAt(conversation.id, now);
}
