import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizePhoneDigits, phonesMatch, mapDispositionToStatus, matchesContactPhone } from "./zadarmaCallEvents";

// Pure-logic regression coverage — no database or network call is made by
// this suite, same discipline as whatsappJid.test.ts's phone/JID matching
// tests.

test("normalizePhoneDigits strips everything but digits", () => {
  assert.equal(normalizePhoneDigits("+1 (555) 123-4567"), "15551234567");
  assert.equal(normalizePhoneDigits(null), "");
  assert.equal(normalizePhoneDigits(undefined), "");
});

test("phonesMatch: identical numbers in different formats match", () => {
  assert.equal(phonesMatch("+1 555-123-4567", "15551234567"), true);
  assert.equal(phonesMatch("5551234567", "+1 (555) 123-4567"), true);
});

test("phonesMatch: a stored number missing a leading country code still matches by suffix", () => {
  assert.equal(phonesMatch("5551234567", "+15551234567"), true);
});

test("phonesMatch: genuinely different numbers never match", () => {
  assert.equal(phonesMatch("5551234567", "5559999999"), false);
});

test("phonesMatch: never matches on numbers shorter than 7 digits, even if one is a suffix of the other", () => {
  assert.equal(phonesMatch("4567", "5551234567"), false);
  assert.equal(phonesMatch("123", "123"), false);
});

test("phonesMatch: null/undefined never throws, resolves to false", () => {
  assert.equal(phonesMatch(null, "5551234567"), false);
  assert.equal(phonesMatch(undefined, undefined), false);
});

// matchesContactPhone — Phase 5's layered contact-matching: strict,
// country-aware phoneEquals() first, falling back to the EXISTING
// phonesMatch unchanged. Every case phonesMatch already handled above must
// still match here (hard regression gate) — these tests specifically
// exercise the NEW correctness gain and the fallback boundary.

test("matchesContactPhone: a real, already-international contact phone matches an inbound call in the same format", () => {
  assert.equal(matchesContactPhone("+34612345678", "+34612345678", "ES"), true);
});

test("matchesContactPhone: a legacy local-format contact phone (no country embedded) still matches via the phonesMatch fallback, exactly as it did before this phase", () => {
  // Same case as the "stored number missing a leading country code" test
  // above for phonesMatch directly — re-asserted here through the new
  // layered function to guarantee it isn't lost in the fallback.
  assert.equal(matchesContactPhone("5551234567", "+15551234567", undefined), true);
  assert.equal(matchesContactPhone("5551234567", "+15551234567", "ES"), true);
});

test("matchesContactPhone: two different countries' numbers sharing the same trailing digits do NOT falsely match once a company country is available — the real correctness gain over plain phonesMatch", () => {
  // A Spanish contact number vs. a French incoming number that happens to
  // share trailing digits long enough to suffix-match under the OLD
  // phonesMatch alone — phoneEquals (tried first) correctly tells these
  // apart because each resolves its own real country, which is exactly
  // the gap this phase closes. (If phonesMatch's own suffix rule wouldn't
  // have collided on this pair, this still correctly returns false for an
  // unrelated number — either way, no false positive.)
  assert.equal(matchesContactPhone("+33612345678", "+34612345678", "ES"), false);
});

test("matchesContactPhone: with no company country available and a local-format number, falls back correctly rather than throwing", () => {
  assert.equal(matchesContactPhone("5551234567", "5559999999", undefined), false);
});

test("matchesContactPhone: a null/missing contact phone never matches, never throws", () => {
  assert.equal(matchesContactPhone(null, "+34612345678", "ES"), false);
  assert.equal(matchesContactPhone(undefined, "+34612345678", undefined), false);
});

test("mapDispositionToStatus maps every documented disposition value, never guesses on an unrecognized one", () => {
  assert.equal(mapDispositionToStatus("answered"), "COMPLETED");
  assert.equal(mapDispositionToStatus("no_answer"), "NO_ANSWER");
  assert.equal(mapDispositionToStatus("busy"), "FAILED");
  assert.equal(mapDispositionToStatus("failed"), "FAILED");
  assert.equal(mapDispositionToStatus("cancel"), "FAILED");
  assert.equal(mapDispositionToStatus("some-future-zadarma-value"), null);
  assert.equal(mapDispositionToStatus(undefined), null);
});

test("mapDispositionToStatus accepts Zadarma's real 'no answer' spelling", () => {
  assert.equal(mapDispositionToStatus("no answer", "INBOUND"), "MISSED");
  assert.equal(mapDispositionToStatus("no answer", "OUTBOUND"), "NO_ANSWER");
});

test("mapDispositionToStatus: a caller-cancelled inbound call is missed; outbound statuses are unchanged", () => {
  assert.equal(mapDispositionToStatus("cancel", "INBOUND"), "MISSED");
  assert.equal(mapDispositionToStatus("cancel", "OUTBOUND"), "FAILED");
  assert.equal(mapDispositionToStatus("answered", "INBOUND"), "COMPLETED");
  assert.equal(mapDispositionToStatus("busy", "INBOUND"), "FAILED");
});
