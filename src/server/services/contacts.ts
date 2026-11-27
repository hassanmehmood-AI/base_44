import * as contactsRepo from "@/server/repositories/contacts";
import * as activitiesRepo from "@/server/repositories/activities";
import * as companiesRepo from "@/server/repositories/companies";
import * as pipelineStagesRepo from "@/server/repositories/pipelineStages";
import * as usersRepo from "@/server/repositories/users";
import * as roundRobinService from "@/server/services/roundRobin";
import { assertAssignableUser, assertManagerCanAssign } from "@/server/services/users";
import { assertCompanyAccess, requireSession } from "@/server/services/authorization";
import { UnauthorizedError } from "@/server/services/authorization";
import { LOST_STAGE_KEYS, STAGE_LABEL, type Stage } from "@/lib/pipeline";
import { normalizePhoneToE164, type CountryCode } from "@/lib/phone";

const VALID_STAGE_KEYS = new Set(Object.keys(STAGE_LABEL));
const LOST_KEY_SET = new Set<string>(LOST_STAGE_KEYS);

async function getAllowedCompanyIds(session: Awaited<ReturnType<typeof requireSession>>) {
  if (session.user.roleKey === "SUPERUSER") {
    const all = await companiesRepo.findAllActive();
    return all.map((c) => c.id);
  }
  return session.user.companyIds;
}

/** CRM page's default "All Contacts" view. Hierarchy redesign phase 4:
 * Director/Superuser/Marketing see every contact in their allowed companies
 * (unchanged). A Call Center Agent sees only contacts assigned to them. A
 * Call Center Manager sees only contacts tied to campaigns they own, plus
 * contacts assigned to their own agents (see findManyByManagerScope). This
 * is an intentional, real tightening versus the previous "anyone with
 * company access sees every company contact" behavior — confirmed with the
 * product owner knowing it means an Agent/Manager with nothing assigned yet
 * will see an empty list until leads are assigned or campaigns are owned. */
export async function listContactsForCurrentUser() {
  const session = await requireSession();
  const companyIds = await getAllowedCompanyIds(session);
  if (session.user.roleKey === "CALL_CENTER_AGENT") {
    return contactsRepo.findManyByAssignedUserId(companyIds, session.user.id);
  }
  if (session.user.roleKey === "CALL_CENTER_LEAD") {
    return contactsRepo.findManyByManagerScope(companyIds, session.user.id);
  }
  return contactsRepo.findManyByCompanyIds(companyIds);
}

/** CRM page's "Manual Leads" filter: contacts never linked to any campaign,
 * scoped to the same allowed-company rule as the default "All Contacts" view,
 * with the same phase 4 Agent/Manager narrowing applied. */
export async function listManualContactsForCurrentUser() {
  const session = await requireSession();
  const companyIds = await getAllowedCompanyIds(session);
  if (session.user.roleKey === "CALL_CENTER_AGENT") {
    return contactsRepo.findManualByAssignedUserId(companyIds, session.user.id);
  }
  if (session.user.roleKey === "CALL_CENTER_LEAD") {
    return contactsRepo.findManualByManagerScope(companyIds, session.user.id);
  }
  return contactsRepo.findManualByCompanyIds(companyIds);
}

/** Manager-Based Team Isolation: direct record access must enforce the same
 * ownership boundary as the list views (listContactsForCurrentUser), not
 * just company access — otherwise a Manager could fetch a contact (and its
 * full activity history) belonging to a different Manager's team purely by
 * knowing or guessing its id, bypassing every list-level filter. Uses the
 * exact same "owns the campaign, or owns the assigned agent" definition as
 * findManyByManagerScope. Director/Superuser/Marketing/Agent are unaffected
 * — only CALL_CENTER_LEAD gets this extra check. */
export async function getContact(id: string) {
  const session = await requireSession();
  const contact = await contactsRepo.findById(id);
  if (!contact) return undefined;
  await assertCompanyAccess(contact.companyId);
  if (session.user.roleKey === "CALL_CENTER_LEAD") {
    const owned = await contactsRepo.isInManagerScope(id, session.user.id);
    if (!owned) throw new UnauthorizedError("You don't have access to that contact.");
  }
  // Closes the same bypass the list views (listContactsForCurrentUser)
  // already prevent: company access alone let an agent fetch a lead's full
  // detail/activity history by guessing/knowing its id directly, even if it
  // wasn't assigned to them and so never appeared in their own queue.
  if (session.user.roleKey === "CALL_CENTER_AGENT" && contact.assignedUserId !== session.user.id) {
    throw new UnauthorizedError("You don't have access to that contact.");
  }
  const recentActivities = await activitiesRepo.findRecentByContactId(id);
  return { contact, activities: recentActivities };
}

/** Creates a contact. When the caller doesn't specify an owner at all
 * (assignedUserId left undefined — the CRM "New Contact" form never passes
 * one), the contact is automatically assigned via company Round Robin and
 * an AUTO_ASSIGNMENT activity is logged, atomically with the insert. If the
 * caller explicitly passes assignedUserId (including null), that's
 * respected as-is and Round Robin is skipped.
 *
 * Manager-Based Team Isolation: company Round Robin draws from every Online
 * agent in the company, regardless of manager — fine for Director/Superuser/
 * Marketing (who have company-wide reach by design), but a Manager creating
 * a standalone lead this way could have it land on a DIFFERENT Manager's
 * agent, leaking it outside their own team. So for a CALL_CENTER_LEAD
 * caller, auto-assignment is skipped entirely and the lead is left
 * Unassigned — the same "don't auto-assign, leave Unassigned until Manual/
 * Auto Assign" rule already used for campaign leads (see
 * campaigns.ts's importCampaignMembers). The Manager then uses the existing,
 * already team-scoped Manual Assign or (for campaign leads) Auto Assign to
 * place it with their own Online agent. */
/** Phase 3 of centralized phone normalization (see lib/phone.ts) — shared by
 * createContact/updateContactCore below. Only ever called when a country
 * was actually provided (every OTHER existing caller of those two functions
 * — CSV import, WhatsApp's contact creation, campaign-lead creation — omits
 * `country` entirely, so this never runs for them; behavior for those
 * callers is completely unchanged). Returns the phone to actually persist:
 * the raw value unchanged if empty (nothing to normalize), or the
 * normalized E.164 string. Throws a clear, specific Error — same convention
 * as every other validation in this file — on an invalid/ambiguous number,
 * rather than silently storing an un-normalized or partially-wrong value. */
function resolvePhoneToStore(phone: string | null | undefined, country: CountryCode | undefined): string | null {
  if (!phone || !phone.trim()) return phone ?? null;
  if (!country) return phone; // no country given — can't normalize, store as typed (matches today's behavior)

  const result = normalizePhoneToE164(phone, country);
  if (!result.ok) {
    if (result.reason === "INVALID") throw new Error(`"${phone}" isn't a valid phone number for the selected country.`);
    // AMBIGUOUS_NO_COUNTRY can't actually happen here (a country was given),
    // but handled defensively rather than assumed impossible.
    throw new Error(`Select a country to save "${phone}" as a phone number.`);
  }
  return result.e164;
}

/** Pure duplicate-phone matching — the one piece of real logic behind the
 * Add/Edit Contact form's duplicate warning, deliberately extracted so it's
 * unit-testable without a database or session (see contacts.test.ts), same
 * convention as this codebase's other pure decision functions (e.g.
 * zadarmaExtensionOnboarding.ts's evaluateReactivation). Takes the NEW
 * contact's already-normalized E.164 number and a list of EXISTING
 * candidates whose raw phone values may still be in any legacy format
 * (never rewritten — see schema.ts's doc comment on contacts.phone): each
 * candidate is normalized here, on the fly, using the company's own default
 * country as a best-effort assumption; a candidate whose value still can't
 * be normalized is silently skipped — never guessed, never a crash. Returns
 * the first real match, or null if none. */
export function findDuplicatePhoneMatch(
  newE164: string,
  candidates: { id: string; name: string; phone: string | null }[],
  companyCountry: CountryCode | undefined
): { id: string; name: string } | null {
  for (const candidate of candidates) {
    if (!candidate.phone) continue;
    const normalized = normalizePhoneToE164(candidate.phone, companyCountry);
    if (normalized.ok && normalized.e164 === newE164) return { id: candidate.id, name: candidate.name };
  }
  return null;
}

/** The Add/Edit Contact form's "is this phone already used in this
 * company?" pre-check — called BEFORE createContact/updateContactCore, so a
 * detected duplicate never gets created in the first place (the caller
 * shows a warning and only proceeds, with `confirmDuplicate`, on explicit
 * confirmation). Returns null (no warning) whenever the phone itself can't
 * be normalized yet (empty/invalid/ambiguous) — that case is reported
 * separately, by createContact/updateContactCore's own validation, not
 * duplicated here. Company-scoped exactly like every other contact lookup;
 * `excludeContactId` is what makes editing a contact's own unchanged number
 * never match against itself. */
export async function checkDuplicatePhoneForCompany(
  companyId: string,
  rawPhone: string,
  country: CountryCode | undefined,
  excludeContactId?: string
): Promise<{ id: string; name: string } | null> {
  await assertCompanyAccess(companyId);
  if (!rawPhone.trim()) return null;

  const normalized = normalizePhoneToE164(rawPhone, country);
  if (!normalized.ok) return null;

  const candidates = await contactsRepo.findPhoneCandidatesByCompanyId(companyId, excludeContactId);
  return findDuplicatePhoneMatch(normalized.e164, candidates, country);
}

/** Phase 7 — the email equivalent of findDuplicatePhoneMatch above. An
 * email address has no formatting ambiguity the way a phone number does
 * (no country, no local-vs-international distinction) — "canonical form"
 * is simply trim + lowercase, which normalizeEmail below already does and
 * already did correctly before this phase (reused as-is from CSV import's
 * own dedup, never duplicated). Exported for tests, same convention as
 * findDuplicatePhoneMatch. */
export function findDuplicateEmailMatch(
  newEmail: string,
  candidates: { id: string; name: string; email: string | null }[]
): { id: string; name: string } | null {
  const normalizedNew = normalizeEmail(newEmail);
  if (!normalizedNew) return null;
  for (const candidate of candidates) {
    if (normalizeEmail(candidate.email) === normalizedNew) return { id: candidate.id, name: candidate.name };
  }
  return null;
}

/** The email equivalent of checkDuplicatePhoneForCompany above — used by
 * email.ts's createContactAndLinkConversation (the Unassigned Email
 * Inbox's "create new contact" step) BEFORE actually creating anything, so
 * a detected duplicate never gets created in the first place. Company-
 * scoped exactly like every other contact lookup; `excludeContactId` is
 * what makes editing a contact's own unchanged email never match against
 * itself. */
export async function checkDuplicateEmailForCompany(
  companyId: string,
  rawEmail: string,
  excludeContactId?: string
): Promise<{ id: string; name: string } | null> {
  await assertCompanyAccess(companyId);
  if (!normalizeEmail(rawEmail)) return null;

  const candidates = await contactsRepo.findEmailCandidatesByCompanyId(companyId, excludeContactId);
  return findDuplicateEmailMatch(rawEmail, candidates);
}

export async function createContact(input: {
  companyId: string;
  name: string;
  businessName?: string | null;
  phone?: string | null;
  email?: string | null;
  leadSource?: string | null;
  pipelineStageId: string;
  assignedUserId?: string | null;
  /** Only ever passed by the Add Contact form (see crm/actions.ts) — every
   * other existing caller omits this, leaving phone handling completely
   * unchanged for them. */
  country?: CountryCode;
}) {
  const session = await assertCompanyAccess(input.companyId);
  if (input.assignedUserId !== undefined) {
    await assertAssignableUser(input.assignedUserId);
    await assertManagerCanAssign(session, input.assignedUserId, input.companyId, null);
  }
  const phoneToStore = resolvePhoneToStore(input.phone, input.country);

  return contactsRepo.withTransaction(async (tx) => {
    let assignedUserId = input.assignedUserId ?? null;
    let autoAssignedName: string | null = null;

    if (input.assignedUserId === undefined && session.user.roleKey !== "CALL_CENTER_LEAD") {
      const [picked] = await roundRobinService.pickNextAgents(tx, input.companyId, 1);
      if (picked) {
        assignedUserId = picked;
        autoAssignedName = (await usersRepo.findById(picked))?.fullName ?? null;
      }
    }

    const contact = await contactsRepo.create(
      {
        companyId: input.companyId,
        name: input.name,
        businessName: input.businessName,
        phone: phoneToStore,
        email: input.email,
        leadSource: input.leadSource,
        pipelineStageId: input.pipelineStageId,
        assignedUserId,
        // Manager-Based Team Isolation: stamps the creator's own id as
        // owner whenever a Manager creates the lead — this is what keeps it
        // visible in their own CRM list/stats/KPIs (via
        // findManyByManagerScope's managerId OR-condition) even while
        // Unassigned and campaign-less. Left null for every other role,
        // same as today.
        managerId: session.user.roleKey === "CALL_CENTER_LEAD" ? session.user.id : null,
      },
      tx
    );

    if (assignedUserId && autoAssignedName) {
      await activitiesRepo.create(tx, {
        companyId: input.companyId,
        contactId: contact.id,
        type: "AUTO_ASSIGNMENT",
        channel: null,
        outcome: autoAssignedName,
        notes: null,
        createdBy: session.user.id,
      });
    }

    return contact;
  });
}

const MAX_IMPORT_ROWS = 500;

function normalizeEmail(email: string | null | undefined): string | null {
  const trimmed = (email ?? "").trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/** CSV/Excel import (CRM "Import Excel/CSV"): the client already parsed and
 * previewed the file, so this only re-validates (never trust client input)
 * and bulk-inserts. Every row lands in the same company/stage — one row's
 * bad data doesn't block the rest, since invalid rows are filtered out
 * before this is called (see CrmClient's import preview step). */
/** Bulk create — used by both the CRM's own "Import Excel/CSV" (Round Robin
 * applies, same as a single manual contact) and, with `skipRoundRobin: true`,
 * by campaignsService.importCampaignMembers() for the Manage Campaigns CSV
 * import: campaign leads must land Unassigned so the campaign's manager can
 * distribute them manually or via the manager-scoped "Auto Assign Leads"
 * Round Robin, never the company-level one. When Round Robin does apply,
 * every newly created row gets it (same per-company cursor as createContact —
 * one lock acquisition for the whole batch, so a 20-row import distributes
 * fairly across agents in one atomic pass, not 20 separate races). */
/** One row whose phone couldn't be normalized — `row` is its 1-indexed
 * position within the uploaded file's data rows (header excluded), `phone`
 * is exactly what was typed/pasted in that cell. Returned only to the
 * authenticated caller who uploaded the file (the import-result UI), never
 * written to a server console.log/console.error anywhere in this module —
 * confirmed by grep, not assumed. */
export type ImportPhoneReviewItem = { row: number; phone: string };

export type ImportContactsResult = {
  totalRows: number;
  created: number;
  duplicatesInFile: number;
  duplicatesExisting: number;
  phoneNeedsReview: number;
  phoneReviewItems: ImportPhoneReviewItem[];
  contactIds: string[];
};

/** Phase 4 of centralized phone normalization (see lib/phone.ts) — the bulk-
 * import counterpart to resolvePhoneToStore above. Deliberately never
 * throws (unlike the single-contact form, a 500-row import can't fail the
 * whole file over one bad phone): an invalid/ambiguous number is reported
 * back via `needsReview`, and the row is still imported with its phone left
 * blank rather than silently storing a wrong/partial value or dropping the
 * lead entirely. */
export function resolveImportRowPhone(phone: string | null | undefined, country: CountryCode | undefined): { phone: string | null; needsReview: boolean } {
  const trimmed = (phone ?? "").trim();
  if (!trimmed) return { phone: null, needsReview: false };
  const result = normalizePhoneToE164(trimmed, country);
  if (!result.ok) return { phone: null, needsReview: true };
  return { phone: result.e164, needsReview: false };
}

export async function importContacts(
  companyId: string,
  pipelineStageId: string,
  rows: Array<{
    name: string;
    businessName?: string | null;
    phone?: string | null;
    email?: string | null;
    leadSource?: string | null;
    /** 1-indexed position of this row within the uploaded file's data rows
     * (header excluded) — used only to build phoneReviewItems so a flagged
     * row can be traced back to the original file; never affects import
     * order, assignment, or dedup logic. Defaults to this row's own
     * position within `rows` when the caller omits it. */
    row?: number;
  }>,
  options?: { skipRoundRobin?: boolean }
): Promise<ImportContactsResult> {
  const session = await assertCompanyAccess(companyId);
  const totalRows = rows.length;
  const empty: ImportContactsResult = {
    totalRows,
    created: 0,
    duplicatesInFile: 0,
    duplicatesExisting: 0,
    phoneNeedsReview: 0,
    phoneReviewItems: [],
    contactIds: [],
  };
  if (rows.length === 0) return empty;
  if (rows.length > MAX_IMPORT_ROWS) throw new Error(`Can't import more than ${MAX_IMPORT_ROWS} contacts at once.`);

  // Client already re-validates/previews before calling this (never trust
  // client input), so this is a defensive re-check, not the primary filter.
  const validRows = rows.filter((r) => r.name.trim().length > 0);
  if (validRows.length === 0) return empty;

  // Requirement: the country used to normalize phones is "verified server-
  // side" — always re-derived here from this company's OWN configured
  // country (see services/companies.ts's setCompanyCountry), never trusted
  // from any caller/client input. A company with no country configured yet
  // simply can't normalize a local-format number (see
  // resolveImportRowPhone/normalizePhoneToE164's own "never guess" rule) —
  // an already-international number in the file still normalizes correctly
  // regardless, since it never needed a country to begin with.
  const company = await companiesRepo.findById(companyId);
  const country = (company?.country as CountryCode | null) ?? undefined;

  // Duplicate check, scoped to this company only (never compared across
  // companies — a shared email/phone in a different company is not a
  // duplicate under current business rules): first collapse repeats within
  // the file itself, then drop anything matching a contact that already
  // exists here. Matching is by normalized email OR phone; a row with
  // neither never matches anything, since there's nothing reliable to
  // compare. Existing contacts are only ever skipped, never overwritten.
  const existing = await contactsRepo.findEmailsAndPhonesByCompanyId(companyId);
  const existingEmails = new Set(existing.map((c) => normalizeEmail(c.email)).filter((v): v is string => v !== null));
  // E.164-based, not digit-only: a historical contact's phone is never
  // rewritten (see schema.ts's doc comment on contacts.phone), so it's
  // normalized here, on the fly, using this same company's default country
  // as a best-effort assumption — a legacy value that still can't be
  // normalized under that assumption is silently excluded from this Set,
  // never guessed, never a crash (same principle already proven in
  // Phases 1-3's own tests).
  const existingPhonesE164 = new Set(
    existing
      .map((c) => (c.phone ? normalizePhoneToE164(c.phone, country) : null))
      .filter((r): r is { ok: true; e164: string; country?: CountryCode } => r !== null && r.ok)
      .map((r) => r.e164)
  );

  const seenEmails = new Set<string>();
  const seenPhones = new Set<string>();
  let duplicatesInFile = 0;
  let duplicatesExisting = 0;
  let phoneNeedsReview = 0;
  const phoneReviewItems: ImportPhoneReviewItem[] = [];
  const dedupedRows: { name: string; businessName?: string | null; phone: string | null; email?: string | null; leadSource?: string | null }[] = [];

  validRows.forEach((r, index) => {
    const email = normalizeEmail(r.email);
    const { phone, needsReview } = resolveImportRowPhone(r.phone, country);
    if (needsReview) {
      phoneNeedsReview++;
      phoneReviewItems.push({ row: r.row ?? index + 1, phone: (r.phone ?? "").trim() });
    }

    if (email || phone) {
      const inFile = (email !== null && seenEmails.has(email)) || (phone !== null && seenPhones.has(phone));
      if (inFile) {
        duplicatesInFile++;
        return;
      }
      const inDb = (email !== null && existingEmails.has(email)) || (phone !== null && existingPhonesE164.has(phone));
      if (inDb) {
        duplicatesExisting++;
        return;
      }
      if (email) seenEmails.add(email);
      if (phone) seenPhones.add(phone);
    }
    dedupedRows.push({ name: r.name, businessName: r.businessName, phone, email: r.email, leadSource: r.leadSource });
  });

  if (dedupedRows.length === 0) {
    return { totalRows, created: 0, duplicatesInFile, duplicatesExisting, phoneNeedsReview, phoneReviewItems, contactIds: [] };
  }

  return contactsRepo.withTransaction(async (tx) => {
    // Manager-Based Team Isolation: same reasoning as createContact above —
    // a Manager's own CSV import must never draw from the company-wide
    // Round Robin pool (could land a lead on a different Manager's agent).
    const skipRoundRobin = options?.skipRoundRobin || session.user.roleKey === "CALL_CENTER_LEAD";
    const assignments = skipRoundRobin ? [] : await roundRobinService.pickNextAgents(tx, companyId, dedupedRows.length);

    // Manager-Based Team Isolation: same stamping as createContact — when a
    // Manager is the one importing (standalone CRM CSV import, or their own
    // campaign's CSV import via importCampaignMembers, which already
    // verifies they own that campaign), every imported row is owned by
    // them. For a campaign import this is additive to the existing
    // campaign-ownership visibility path, not a replacement for it.
    const managerId = session.user.roleKey === "CALL_CENTER_LEAD" ? session.user.id : null;

    const created = await contactsRepo.createMany(
      dedupedRows.map((r, i) => ({
        companyId,
        pipelineStageId,
        name: r.name.trim(),
        businessName: r.businessName?.trim() || null,
        phone: r.phone,
        email: r.email?.trim() || null,
        leadSource: r.leadSource?.trim() || null,
        assignedUserId: assignments[i] ?? null,
        managerId,
      })),
      tx
    );

    if (assignments.length > 0) {
      const uniqueAgentIds = [...new Set(assignments)];
      const agents = await Promise.all(uniqueAgentIds.map((id) => usersRepo.findById(id)));
      const nameById = new Map(uniqueAgentIds.map((id, i) => [id, agents[i]?.fullName ?? "Unknown"]));

      await activitiesRepo.createMany(
        tx,
        created.map((c, i) => ({
          companyId,
          contactId: c.id,
          type: "AUTO_ASSIGNMENT",
          channel: null,
          outcome: nameById.get(assignments[i]) ?? "Unknown",
          notes: null,
          createdBy: session.user.id,
        }))
      );
    }

    return {
      totalRows,
      created: created.length,
      duplicatesInFile,
      duplicatesExisting,
      phoneNeedsReview,
      phoneReviewItems,
      contactIds: created.map((c) => c.id),
    };
  });
}

export async function updateContactCore(
  id: string,
  input: {
    name: string;
    businessName?: string | null;
    phone?: string | null;
    email?: string | null;
    leadSource?: string | null;
    /** Only ever passed by the Edit Contact form — every other existing
     * caller omits this, leaving phone handling completely unchanged. */
    country?: CountryCode;
  }
) {
  const companyId = await contactsRepo.findCompanyIdById(id);
  if (!companyId) throw new UnauthorizedError("Contact not found.");
  await assertCompanyAccess(companyId);
  const phoneToStore = resolvePhoneToStore(input.phone, input.country);
  return contactsRepo.update(id, {
    name: input.name,
    businessName: input.businessName,
    phone: phoneToStore,
    email: input.email,
    leadSource: input.leadSource,
  });
}

/** The CRM page's "Classify contact" panel: updates the contact's pipeline
 * position/ownership/next action AND appends the corresponding Activity, in
 * one transaction — matches guide §11's "update Contact + append Activity"
 * flow. Never partially applies: either both happen or neither does. */
export async function classifyContact(
  id: string,
  input: {
    pipelineStageId: string;
    assignedUserId: string | null;
    nextAction: string | null;
    followUpAt: Date | null;
    activityType: string;
    activityChannel: string;
    outcome: string;
    notes: string | null;
  }
) {
  const session = await requireSession();
  const existing = await contactsRepo.findById(id);
  if (!existing) throw new UnauthorizedError("Contact not found.");
  const companyId = existing.companyId;
  await assertCompanyAccess(companyId);
  // Manager-Based Team Isolation — same gap-closing check as assignContact's
  // own doc comment: confirms the caller can touch THIS contact at all
  // before assertManagerCanAssign below even considers the new assignee.
  if (session.user.roleKey === "CALL_CENTER_LEAD") {
    const owned = await contactsRepo.isInManagerScope(id, session.user.id);
    if (!owned) throw new UnauthorizedError("You don't have access to that contact.");
  }
  await assertManagerCanAssign(session, input.assignedUserId, companyId, existing.assignedUserId);
  await assertAssignableUser(input.assignedUserId);

  return contactsRepo.withTransaction(async (tx) => {
    const now = new Date();
    const contact = await contactsRepo.updateInTx(tx, id, {
      pipelineStageId: input.pipelineStageId,
      assignedUserId: input.assignedUserId,
      nextAction: input.nextAction,
      followUpAt: input.followUpAt,
      lastContactAt: now,
    });
    const activity = await activitiesRepo.create(tx, {
      companyId,
      contactId: id,
      type: input.activityType,
      channel: input.activityChannel,
      outcome: input.outcome,
      notes: input.notes,
      createdBy: session.user.id,
    });
    return { contact, activity };
  });
}

/** Kanban board's "move card to another column" action: changes only the
 * contact's stage and logs a STATUS_CHANGE activity — lighter than
 * classifyContact() which also captures channel/notes/next-action for a
 * full logged interaction. */
export async function moveContactStage(id: string, pipelineStageId: string) {
  const session = await requireSession();
  const companyId = await contactsRepo.findCompanyIdById(id);
  if (!companyId) throw new UnauthorizedError("Contact not found.");
  await assertCompanyAccess(companyId);

  const stage = await pipelineStagesRepo.findById(pipelineStageId);
  if (!stage) throw new Error("Stage not found.");

  return contactsRepo.withTransaction(async (tx) => {
    const contact = await contactsRepo.updateInTx(tx, id, { pipelineStageId });
    const activity = await activitiesRepo.create(tx, {
      companyId,
      contactId: id,
      type: "STATUS_CHANGE",
      channel: null,
      outcome: stage.key,
      notes: null,
      createdBy: session.user.id,
    });
    return { contact, activity };
  });
}

/** Lead management workflow Step 3: moves a Lost contact back into the
 * active pipeline. "Reopening" is never a separate flag to clear —
 * membership in LOST_STAGE_KEYS is the one and only signal anywhere in the
 * app that a contact is lost (see pipeline.ts), so reopening is just an
 * ordinary stage move, logged the exact same way moveContactStage logs any
 * other one. Picks up where the lead actually left off rather than
 * resetting progress: scans the recent activity trail for the last real
 * stage this contact held before being marked Lost — classifyContact and
 * moveContactStage both already store the stage they moved TO in an
 * activity's `outcome` field, so the first non-Lost, valid-stage outcome
 * found (most-recent-first) is where it was headed before the loss. Falls
 * back to the pipeline's first stage only if no such entry turns up in the
 * recent trail (e.g. an unusually old contact, or one whose history predates
 * this feature). */
export async function reopenContact(id: string) {
  const session = await requireSession();
  const existing = await contactsRepo.findById(id);
  if (!existing) throw new UnauthorizedError("Contact not found.");
  const companyId = existing.companyId;
  await assertCompanyAccess(companyId);
  if (!LOST_KEY_SET.has(existing.stageKey)) throw new Error("Only a Lost contact can be reopened.");

  const recentActivities = await activitiesRepo.findRecentByContactId(id);
  const priorStageKey = recentActivities.find(
    (a) => a.outcome && VALID_STAGE_KEYS.has(a.outcome) && !LOST_KEY_SET.has(a.outcome)
  )?.outcome as Stage | undefined;

  const stages = await pipelineStagesRepo.findDefaultPipelineStages();
  const targetStage = (priorStageKey && stages.find((s) => s.key === priorStageKey)) || stages[0];
  if (!targetStage) throw new Error("No pipeline stages are configured — contact an administrator.");

  return contactsRepo.withTransaction(async (tx) => {
    const contact = await contactsRepo.updateInTx(tx, id, { pipelineStageId: targetStage.id });
    const activity = await activitiesRepo.create(tx, {
      companyId,
      contactId: id,
      type: "STATUS_CHANGE",
      channel: null,
      outcome: targetStage.key,
      notes: "Reopened from Lost",
      createdBy: session.user.id,
    });
    return { contact, activity };
  });
}

/** Quick standalone "reassign this contact" action — lighter than
 * classifyContact() for when you just want to change the owner without
 * logging a full interaction (channel/stage/notes).
 *
 * Manager-Based Team Isolation, closing a real gap: assertManagerCanAssign
 * below only validates the NEW assignee is on the caller's own team — it
 * never confirmed the caller was even allowed to touch this EXISTING
 * contact in the first place. getContact() already enforces this via
 * isInManagerScope for reads; this is the identical check for the write
 * path, so a Manager can't reassign another Manager's campaign lead to
 * their own team by calling this action directly with a tampered id, even
 * though the UI never shows them that id to begin with. */
export async function assignContact(id: string, assignedUserId: string | null) {
  const session = await requireSession();
  const existing = await contactsRepo.findById(id);
  if (!existing) throw new UnauthorizedError("Contact not found.");
  const companyId = existing.companyId;
  await assertCompanyAccess(companyId);
  if (session.user.roleKey === "CALL_CENTER_LEAD") {
    const owned = await contactsRepo.isInManagerScope(id, session.user.id);
    if (!owned) throw new UnauthorizedError("You don't have access to that contact.");
  }
  await assertManagerCanAssign(session, assignedUserId, companyId, existing.assignedUserId);
  await assertAssignableUser(assignedUserId);

  const agentName = assignedUserId ? (await usersRepo.findById(assignedUserId))?.fullName ?? null : null;

  return contactsRepo.withTransaction(async (tx) => {
    const contact = await contactsRepo.updateInTx(tx, id, { assignedUserId });
    const activity = await activitiesRepo.create(tx, {
      companyId,
      contactId: id,
      type: "ASSIGNMENT",
      channel: null,
      outcome: agentName ?? "Unassigned",
      notes: null,
      createdBy: session.user.id,
    });
    return { contact, activity };
  });
}

/** Lightweight companion to classifyContact() for the common case of "just log
 * a note" — updates lastContactAt and appends a NOTE activity, but leaves
 * stage/owner/next-action untouched. Still one transaction, same guarantee:
 * either both happen or neither does. */
export async function addNote(id: string, notes: string) {
  const session = await requireSession();
  const companyId = await contactsRepo.findCompanyIdById(id);
  if (!companyId) throw new UnauthorizedError("Contact not found.");
  await assertCompanyAccess(companyId);

  return contactsRepo.withTransaction(async (tx) => {
    const contact = await contactsRepo.updateInTx(tx, id, { lastContactAt: new Date() });
    const activity = await activitiesRepo.create(tx, {
      companyId,
      contactId: id,
      type: "NOTE",
      channel: null,
      outcome: null,
      notes,
      createdBy: session.user.id,
    });
    return { contact, activity };
  });
}
