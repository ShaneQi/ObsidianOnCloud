import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { signUploadToken } from "../src/upload-links.js";
import { MAX_UPLOAD_BYTES } from "../src/upload-route.js";
import { ACCESS_ENV, TOKEN } from "./helpers/access.js";
import { FakeR2 } from "./helpers/fake-r2.js";

// One-time upload links on the MCP Worker: /upload/<token>, no Access sign-in.
const env = (extra = {}) => ({ ...ACCESS_ENV, VAULT: new FakeR2(), ...extra });

function req(e, method, path, { token = TOKEN, headers = {}, body } = {}) {
  return worker.fetch(
    new Request(`https://vault.example${path}`, { method, body, headers: { ...(token && { "Cf-Access-Jwt-Assertion": token }), ...headers } }),
    e,
  );
}


const SECRET = "s".repeat(40);
const linkFor = async (path, { version = null, minutes = 15, secret = SECRET } = {}) =>
  `/upload/${await signUploadToken(secret, { path, version, expiresAt: new Date(Date.now() + minutes * 60_000) })}`;

test("an upload link stores one file once, with no sign-in", async () => {
  const e = env({ LINK_SECRET: SECRET });
  const link = await linkFor("Inbox/scan.pdf");
  const page = await req(e, "GET", link, { token: null });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("Content-Security-Policy"), /default-src 'none'/);
  assert.equal(page.headers.get("Cache-Control"), "no-store");
  assert.match(await page.text(), /Inbox\/scan\.pdf/);
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xff, 0x00]);
  const put = await req(e, "PUT", link, { token: null, body: bytes });
  assert.equal(put.status, 201);
  assert.equal((await put.json()).action, "created");
  const stored = e.VAULT.objects.get("Inbox/scan.pdf");
  assert.deepEqual([...stored.bytes], [...bytes]);
  assert.equal(stored.httpMetadata.contentType, "application/pdf");
  // Spent: both the page and a second upload say so, and nothing changes.
  assert.equal((await req(e, "GET", link, { token: null })).status, 410);
  assert.equal((await req(e, "PUT", link, { token: null, body: "again" })).status, 410);
  assert.deepEqual([...e.VAULT.objects.get("Inbox/scan.pdf").bytes], [...bytes]);
});

test("a replace link needs the file to still have its version, and keeps the old one in history", async () => {
  const e = env({ LINK_SECRET: SECRET });
  const first = await e.VAULT.put("a.png", new Uint8Array([1, 2, 3]));
  const link = await linkFor("a.png", { version: first.etag });
  const put = await req(e, "PUT", link, { token: null, body: new Uint8Array([4, 5]) });
  assert.equal(put.status, 200);
  assert.deepEqual([...e.VAULT.objects.get("a.png").bytes], [4, 5]);
  assert.ok([...e.VAULT.objects.keys()].some((k) => k.startsWith(".history/a.png/")));
  assert.equal((await req(e, "PUT", link, { token: null, body: new Uint8Array([6]) })).status, 410);
  // A replace link for a file changed elsewhere first is spent too.
  const stale = await linkFor("a.png", { version: first.etag });
  assert.equal((await req(e, "PUT", stale, { token: null, body: new Uint8Array([7]) })).status, 410);
});

test("expired, forged, tampered or unconfigured links write nothing", async () => {
  const e = env({ LINK_SECRET: SECRET });
  for (const link of [
    await linkFor("x.bin", { minutes: -1 }),
    await linkFor("x.bin", { secret: "t".repeat(40) }),
    `${await linkFor("x.bin")}A`,
    "/upload/not-a-token",
    "/upload/",
  ]) {
    assert.equal((await req(e, "PUT", link, { token: null, body: "x" })).status, 410, link);
    assert.equal((await req(e, "GET", link, { token: null })).status, 410, link);
  }
  // Without LINK_SECRET the Worker's own key signs and checks links, so a LINK_SECRET token fails.
  assert.equal((await req(env(), "PUT", await linkFor("x.bin"), { token: null, body: "x" })).status, 410);
  assert.equal((await req(env({ LINK_SECRET: "short" }), "PUT", await linkFor("x.bin"), { token: null, body: "x" })).status, 500);
  assert.equal((await req(e, "POST", await linkFor("x.bin"), { token: null, body: "x" })).status, 405);
  const big = await req(e, "PUT", await linkFor("x.bin"), { token: null, body: "x", headers: { "Content-Length": String(MAX_UPLOAD_BYTES + 1) } });
  assert.equal(big.status, 413);
  assert.equal([...e.VAULT.objects.keys()].filter((k) => !k.startsWith(".vault-mcp/")).length, 0);
});

test("without LINK_SECRET the Worker makes its own key once and keeps it hidden", async () => {
  const r2 = new FakeR2();
  const e = { ...ACCESS_ENV, VAULT: r2, ALLOW_WRITES: "true" };
  const call = async (name, args) => {
    const res = await worker.fetch(new Request("https://vault.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": TOKEN },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }), e);
    return (await res.json()).result.structuredContent;
  };
  const a = await call("create_upload_link", { path: "one.bin" });
  const key = r2.objects.get(".vault-mcp/upload-link-key");
  assert.ok(key && key.bytes.length >= 40);
  await call("create_upload_link", { path: "two.bin" });
  assert.equal(r2.objects.get(".vault-mcp/upload-link-key").etag, key.etag, "made once");
  const put = await worker.fetch(new Request(a.upload_url, { method: "PUT", body: "hello" }), e);
  assert.equal(put.status, 201);
  // Hidden from the tools and from the sync manifest's listing.
  assert.match((await worker.fetch(new Request("https://vault.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": TOKEN },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_notes", arguments: { recursive: true } } }),
  }), e).then((r) => r.json())).result.content[1].text, /one\.bin/);
  const listed = (await call("list_notes", { recursive: true })).files.map((f) => f.path);
  assert.deepEqual(listed, ["one.bin"]);
});

test("create_upload_link keeps the upload URL apart from the obsidian:// link", async () => {
  const e = { ...ACCESS_ENV, VAULT: new FakeR2(), ALLOW_WRITES: "true", OBSIDIAN_VAULT: "KB" };
  const res = await worker.fetch(new Request("https://vault.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": TOKEN },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_upload_link", arguments: { path: "a.pdf" } } }),
  }), e);
  const out = (await res.json()).result.structuredContent;
  assert.match(out.upload_url, /^https:\/\/vault\.example\/upload\//);
  assert.match(out.url, /^obsidian:\/\//);
  assert.ok(out.curl.includes(out.upload_url));
});
