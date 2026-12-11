import { test } from "node:test";
import assert from "node:assert/strict";
import { mapZadarmaCallStatusMessage, setCallMicMuted } from "./ZadarmaPhoneProvider";

// Pure mapping from Zadarma's real getStatusMessage event names (confirmed
// via static analysis of their public loader-phone-fn.js) to what this
// provider does — no DOM, no network, no React involved.

test("mapZadarmaCallStatusMessage maps a genuinely connected call to 'confirmed'", () => {
  assert.equal(mapZadarmaCallStatusMessage("confirmed"), "confirmed");
});

test("mapZadarmaCallStatusMessage maps a ringing-not-yet-answered call to 'incoming'", () => {
  assert.equal(mapZadarmaCallStatusMessage("incoming"), "incoming");
});

test("mapZadarmaCallStatusMessage maps every call-ended-without-connecting event to 'ended'", () => {
  assert.equal(mapZadarmaCallStatusMessage("canceled"), "ended");
  assert.equal(mapZadarmaCallStatusMessage("rejected"), "ended");
  assert.equal(mapZadarmaCallStatusMessage("busy"), "ended");
});

test("mapZadarmaCallStatusMessage never guesses on 'outgoing' or an unrecognized message — returns null", () => {
  // 'outgoing' fires at dial-time, not connect-time — must NOT be treated
  // as a confirmed connection (this is the exact mismatch that caused the
  // in-app timer to start before any real ringing could have happened).
  assert.equal(mapZadarmaCallStatusMessage("outgoing"), null);
  assert.equal(mapZadarmaCallStatusMessage("some-future-zadarma-event"), null);
  assert.equal(mapZadarmaCallStatusMessage(""), null);
});

// Mute — must act on the call session itself, and must never report success
// when nothing was muted.

test("setCallMicMuted mutes and unmutes the call session's audio", () => {
  const calls: string[] = [];
  const session = {
    mute: (o: { audio: boolean }) => calls.push(`mute:${o.audio}`),
    unmute: (o: { audio: boolean }) => calls.push(`unmute:${o.audio}`),
  };
  assert.equal(setCallMicMuted(session, true), true);
  assert.equal(setCallMicMuted(session, false), true);
  assert.deepEqual(calls, ["mute:true", "unmute:true"]);
});

test("setCallMicMuted reports failure with no session, no mute method, or a throwing library", () => {
  assert.equal(setCallMicMuted(null, true), false);
  assert.equal(setCallMicMuted(undefined, false), false);
  assert.equal(setCallMicMuted({}, true), false);
  assert.equal(setCallMicMuted({ mute: () => { throw new Error("not ready"); } }, true), false);
});
