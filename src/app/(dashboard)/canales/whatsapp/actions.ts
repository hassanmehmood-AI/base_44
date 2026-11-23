"use server";

import { revalidatePath } from "next/cache";
import * as whatsappService from "@/server/services/whatsapp";
import { UnauthorizedError } from "@/server/services/authorization";

export type ActionResult = { error?: string; ok?: true };

/** Same role as redes-sociales/actions.ts's listConversationsAction — the
 * realtime layer (useWhatsappRealtime) only ever receives a bare pointer
 * from the WebSocket, never message content, so this authenticated,
 * company-scoped re-fetch is what actually resolves "something changed"
 * into real data. */
export async function listWhatsappConversationsAction() {
  return whatsappService.listWhatsappConversationsForCurrentUser();
}

export async function getWhatsappConversationDetailAction(id: string) {
  const result = await whatsappService.getWhatsappConversation(id);
  return result ?? null;
}

export async function replyToWhatsappConversationAction(conversationId: string, body: string): Promise<ActionResult> {
  if (!body.trim()) return { error: "Message can't be empty." };
  try {
    await whatsappService.replyToWhatsappConversation(conversationId, body);
  } catch (e) {
    if (e instanceof UnauthorizedError) return { error: "You don't have access to that conversation." };
    if (e instanceof Error) return { error: e.message };
    throw e;
  }
  revalidatePath("/canales/whatsapp");
  return { ok: true };
}

export async function linkWhatsappConversationToContactAction(conversationId: string, contactId: string): Promise<ActionResult> {
  try {
    await whatsappService.linkConversationToContact(conversationId, contactId);
  } catch (e) {
    if (e instanceof UnauthorizedError) return { error: "You don't have access to that conversation." };
    if (e instanceof Error) return { error: e.message };
    throw e;
  }
  revalidatePath("/canales/whatsapp");
  return { ok: true };
}

/** Carries a NEW, distinct outcome beyond plain ok/error — "this would
 * succeed, but a contact with this phone already exists in this company;
 * create anyway?" (see whatsapp.ts's checkDuplicatePhoneForWhatsappConversation).
 * Nothing is created yet when this is returned — the UI must resubmit with
 * confirmDuplicate: true to actually proceed, same "attempt → distinct
 * reason → explicit confirm → retry" idiom already used by the CRM's own
 * createContactAction (Phase 3) and Zadarma's ambiguous-failure flows. */
export type CreateWhatsappContactResult = ActionResult & { contactId?: string; duplicateWarning?: { contactId: string; contactName: string } };

export async function createContactAndLinkWhatsappConversationAction(
  conversationId: string,
  input: { name: string; confirmDuplicate?: boolean }
): Promise<CreateWhatsappContactResult> {
  try {
    if (!input.confirmDuplicate) {
      const match = await whatsappService.checkDuplicatePhoneForWhatsappConversation(conversationId);
      if (match) return { duplicateWarning: { contactId: match.id, contactName: match.name } };
    }
    const contact = await whatsappService.createContactAndLinkConversation(conversationId, { name: input.name });
    revalidatePath("/canales/whatsapp");
    return { ok: true, contactId: contact.id };
  } catch (e) {
    if (e instanceof UnauthorizedError) return { error: "You don't have access to that conversation." };
    if (e instanceof Error) return { error: e.message };
    throw e;
  }
}
