import { test } from "node:test";
import assert from "node:assert/strict";
import { isDueTodayOrOverdue, sortCallQueue } from "./callQueue";
import type { ContactWithJoins } from "@/server/repositories/contacts";

// Pure in-memory tests — no database, no network, no auth call. These only
// exercise sortCallQueue's own grouping/ordering logic on an already-
// authorized list, exactly as it receives one from page.tsx in production.

let nextId = 1;
function makeContact(overrides: Partial<ContactWithJoins> & { id?: string } = {}): ContactWithJoins {
  const id = overrides.id ?? `contact-${nextId++}`;
  return {
    id,
    companyId: "company-1",
    name: overrides.name ?? id,
    businessName: null,
    phone: "+15551234567",
    email: null,
    assignedUserId: null,
    managerId: null,
    leadSource: null,
    pipelineStageId: "stage-1",
    lastContactAt: null,
    nextAction: null,
    followUpAt: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    companyName: "Test Co",
    stageKey: "CONTACTADO",
    assignedUserName: null,
    ...overrides,
  } as ContactWithJoins;
}

const NOW = new Date("2026-11-21T10:00:00.000Z"); // 10 AM UTC, Nov 21

test("isDueTodayOrOverdue: a follow-up later TODAY (same UTC calendar day) counts as due, even though its time-of-day is later than `now`", () => {
  // The client's exact example: today is Nov 21, follow-up is Nov 21 5 PM,
  // current time is only 10 AM — must still be due today, not tomorrow.
  const followUpAt = new Date("2026-11-21T17:00:00.000Z");
  assert.equal(isDueTodayOrOverdue(followUpAt, NOW), true);
});

test("isDueTodayOrOverdue: a follow-up from a previous UTC calendar day is overdue", () => {
  const followUpAt = new Date("2026-11-19T23:59:59.000Z");
  assert.equal(isDueTodayOrOverdue(followUpAt, NOW), true);
});

test("isDueTodayOrOverdue: a follow-up on a FUTURE UTC calendar day is NOT due yet", () => {
  const followUpAt = new Date("2026-11-22T00:00:01.000Z"); // one second into tomorrow
  assert.equal(isDueTodayOrOverdue(followUpAt, NOW), false);
});

test("isDueTodayOrOverdue: exact UTC day boundary — 23:59:59.999 today is due, 00:00:00.000 tomorrow is not", () => {
  assert.equal(isDueTodayOrOverdue(new Date("2026-11-21T23:59:59.999Z"), NOW), true);
  assert.equal(isDueTodayOrOverdue(new Date("2026-11-22T00:00:00.000Z"), NOW), false);
});

test("isDueTodayOrOverdue: a missing (null) follow-up date is never due", () => {
  assert.equal(isDueTodayOrOverdue(null, NOW), false);
});

test("sortCallQueue: Group 1 (due today/overdue) ranks above Group 2 (New Lead) ranks above Group 3 (everything else)", () => {
  const overdue = makeContact({ id: "overdue", followUpAt: new Date("2026-11-20T09:00:00.000Z") });
  const newLead = makeContact({ id: "new-lead", stageKey: "NUEVO_LEAD", createdAt: new Date("2026-11-21T08:00:00.000Z") });
  const normal = makeContact({ id: "normal", stageKey: "CONTACTADO" });

  const result = sortCallQueue([normal, newLead, overdue], NOW);
  assert.deepEqual(result.map((c) => c.id), ["overdue", "new-lead", "normal"]);
});

test("sortCallQueue: within Group 1, the OLDEST (most overdue) follow-up comes first", () => {
  const dueToday = makeContact({ id: "due-today", followUpAt: new Date("2026-11-21T08:00:00.000Z") });
  const overdueOneDay = makeContact({ id: "overdue-1d", followUpAt: new Date("2026-11-20T08:00:00.000Z") });
  const overdueOneWeek = makeContact({ id: "overdue-1w", followUpAt: new Date("2026-11-14T08:00:00.000Z") });

  const result = sortCallQueue([dueToday, overdueOneDay, overdueOneWeek], NOW);
  assert.deepEqual(result.map((c) => c.id), ["overdue-1w", "overdue-1d", "due-today"]);
});

test("sortCallQueue: within Group 2 (New Leads), the NEWEST created lead comes first", () => {
  const older = makeContact({ id: "older-lead", stageKey: "NUEVO_LEAD", createdAt: new Date("2026-11-19T00:00:00.000Z") });
  const newer = makeContact({ id: "newer-lead", stageKey: "NUEVO_LEAD", createdAt: new Date("2026-11-21T00:00:00.000Z") });

  const result = sortCallQueue([older, newer], NOW);
  assert.deepEqual(result.map((c) => c.id), ["newer-lead", "older-lead"]);
});

test("sortCallQueue: within Group 3 (remaining contacts), the NEWEST created contact comes first, matching every other contact list's existing default order", () => {
  const older = makeContact({ id: "older-rest", stageKey: "CLIENTE", createdAt: new Date("2026-11-10T00:00:00.000Z") });
  const newer = makeContact({ id: "newer-rest", stageKey: "CLIENTE", createdAt: new Date("2026-11-20T00:00:00.000Z") });

  const result = sortCallQueue([older, newer], NOW);
  assert.deepEqual(result.map((c) => c.id), ["newer-rest", "older-rest"]);
});

test("sortCallQueue: a contact with a FUTURE follow-up date is never placed in Group 1 — it's sorted as a normal/New Lead contact instead", () => {
  const futureFollowUp = makeContact({
    id: "future-followup",
    stageKey: "CONTACTADO",
    followUpAt: new Date("2026-12-01T00:00:00.000Z"),
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
  });
  const overdue = makeContact({ id: "overdue", followUpAt: new Date("2026-11-19T00:00:00.000Z") });

  const result = sortCallQueue([futureFollowUp, overdue], NOW);
  // The overdue contact must rank first; the future-follow-up contact must
  // NOT be treated as due just because it merely HAS a followUpAt set.
  assert.deepEqual(result.map((c) => c.id), ["overdue", "future-followup"]);
});

test("sortCallQueue: a contact with a MISSING follow-up date falls through to Group 2 (if a New Lead) or Group 3, never crashes, never silently becomes Group 1", () => {
  const noFollowUpNewLead = makeContact({ id: "no-followup-lead", stageKey: "NUEVO_LEAD", followUpAt: null });
  const noFollowUpNormal = makeContact({ id: "no-followup-normal", stageKey: "CLIENTE", followUpAt: null });

  const result = sortCallQueue([noFollowUpNormal, noFollowUpNewLead], NOW);
  assert.deepEqual(result.map((c) => c.id), ["no-followup-lead", "no-followup-normal"]);
});

test("sortCallQueue: a contact that is BOTH overdue AND a New Lead is placed in Group 1 only — never duplicated, never placed in Group 2 instead", () => {
  const overdueNewLead = makeContact({
    id: "overdue-new-lead",
    stageKey: "NUEVO_LEAD",
    followUpAt: new Date("2026-11-19T00:00:00.000Z"),
  });
  const plainNewLead = makeContact({ id: "plain-new-lead", stageKey: "NUEVO_LEAD", createdAt: new Date("2026-11-21T00:00:00.000Z") });

  const result = sortCallQueue([plainNewLead, overdueNewLead], NOW);
  assert.deepEqual(result.map((c) => c.id), ["overdue-new-lead", "plain-new-lead"]);
});

test("sortCallQueue: duplicate prevention — every input contact appears in the output EXACTLY once, count is preserved, no contact is dropped or cloned", () => {
  const contacts = [
    makeContact({ id: "a", followUpAt: new Date("2026-11-19T00:00:00.000Z") }),
    makeContact({ id: "b", stageKey: "NUEVO_LEAD" }),
    makeContact({ id: "c", stageKey: "CLIENTE" }),
    makeContact({ id: "d", stageKey: "NUEVO_LEAD", followUpAt: new Date("2026-11-18T00:00:00.000Z") }),
    makeContact({ id: "e" }),
  ];
  const result = sortCallQueue(contacts, NOW);
  assert.equal(result.length, contacts.length);
  const resultIds = result.map((c) => c.id).sort();
  const inputIds = contacts.map((c) => c.id).sort();
  assert.deepEqual(resultIds, inputIds);
  // No id appears more than once.
  assert.equal(new Set(result.map((c) => c.id)).size, contacts.length);
});

test("sortCallQueue: deterministic — sorting the exact same input twice produces the exact same order both times", () => {
  const contacts = [
    makeContact({ id: "a", followUpAt: new Date("2026-11-19T00:00:00.000Z") }),
    makeContact({ id: "b", stageKey: "NUEVO_LEAD", createdAt: new Date("2026-11-20T00:00:00.000Z") }),
    makeContact({ id: "c", stageKey: "CLIENTE", createdAt: new Date("2026-11-15T00:00:00.000Z") }),
    makeContact({ id: "d", followUpAt: new Date("2026-11-21T06:00:00.000Z") }),
    makeContact({ id: "e", stageKey: "NUEVO_LEAD", createdAt: new Date("2026-11-21T00:00:00.000Z") }),
  ];
  const first = sortCallQueue(contacts, NOW).map((c) => c.id);
  const second = sortCallQueue(contacts, NOW).map((c) => c.id);
  assert.deepEqual(first, second);
});

test("sortCallQueue: an empty queue returns an empty array without throwing", () => {
  assert.deepEqual(sortCallQueue([], NOW), []);
});
