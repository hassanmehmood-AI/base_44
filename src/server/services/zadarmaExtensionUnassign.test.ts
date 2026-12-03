import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateUnassign, evaluateAssignmentLocal, evaluateAssignment, isUniqueViolation, classifyError } from "./zadarmaExtensionOnboarding";
import { resolveExtensionHolderAt, estimateCallStartedAt, CALL_START_SKEW_MS } from "./zadarmaCallEvents";

// "Delete SIP" (unassign) / "Assign" decisions and in-progress-call
// attribution. Pure functions only — no database or network call is made.

const COMPANY_A = "11111111-1111-1111-1111-111111111111";
const COMPANY_B = "22222222-2222-2222-2222-222222222222";
const AGENT_1 = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const AGENT_2 = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

const activeRow = { status: "ACTIVE", companyId: COMPANY_A, userId: AGENT_1, sipExtension: "100" };

// ---------------------------------------------------------------------------
// evaluateUnassign
// ---------------------------------------------------------------------------

test("unassign: an ACTIVE extension whose company/agent match what was confirmed is allowed", () => {
  assert.deepEqual(evaluateUnassign({ row: activeRow, expectedCompanyId: COMPANY_A, expectedUserId: AGENT_1 }), { ok: true, status: "ACTIVE" });
});

test("unassign: a REVOKED extension is allowed too (decision 2)", () => {
  const r = evaluateUnassign({ row: { ...activeRow, status: "REVOKED" }, expectedCompanyId: COMPANY_A, expectedUserId: AGENT_1 });
  assert.deepEqual(r, { ok: true, status: "REVOKED" });
});

test("unassign: refused for PENDING / FAILED / FAILED_NEEDS_MANUAL_CHECK / already UNASSIGNED rows", () => {
  for (const status of ["PENDING", "FAILED", "FAILED_NEEDS_MANUAL_CHECK", "UNASSIGNED"]) {
    const r = evaluateUnassign({ row: { ...activeRow, status }, expectedCompanyId: COMPANY_A, expectedUserId: AGENT_1 });
    assert.equal(r.ok, false, status);
    if (!r.ok) assert.equal(r.reason, "not_unassignable", status);
  }
});

test("unassign: refused when the row has no SIP number yet", () => {
  const r = evaluateUnassign({ row: { ...activeRow, sipExtension: null }, expectedCompanyId: COMPANY_A, expectedUserId: AGENT_1 });
  assert.equal(r.ok, false);
});

test("unassign: refused for a missing row", () => {
  const r = evaluateUnassign({ row: undefined, expectedCompanyId: COMPANY_A, expectedUserId: AGENT_1 });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "not_found");
});

test("unassign: company isolation — a request naming another company is refused as stale, never applied", () => {
  const r = evaluateUnassign({ row: activeRow, expectedCompanyId: COMPANY_B, expectedUserId: AGENT_1 });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "stale");
});

test("unassign: a stale screen (extension already reassigned to another agent) is refused, never detaches the new agent", () => {
  const r = evaluateUnassign({ row: { ...activeRow, userId: AGENT_2 }, expectedCompanyId: COMPANY_A, expectedUserId: AGENT_1 });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "stale");
});

// ---------------------------------------------------------------------------
// evaluateAssignmentLocal / evaluateAssignment
// ---------------------------------------------------------------------------

const unassignedRow = { status: "UNASSIGNED", companyId: COMPANY_A, userId: null, sipExtension: "100" };
const okLocal = { row: unassignedRow, targetCompanyId: COMPANY_A, agentAssignable: true, agentAlreadyHasExtension: false };
const okRemote = { existsOnZadarmaAccount: true, reportedCallerId: "+34910000000", companyActiveNumber: "34910000000" };

test("assign: an UNASSIGNED extension, eligible agent, verified Caller ID → allowed", () => {
  assert.deepEqual(evaluateAssignment({ ...okLocal, ...okRemote }), { ok: true });
});

test("assign: only UNASSIGNED rows (with no agent) can be assigned", () => {
  for (const status of ["ACTIVE", "REVOKED", "PENDING", "FAILED"]) {
    const r = evaluateAssignmentLocal({ ...okLocal, row: { ...unassignedRow, status } });
    assert.equal(r.ok, false, status);
    if (!r.ok) assert.equal(r.reason, "not_unassigned", status);
  }
  const withAgent = evaluateAssignmentLocal({ ...okLocal, row: { ...unassignedRow, userId: AGENT_1 } });
  assert.equal(withAgent.ok, false);
});

test("assign: company isolation — can't be assigned into a different company", () => {
  const r = evaluateAssignmentLocal({ ...okLocal, targetCompanyId: COMPANY_B });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "wrong_company");
});

test("assign: a non-assignable agent (inactive / no company access / superuser) is refused", () => {
  const r = evaluateAssignmentLocal({ ...okLocal, agentAssignable: false });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "not_assignable");
});

test("assign: an agent who already holds an extension is refused", () => {
  const r = evaluateAssignmentLocal({ ...okLocal, agentAlreadyHasExtension: true });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "already_has_extension");
});

test("assign: refused when Zadarma no longer lists the extension", () => {
  const r = evaluateAssignment({ ...okLocal, ...okRemote, existsOnZadarmaAccount: false });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "not_found_on_account");
});

test("assign: a revoked-then-deleted extension (Caller ID cleared on Zadarma) is refused with a clear, no-change message", () => {
  for (const reported of [null, "", "External line", "unknown"]) {
    const r = evaluateAssignment({ ...okLocal, ...okRemote, reportedCallerId: reported });
    assert.equal(r.ok, false, String(reported));
    if (!r.ok) {
      assert.equal(r.reason, "caller_id_ambiguous");
      assert.match(r.message, /No Zadarma settings were changed/);
    }
  }
});

test("assign: a mismatched Caller ID is refused, never corrected automatically", () => {
  const r = evaluateAssignment({ ...okLocal, ...okRemote, reportedCallerId: "+34999999999" });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.reason, "caller_id_mismatch");
    assert.match(r.message, /No Zadarma settings were changed/);
  }
});

test("assign: refused when the company has no active number to verify against", () => {
  const r = evaluateAssignment({ ...okLocal, ...okRemote, companyActiveNumber: null });
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "no_number");
});

// ---------------------------------------------------------------------------
// Error handling — unique violations wrapped by drizzle, no query leakage
// ---------------------------------------------------------------------------

test("isUniqueViolation sees a 23505 wrapped in drizzle's DrizzleQueryError (.cause)", () => {
  const pgError = Object.assign(new Error("duplicate key value"), { code: "23505" });
  const wrapped = Object.assign(new Error("Failed query: update ... params: secret"), { cause: pgError });
  assert.equal(isUniqueViolation(pgError), true);
  assert.equal(isUniqueViolation(wrapped), true);
  assert.equal(isUniqueViolation(new Error("other")), false);
  assert.equal(isUniqueViolation(Object.assign(new Error("x"), { cause: { code: "23503" } })), false);
});

test("classifyError never surfaces a drizzle query message (SQL text + bound params)", () => {
  const original = console.error;
  console.error = () => {};
  try {
    const { message } = classifyError(new Error("Failed query: insert into zadarma_extensions ... params: ciphertext"));
    assert.doesNotMatch(message, /Failed query|params|ciphertext/);
  } finally {
    console.error = original;
  }
});

// ---------------------------------------------------------------------------
// In-progress call attribution (resolveExtensionHolderAt)
// ---------------------------------------------------------------------------

const t0 = new Date("2026-12-03T10:00:00Z");
const at = (secondsAfterT0: number) => new Date(t0.getTime() + secondsAfterT0 * 1000);

const unassignedEvent = {
  createdAt: at(60),
  fromStatus: "ACTIVE",
  fromUserId: AGENT_1,
  fromCompanyId: COMPANY_A,
  toStatus: "UNASSIGNED",
  toUserId: null,
  toCompanyId: COMPANY_A,
};
const assignedEvent = {
  createdAt: at(120),
  fromStatus: "UNASSIGNED",
  fromUserId: null,
  fromCompanyId: COMPANY_A,
  toStatus: "ACTIVE",
  toUserId: AGENT_2,
  toCompanyId: COMPANY_A,
};

test("attribution: a call that started BEFORE Delete SIP and ended after is still credited to the original agent", () => {
  const current = { status: "UNASSIGNED", userId: null, companyId: COMPANY_A };
  assert.deepEqual(resolveExtensionHolderAt(current, [unassignedEvent], at(30)), { companyId: COMPANY_A, userId: AGENT_1 });
});

test("attribution: a call that started AFTER Delete SIP is not logged against anyone", () => {
  const current = { status: "UNASSIGNED", userId: null, companyId: COMPANY_A };
  assert.equal(resolveExtensionHolderAt(current, [unassignedEvent], at(90)), null);
});

test("attribution: after re-assignment, calls are credited to whoever held it when each call started", () => {
  const current = { status: "ACTIVE", userId: AGENT_2, companyId: COMPANY_A };
  const events = [assignedEvent, unassignedEvent]; // deliberately unsorted
  assert.deepEqual(resolveExtensionHolderAt(current, events, at(30)), { companyId: COMPANY_A, userId: AGENT_1 });
  assert.equal(resolveExtensionHolderAt(current, events, at(90)), null);
  assert.deepEqual(resolveExtensionHolderAt(current, events, at(150)), { companyId: COMPANY_A, userId: AGENT_2 });
});

test("attribution: rows with no audit history behave exactly as before (current ACTIVE holder)", () => {
  assert.deepEqual(resolveExtensionHolderAt({ status: "ACTIVE", userId: AGENT_1, companyId: COMPANY_A }, [], t0), { companyId: COMPANY_A, userId: AGENT_1 });
  assert.equal(resolveExtensionHolderAt({ status: "REVOKED", userId: AGENT_1, companyId: COMPANY_A }, [], t0), null);
  assert.equal(resolveExtensionHolderAt({ status: "ACTIVE", userId: AGENT_1, companyId: null }, [], t0), null);
});

test("estimateCallStartedAt: receipt time minus duration minus the skew window; bad durations treated as 0", () => {
  const received = at(600);
  assert.equal(estimateCallStartedAt(received, "120").getTime(), received.getTime() - 120_000 - CALL_START_SKEW_MS);
  assert.equal(estimateCallStartedAt(received, undefined).getTime(), received.getTime() - CALL_START_SKEW_MS);
  assert.equal(estimateCallStartedAt(received, "abc").getTime(), received.getTime() - CALL_START_SKEW_MS);
  assert.equal(estimateCallStartedAt(received, "-5").getTime(), received.getTime() - CALL_START_SKEW_MS);
});
