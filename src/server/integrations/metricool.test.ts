import { test } from "node:test";
import assert from "node:assert/strict";
import { getBrand, mapMetaAdsCampaignRow } from "./metricool";

// Regression coverage for Stage 1's retry/backoff: metricoolFetch must retry
// transient failures (429/5xx) and give up immediately on anything else, so
// a flaky Metricool response doesn't abort an entire sync tick, while a
// genuine client error (bad request, auth failure, etc.) still fails fast.

function mockFetchSequence(responses: Array<{ status: number; body: unknown; headers?: Record<string, string> }>) {
  let call = 0;
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    calls.push(String(url));
    const next = responses[Math.min(call, responses.length - 1)];
    call++;
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: next.headers,
    });
  }) as typeof fetch;
  return {
    callCount: () => call,
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test("metricoolFetch (via getBrand): succeeds immediately on a clean 200, no retries", async () => {
  process.env.METRICOOL_API_TOKEN = "test-token";
  process.env.METRICOOL_USER_ID = "test-user";
  const mock = mockFetchSequence([{ status: 200, body: { data: { id: 1, label: "Test" } } }]);
  try {
    const brand = await getBrand("blog-1");
    assert.equal(brand.id, 1);
    assert.equal(mock.callCount(), 1);
  } finally {
    mock.restore();
  }
});

test("metricoolFetch: retries a 429 and succeeds on the next attempt", async () => {
  process.env.METRICOOL_API_TOKEN = "test-token";
  process.env.METRICOOL_USER_ID = "test-user";
  // Retry-After: 0 keeps this test fast — it still exercises the
  // header-priority branch of the backoff calculation, just with no delay.
  const mock = mockFetchSequence([
    { status: 429, body: { message: "Rate limited" }, headers: { "Retry-After": "0" } },
    { status: 200, body: { data: { id: 2, label: "Test" } } },
  ]);
  try {
    const brand = await getBrand("blog-2");
    assert.equal(brand.id, 2);
    assert.equal(mock.callCount(), 2);
  } finally {
    mock.restore();
  }
});

test("metricoolFetch: retries persistent 5xx up to the cap, then throws", async () => {
  process.env.METRICOOL_API_TOKEN = "test-token";
  process.env.METRICOOL_USER_ID = "test-user";
  const mock = mockFetchSequence([
    { status: 503, body: { message: "Service unavailable" }, headers: { "Retry-After": "0" } },
  ]);
  try {
    await assert.rejects(() => getBrand("blog-3"), /Metricool API error \(503\)/);
    // 1 initial attempt + 3 retries = 4 total calls, per MAX_RETRY_ATTEMPTS.
    assert.equal(mock.callCount(), 4);
  } finally {
    mock.restore();
  }
});

test("metricoolFetch: a non-retryable 4xx fails immediately with no retries", async () => {
  process.env.METRICOOL_API_TOKEN = "test-token";
  process.env.METRICOOL_USER_ID = "test-user";
  const mock = mockFetchSequence([{ status: 400, body: { message: "Bad request" } }]);
  try {
    await assert.rejects(() => getBrand("blog-4"), /Metricool API error \(400\)/);
    assert.equal(mock.callCount(), 1);
  } finally {
    mock.restore();
  }
});

// mapMetaAdsCampaignRow — pure logic, no network. These field-name guesses
// are UNVERIFIED against a real non-empty Metricool response (the account
// tested against this feature had zero ad activity) — see
// listMetaAdsCampaigns's own doc comment. These tests lock in the documented
// fallback behavior, not a confirmed-correct real-world shape.

test("mapMetaAdsCampaignRow: recognizes camelCase field names", () => {
  assert.deepEqual(mapMetaAdsCampaignRow({ campaignId: "123", campaignName: "Spring Promo" }), { id: "123", name: "Spring Promo" });
});

test("mapMetaAdsCampaignRow: recognizes snake_case field names", () => {
  assert.deepEqual(mapMetaAdsCampaignRow({ campaign_id: "456", campaign_name: "SEO Push" }), { id: "456", name: "SEO Push" });
});

test("mapMetaAdsCampaignRow: recognizes plain 'id'/'name' field names", () => {
  assert.deepEqual(mapMetaAdsCampaignRow({ id: "789", name: "Web Dev Launch" }), { id: "789", name: "Web Dev Launch" });
});

test("mapMetaAdsCampaignRow: a missing/blank name falls back to the id, never a blank label", () => {
  assert.deepEqual(mapMetaAdsCampaignRow({ id: "999" }), { id: "999", name: "999" });
  assert.deepEqual(mapMetaAdsCampaignRow({ id: "999", name: "   " }), { id: "999", name: "999" });
});

test("mapMetaAdsCampaignRow: a row with no recognizable id field returns null, never a guess", () => {
  assert.equal(mapMetaAdsCampaignRow({ spend: 42, clicks: 10 }), null);
});

test("mapMetaAdsCampaignRow: a non-object row (string, number, null) returns null, never throws", () => {
  assert.equal(mapMetaAdsCampaignRow("not an object"), null);
  assert.equal(mapMetaAdsCampaignRow(42), null);
  assert.equal(mapMetaAdsCampaignRow(null), null);
  assert.equal(mapMetaAdsCampaignRow(undefined), null);
});

test("mapMetaAdsCampaignRow: an empty-string id is treated as unrecognized, not a valid (empty) campaign", () => {
  assert.equal(mapMetaAdsCampaignRow({ id: "" }), null);
  assert.equal(mapMetaAdsCampaignRow({ id: "   " }), null);
});
