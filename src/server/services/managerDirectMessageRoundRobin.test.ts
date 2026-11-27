import { test } from "node:test";
import assert from "node:assert/strict";
import { pickNextManager } from "./managerDirectMessageRoundRobin";

// Pure logic only — no database, no network (identical rotation math to
// campaignRoundRobin.ts's pickAndAdvance, just over a separate pool/cursor).

test("pickNextManager: no eligible managers at all returns null — leave Unassigned for manual review", () => {
  assert.equal(pickNextManager([], null), null);
});

test("pickNextManager: no prior cursor starts rotation at the first eligible manager", () => {
  assert.equal(pickNextManager([{ id: "ali" }, { id: "ahmed" }, { id: "sara" }], null), "ali");
});

test("pickNextManager: rotates to the next manager after the last-assigned one", () => {
  const eligible = [{ id: "ali" }, { id: "ahmed" }, { id: "sara" }];
  assert.equal(pickNextManager(eligible, "ali"), "ahmed");
  assert.equal(pickNextManager(eligible, "ahmed"), "sara");
});

test("pickNextManager: wraps around after the last manager in the list", () => {
  const eligible = [{ id: "ali" }, { id: "ahmed" }, { id: "sara" }];
  assert.equal(pickNextManager(eligible, "sara"), "ali");
});

test("pickNextManager: nine conversations in rotation over three managers split 3/3/3 — the exact example from the business requirement", () => {
  const eligible = [{ id: "ali" }, { id: "ahmed" }, { id: "sara" }];
  let cursor: string | null = null;
  const picks: string[] = [];
  for (let i = 0; i < 9; i++) {
    const next = pickNextManager(eligible, cursor);
    assert.ok(next);
    picks.push(next!);
    cursor = next;
  }
  const counts = picks.reduce<Record<string, number>>((acc, id) => ({ ...acc, [id]: (acc[id] ?? 0) + 1 }), {});
  assert.deepEqual(counts, { ali: 3, ahmed: 3, sara: 3 });
});

test("pickNextManager: a last-assigned manager no longer in the eligible list restarts rotation from the first eligible manager — self-healing after opt-out/deactivation/role change", () => {
  // Ahmed opted out or was deactivated after being last-assigned.
  const eligible = [{ id: "ali" }, { id: "sara" }];
  assert.equal(pickNextManager(eligible, "ahmed"), "ali");
});

test("pickNextManager: a single eligible manager always gets picked, including repeatedly", () => {
  const eligible = [{ id: "ali" }];
  assert.equal(pickNextManager(eligible, null), "ali");
  assert.equal(pickNextManager(eligible, "ali"), "ali");
});
