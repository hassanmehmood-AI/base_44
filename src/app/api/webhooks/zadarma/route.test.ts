import { test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { GET, POST } from "./route";

// Zadarma's URL ownership check. No database or network call is made.
const URL_BASE = "https://crm.example.test/api/webhooks/zadarma";

test("GET ?zd_echo returns the exact value as plain text", async () => {
  const res = await GET(new NextRequest(`${URL_BASE}?zd_echo=abc123`));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "abc123");
  assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
});

test("POST ?zd_echo is echoed too, without needing a signature", async () => {
  const res = await POST(new NextRequest(`${URL_BASE}?zd_echo=xyz`, { method: "POST" }));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "xyz");
});

test("GET without zd_echo is still refused", async () => {
  const res = await GET(new NextRequest(URL_BASE));
  assert.equal(res.status, 405);
});

test("POST without an event type is still refused", async () => {
  const res = await POST(new NextRequest(URL_BASE, { method: "POST", body: "" }));
  assert.equal(res.status, 400);
});
