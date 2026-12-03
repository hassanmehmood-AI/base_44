import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createIoServer, resolveAllowedOrigins } from "./server";

test("resolveAllowedOrigins: CRM_BASE_URL alone behaves as before", () => {
  assert.deepEqual(resolveAllowedOrigins("https://crm.example.com"), ["https://crm.example.com"]);
});

test("resolveAllowedOrigins: trailing slashes and paths are reduced to the bare origin", () => {
  assert.deepEqual(resolveAllowedOrigins("https://crm.example.com/", " https://old.example.com/some/path , "), [
    "https://crm.example.com",
    "https://old.example.com",
  ]);
});

test("resolveAllowedOrigins: duplicates and invalid entries are dropped", () => {
  assert.deepEqual(resolveAllowedOrigins("https://crm.example.com", "https://crm.example.com,not a url,,"), ["https://crm.example.com"]);
  assert.deepEqual(resolveAllowedOrigins("not a url"), []);
});

/** Real Socket.IO server, real HTTP polling handshake request with a browser
 * Origin header — checks the CORS answer for an allowed and a foreign origin. */
test("createIoServer: both configured domains are allowed, any other origin is not", async () => {
  const httpServer = createServer();
  const io = createIoServer({
    httpServer,
    wsAuthSecret: "test-secret-at-least-32-bytes-long-for-hs256",
    crmBaseUrl: "https://new.example.com",
    allowedOrigins: resolveAllowedOrigins("https://new.example.com", "https://old.example.com"),
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address() as AddressInfo;
  const allowOriginFor = async (origin: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/socket.io/?EIO=4&transport=polling`, { headers: { Origin: origin } });
    await res.text();
    return res.headers.get("access-control-allow-origin");
  };
  try {
    assert.equal(await allowOriginFor("https://new.example.com"), "https://new.example.com");
    assert.equal(await allowOriginFor("https://old.example.com"), "https://old.example.com");
    assert.notEqual(await allowOriginFor("https://evil.example.com"), "https://evil.example.com");
  } finally {
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});
