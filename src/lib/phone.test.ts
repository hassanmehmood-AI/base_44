import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizePhoneToE164, phoneEquals } from "./phone";

// Real-number examples below are standard, publicly-documented test/example
// numbers (e.g. the North American "555" fictional-use range, libphonenumber's
// own published example numbers) — never real customer data.

test("normalizePhoneToE164: a local Spanish number with a country hint normalizes to E.164", () => {
  const result = normalizePhoneToE164("612 345 678", "ES");
  assert.deepEqual(result, { ok: true, e164: "+34612345678", country: "ES" });
});

test("normalizePhoneToE164: spaces, dashes, and parentheses are all tolerated", () => {
  assert.equal(normalizePhoneToE164("612-345-678", "ES").ok, true);
  assert.equal((normalizePhoneToE164("612-345-678", "ES") as { ok: true; e164: string }).e164, "+34612345678");
  assert.equal((normalizePhoneToE164("(415) 555-2671", "US") as { ok: true; e164: string }).e164, "+14155552671");
});

test("normalizePhoneToE164: an already-international number resolves from its OWN country, ignoring any default", () => {
  const result = normalizePhoneToE164("+14155552671", "ES"); // ES hint must be ignored — this is a US number
  assert.deepEqual(result, { ok: true, e164: "+14155552671", country: "US" });
});

test("normalizePhoneToE164: an already-international number needs no default country at all", () => {
  const result = normalizePhoneToE164("+34 612 345 678");
  assert.deepEqual(result, { ok: true, e164: "+34612345678", country: "ES" });
});

test("normalizePhoneToE164: a local-format number with NO default country is ambiguous — never silently guessed", () => {
  assert.deepEqual(normalizePhoneToE164("612 345 678"), { ok: false, reason: "AMBIGUOUS_NO_COUNTRY" });
});

test("normalizePhoneToE164: an empty or whitespace-only string is rejected as EMPTY, not INVALID", () => {
  assert.deepEqual(normalizePhoneToE164(""), { ok: false, reason: "EMPTY" });
  assert.deepEqual(normalizePhoneToE164("   "), { ok: false, reason: "EMPTY" });
});

test("normalizePhoneToE164: a clearly too-short/garbage number is INVALID, never silently accepted", () => {
  assert.deepEqual(normalizePhoneToE164("123", "ES"), { ok: false, reason: "INVALID" });
  assert.deepEqual(normalizePhoneToE164("123456", "ES"), { ok: false, reason: "INVALID" });
});

test("normalizePhoneToE164: a non-existent/unassigned area code is INVALID even though it superficially looks number-shaped", () => {
  // "555" is not a real, assigned NANP area code (only 555-01XX is reserved
  // for fictional use) — confirmed against the real library, not assumed.
  assert.equal(normalizePhoneToE164("+15551234567").ok, false);
});

test("normalizePhoneToE164: different countries with otherwise similar-looking local digits normalize differently", () => {
  const es = normalizePhoneToE164("612345678", "ES") as { ok: true; e164: string };
  const fr = normalizePhoneToE164("612345678", "FR") as { ok: true; e164: string };
  assert.equal(es.e164, "+34612345678");
  assert.notEqual(es.e164, fr.e164);
});

test("phoneEquals: the same real number in different formats is equal", () => {
  assert.equal(phoneEquals("+34612345678", "612 345 678", "ES"), true);
  assert.equal(phoneEquals("612-345-678", "(34) 612345678", "ES"), true);
});

test("phoneEquals: genuinely different numbers are never equal", () => {
  assert.equal(phoneEquals("+34612345678", "+34612345679"), false);
});

test("phoneEquals: if EITHER side can't be normalized, the result is false, never a crash and never a wildcard match", () => {
  assert.equal(phoneEquals("612 345 678", "+34612345678"), false); // left side ambiguous, no default given
  assert.equal(phoneEquals("", "+34612345678"), false);
  assert.equal(phoneEquals("not a phone number", "+34612345678", "ES"), false);
});

test("phoneEquals: same local number resolved under two different assumed countries is correctly NOT equal", () => {
  assert.equal(phoneEquals("612345678", "612345678", "ES"), true); // same call, same default — trivially equal
  // Different assumed countries for otherwise-identical digits must not be
  // conflated as the same real-world number.
  const esResult = normalizePhoneToE164("612345678", "ES");
  const frResult = normalizePhoneToE164("612345678", "FR");
  assert.notEqual((esResult as { ok: true; e164: string }).e164, (frResult as { ok: true; e164: string }).e164);
});
