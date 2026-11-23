import { test } from "node:test";
import assert from "node:assert/strict";
import { findDuplicatePhoneMatch, resolveImportRowPhone, findDuplicateEmailMatch } from "./contacts";

// Pure in-memory tests for the Add/Edit Contact form's duplicate-phone
// decision logic — no database, no session, no network call. The
// surrounding checkDuplicatePhoneForCompany (which fetches real candidates
// and calls this) is intentionally NOT unit-tested here: it's thin,
// session/DB-coupled glue with no decision logic of its own, matching this
// codebase's established convention (see e.g. zadarmaExtensionOnboarding.ts's
// evaluateReactivation vs. its DB-touching caller reactivateExtension).

test("findDuplicatePhoneMatch: the same real number in a different format matches", () => {
  const candidates = [{ id: "c1", name: "Jane Doe", phone: "612 345 678" }];
  const match = findDuplicatePhoneMatch("+34612345678", candidates, "ES");
  assert.deepEqual(match, { id: "c1", name: "Jane Doe" });
});

test("findDuplicatePhoneMatch: a genuinely different number never matches", () => {
  const candidates = [{ id: "c1", name: "Jane Doe", phone: "612345679" }];
  const match = findDuplicatePhoneMatch("+34612345678", candidates, "ES");
  assert.equal(match, null);
});

test("findDuplicatePhoneMatch: an empty candidate list never matches, never throws", () => {
  assert.equal(findDuplicatePhoneMatch("+34612345678", [], "ES"), null);
});

test("findDuplicatePhoneMatch: a candidate with a null/empty stored phone is silently skipped, never a crash", () => {
  const candidates = [
    { id: "c1", name: "No Phone", phone: null },
    { id: "c2", name: "Empty Phone", phone: "" },
  ];
  assert.equal(findDuplicatePhoneMatch("+34612345678", candidates, "ES"), null);
});

test("findDuplicatePhoneMatch: a legacy candidate value that can't be normalized under the given country is skipped, never guessed, never a crash", () => {
  const candidates = [{ id: "c1", name: "Garbage Data", phone: "not-a-real-phone-number" }];
  assert.equal(findDuplicatePhoneMatch("+34612345678", candidates, "ES"), null);
});

test("findDuplicatePhoneMatch: an already-international candidate value is matched correctly regardless of the company's default country", () => {
  // Candidate stored a full US number; even though the company's default
  // country is ES, the candidate's own embedded country ("+1") must still
  // be respected (per normalizePhoneToE164's rule), so it correctly matches
  // an incoming US number and correctly does NOT match an ES one.
  const candidates = [{ id: "c1", name: "US Contact", phone: "+14155552671" }];
  assert.deepEqual(findDuplicatePhoneMatch("+14155552671", candidates, "ES"), { id: "c1", name: "US Contact" });
  assert.equal(findDuplicatePhoneMatch("+34612345678", candidates, "ES"), null);
});

test("findDuplicatePhoneMatch: with no company country available, an already-international candidate still matches correctly", () => {
  const candidates = [{ id: "c1", name: "ES Contact", phone: "+34612345678" }];
  assert.deepEqual(findDuplicatePhoneMatch("+34612345678", candidates, undefined), { id: "c1", name: "ES Contact" });
});

test("findDuplicatePhoneMatch: returns the first real match when multiple candidates are present, never double-reports", () => {
  const candidates = [
    { id: "c1", name: "No Match", phone: "+34600000000" },
    { id: "c2", name: "Real Match", phone: "612 345 678" },
    { id: "c3", name: "Also Unrelated", phone: "+34611111111" },
  ];
  const match = findDuplicatePhoneMatch("+34612345678", candidates, "ES");
  assert.deepEqual(match, { id: "c2", name: "Real Match" });
});

// resolveImportRowPhone — Phase 4's bulk-CSV-import phone decision. Unlike
// the single-contact form's resolvePhoneToStore (which throws), this must
// NEVER throw: a 500-row import can't fail the whole file over one bad row.

test("resolveImportRowPhone: a valid local number with a country normalizes to E.164, not flagged for review", () => {
  assert.deepEqual(resolveImportRowPhone("612 345 678", "ES"), { phone: "+34612345678", needsReview: false });
});

test("resolveImportRowPhone: an already-international number is preserved, keeping its OWN country regardless of the company default", () => {
  assert.deepEqual(resolveImportRowPhone("+14155552671", "ES"), { phone: "+14155552671", needsReview: false });
});

test("resolveImportRowPhone: an empty or missing phone is not flagged for review — there's nothing to review", () => {
  assert.deepEqual(resolveImportRowPhone("", "ES"), { phone: null, needsReview: false });
  assert.deepEqual(resolveImportRowPhone(null, "ES"), { phone: null, needsReview: false });
  assert.deepEqual(resolveImportRowPhone(undefined, "ES"), { phone: null, needsReview: false });
});

test("resolveImportRowPhone: an invalid number is flagged for review with a null phone — never stored raw, never blocks the row", () => {
  assert.deepEqual(resolveImportRowPhone("123", "ES"), { phone: null, needsReview: true });
});

test("resolveImportRowPhone: a local-format number with NO company country available is ambiguous — flagged for review, never guessed", () => {
  assert.deepEqual(resolveImportRowPhone("612345678", undefined), { phone: null, needsReview: true });
});

// findDuplicateEmailMatch — Phase 7's email equivalent of
// findDuplicatePhoneMatch. An email address has no formatting ambiguity
// (no country, no local-vs-international distinction) — normalization is
// simply trim + lowercase, already proven correct by CSV import's own
// long-standing dedup logic; these tests cover the NEW decision function
// that reuses it for the Unassigned Email Inbox's duplicate warning.

test("findDuplicateEmailMatch: the same email in different casing/whitespace matches", () => {
  const candidates = [{ id: "c1", name: "Jane Doe", email: "  Jane@Example.com  " }];
  assert.deepEqual(findDuplicateEmailMatch("jane@example.com", candidates), { id: "c1", name: "Jane Doe" });
});

test("findDuplicateEmailMatch: a genuinely different email never matches", () => {
  const candidates = [{ id: "c1", name: "Jane Doe", email: "jane@example.com" }];
  assert.equal(findDuplicateEmailMatch("john@example.com", candidates), null);
});

test("findDuplicateEmailMatch: an empty candidate list never matches, never throws", () => {
  assert.equal(findDuplicateEmailMatch("jane@example.com", []), null);
});

test("findDuplicateEmailMatch: a candidate with a null/empty stored email is silently skipped, never a crash", () => {
  const candidates = [
    { id: "c1", name: "No Email", email: null },
    { id: "c2", name: "Empty Email", email: "" },
  ];
  assert.equal(findDuplicateEmailMatch("jane@example.com", candidates), null);
});

test("findDuplicateEmailMatch: an empty/whitespace-only new email never matches anything, never throws", () => {
  const candidates = [{ id: "c1", name: "Jane Doe", email: "jane@example.com" }];
  assert.equal(findDuplicateEmailMatch("", candidates), null);
  assert.equal(findDuplicateEmailMatch("   ", candidates), null);
});

test("findDuplicateEmailMatch: returns the first real match when multiple candidates are present, never double-reports", () => {
  const candidates = [
    { id: "c1", name: "No Match", email: "someone-else@example.com" },
    { id: "c2", name: "Real Match", email: "Jane@Example.com" },
    { id: "c3", name: "Also Unrelated", email: "unrelated@example.com" },
  ];
  const match = findDuplicateEmailMatch("jane@example.com", candidates);
  assert.deepEqual(match, { id: "c2", name: "Real Match" });
});
