import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveCreateUserCompanyIds } from "./users";
import { UnauthorizedError } from "./authorization";
import type { RoleKey } from "@/server/constants";

// Pure logic only — no database, no network (resolveCreateUserCompanyIds
// takes the session as a plain argument, so a hand-built mock session is
// enough; same no-DB-mocking-framework idiom as zadarmaWebrtcAuth's tests).

function mockSession(roleKey: RoleKey, companyIds: string[] = []) {
  return {
    user: { id: "u1", name: "Test User", email: "test@example.com", roleKey, companyIds, modules: [] },
    expires: new Date(Date.now() + 86_400_000).toISOString(),
  };
}

// --- Manager Campaign Assignment must NOT have changed any of this ---------
// (requirement #9: existing role-creation behavior remains unaffected)

test("resolveCreateUserCompanyIds: Director creating a Call Center Agent still gets forced to ALL of their own companies — unchanged by the Manager Campaign Assignment change", () => {
  const session = mockSession("DIRECTOR", ["company-a", "company-b"]);
  assert.deepEqual(resolveCreateUserCompanyIds(session, "CALL_CENTER_AGENT"), ["company-a", "company-b"]);
});

test("resolveCreateUserCompanyIds: Director creating a Call Center Lead (Manager) ALSO still returns every one of their companies from this function — the single-company restriction is enforced separately, by resolveManagerCompanyId/validateManagerCompanySelection, not here", () => {
  const session = mockSession("DIRECTOR", ["company-a", "company-b"]);
  assert.deepEqual(resolveCreateUserCompanyIds(session, "CALL_CENTER_LEAD"), ["company-a", "company-b"]);
});

test("resolveCreateUserCompanyIds: a Manager (CALL_CENTER_LEAD) can still only create Call Center Agents — unchanged", () => {
  const session = mockSession("CALL_CENTER_LEAD", ["company-a"]);
  assert.deepEqual(resolveCreateUserCompanyIds(session, "CALL_CENTER_AGENT"), ["company-a"]);
  assert.throws(() => resolveCreateUserCompanyIds(session, "CALL_CENTER_LEAD"), UnauthorizedError);
});

test("resolveCreateUserCompanyIds: a Director still cannot create a Superuser, Director, or Marketing user — unchanged", () => {
  const session = mockSession("DIRECTOR", ["company-a"]);
  assert.throws(() => resolveCreateUserCompanyIds(session, "SUPERUSER"), UnauthorizedError);
  assert.throws(() => resolveCreateUserCompanyIds(session, "DIRECTOR"), UnauthorizedError);
  assert.throws(() => resolveCreateUserCompanyIds(session, "MARKETING"), UnauthorizedError);
});

test("resolveCreateUserCompanyIds: a Superuser creator still resolves to an empty array here (validated/looked up elsewhere) — unchanged", () => {
  const session = mockSession("SUPERUSER");
  assert.deepEqual(resolveCreateUserCompanyIds(session, "CALL_CENTER_LEAD"), []);
  assert.deepEqual(resolveCreateUserCompanyIds(session, "CALL_CENTER_AGENT"), []);
});

test("resolveCreateUserCompanyIds: a Director with no company assigned still cannot create anyone — unchanged", () => {
  const session = mockSession("DIRECTOR", []);
  assert.throws(() => resolveCreateUserCompanyIds(session, "CALL_CENTER_AGENT"), Error);
});

test("resolveCreateUserCompanyIds: a Call Center Agent or Marketing creator still cannot create any user — unchanged", () => {
  assert.throws(() => resolveCreateUserCompanyIds(mockSession("CALL_CENTER_AGENT", ["company-a"]), "CALL_CENTER_AGENT"), UnauthorizedError);
  assert.throws(() => resolveCreateUserCompanyIds(mockSession("MARKETING", ["company-a"]), "CALL_CENTER_AGENT"), UnauthorizedError);
});
