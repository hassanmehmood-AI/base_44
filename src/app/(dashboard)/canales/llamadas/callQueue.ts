import type { ContactWithJoins } from "@/server/repositories/contacts";

/** "Customers to Call" priority ordering — applied ONLY to this page's own
 * queue construction (see page.tsx), never to the shared
 * listContactsForCurrentUser()/repository functions those other pages
 * (CRM, WhatsApp, Email, Social Media) also call. Changing the shared
 * repo-level ORDER BY would have silently reordered every one of those
 * other contact lists too — this is deliberately a page-local concern
 * instead.
 *
 * Authorization/company isolation is NOT this function's job and is never
 * re-implemented here: by the time `contacts` reaches this function, it has
 * already passed through listContactsForCurrentUser()'s role-based scoping
 * (agent/manager/company), so this only ever re-orders an already-authorized
 * list — it can reorder, but never add or remove, which contacts are visible
 * to the calling agent.
 *
 * Currently applied in-memory (JS sort) rather than as a SQL ORDER BY,
 * because the queue this page renders is NOT currently paginated at the
 * database level (see LlamadasClient.tsx: the full searchedQueue is
 * rendered with no .slice()/LIMIT/OFFSET) — sorting the full, already-
 * fetched list in memory is correct and sufficient today.
 *
 * IMPORTANT for future work: if real database-level pagination (LIMIT/
 * OFFSET, or a paginated query) is ever added to this queue, this sort MUST
 * be moved into the SQL query (a `CASE WHEN ... THEN 0/1/2 END, ...`
 * ORDER BY clause in the repository layer) and run BEFORE the LIMIT/OFFSET
 * is applied — otherwise each page would only be sorted within itself
 * (e.g. page 2 could show older overdue contacts than ones buried on page
 * 3), not across the whole queue. This in-memory approach is only correct
 * because — and only for as long as — the full list is fetched at once. */

/** UTC calendar-day comparison, NOT a raw timestamp comparison — a contact
 * due at Nov 21 17:00 UTC must still count as "due today" even when `now`
 * is Nov 21 10:00 UTC (a later time-of-day on the same calendar day), which
 * a naive `followUpAt <= now` check would have wrongly excluded. "Today" is
 * defined as the server's own UTC calendar day (see the implementation
 * plan's explicit tradeoff note: there is no per-company timezone concept
 * anywhere in this app today — this matches how followUpAt is already
 * parsed/stored elsewhere, e.g. crm/actions.ts's `new Date(input.followUpAt)`,
 * rather than inventing a different timezone rule just for sorting).
 * Exported so this one meaningful decision has direct, isolated test
 * coverage, same convention as this codebase's other pure helpers
 * (e.g. zadarmaCallEvents.ts's phonesMatch). */
export function isDueTodayOrOverdue(followUpAt: Date | null, now: Date): boolean {
  if (!followUpAt) return false;
  const followUpDay = Date.UTC(followUpAt.getUTCFullYear(), followUpAt.getUTCMonth(), followUpAt.getUTCDate());
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return followUpDay <= today;
}

/** The three-group priority order from the client's requirement:
 *   1. Follow-up due today or overdue (oldest/most-overdue due date first)
 *   2. New leads not already in group 1 (newest created first)
 *   3. Everything else (newest created first, matching every other contact
 *      list's existing default order — no surprise change for contacts
 *      outside the two priority groups)
 * Group membership is evaluated in this exact priority order and is
 * mutually exclusive — a contact that is BOTH overdue AND a New Lead lands
 * in group 1 only, never counted twice and never placed in group 2 instead.
 * A stable sort (Array.prototype.sort, specified stable since ES2019) is
 * relied on for the final within-group tie-break when two contacts share
 * the exact same followUpAt/createdAt, so the result is fully deterministic
 * across repeated calls on the same input — never reordering two otherwise-
 * tied contacts differently between page loads. */
export function sortCallQueue(contacts: ContactWithJoins[], now: Date): ContactWithJoins[] {
  const dueGroup: ContactWithJoins[] = [];
  const newLeadGroup: ContactWithJoins[] = [];
  const restGroup: ContactWithJoins[] = [];

  for (const contact of contacts) {
    const followUpAt = contact.followUpAt ? new Date(contact.followUpAt) : null;
    if (isDueTodayOrOverdue(followUpAt, now)) {
      dueGroup.push(contact);
    } else if (contact.stageKey === "NUEVO_LEAD") {
      newLeadGroup.push(contact);
    } else {
      restGroup.push(contact);
    }
  }

  dueGroup.sort((a, b) => new Date(a.followUpAt as Date).getTime() - new Date(b.followUpAt as Date).getTime());
  newLeadGroup.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  restGroup.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  return [...dueGroup, ...newLeadGroup, ...restGroup];
}
