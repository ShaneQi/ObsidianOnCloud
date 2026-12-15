import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { fileType } from "../src/index.js";
import { ACCESS_ENV, TOKEN, signToken } from "../../test/helpers/access.js";
import { FakeR2 } from "../../test/helpers/fake-r2.js";

const SERVICE = await signToken({ email: undefined, common_name: "abc.access" });

const fakeAssets = { fetch: async () => new Response("<!doctype html><p>editor", { headers: { "Content-Type": "text/html; charset=utf-8" } }) };

const env = (extra = {}) => ({ ...ACCESS_ENV, VAULT: new FakeR2(), ASSETS: fakeAssets, ...extra });
const W = { "X-Requested-With": "vault-web" };

function req(e, method, path, { token = TOKEN, headers = {}, body } = {}) {
  return worker.fetch(
    new Request(`https://vault.example${path}`, { method, body, headers: { ...(token && { "Cf-Access-Jwt-Assertion": token }), ...headers } }),
    e,
  );
}

test("health needs no sign-in", async () => {
  assert.equal((await req(env(), "GET", "/health", { token: null })).status, 200);
});

test("everything else needs a person's Access sign-in", async () => {
  assert.equal((await req(env(), "GET", "/", { token: null })).status, 401);
  assert.equal((await req(env(), "GET", "/api/manifest", { token: null })).status, 401);
  assert.equal((await req(env(), "GET", "/", { token: "bad.token.here" })).status, 401);
  assert.equal((await req(env(), "GET", "/api/manifest", { token: SERVICE })).status, 403, "service tokens are refused");
  assert.equal((await req(env({ CF_ACCESS_AUD: undefined }), "GET", "/")).status, 500);
});

test("the page is served with a strict CSP", async () => {
  const res = await req(env(), "GET", "/");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Security-Policy"), /script-src 'self'/);
  assert.match(res.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
});

test("the API reads and writes the vault with etag conditions, like the sync API", async () => {
  const e = env();
  await e.VAULT.put("A/b.md", "one");
  const m = await (await req(e, "GET", "/api/manifest", { headers: { Cookie: "CF_Authorization=x" } })).json();
  assert.deepEqual(m.files.map((f) => f.path), ["A/b.md"]);
  const etag = m.files[0].etag;
  const stale = await req(e, "PUT", "/api/file?path=A%2Fb.md", { body: "x", headers: { ...W, "If-Match": '"old"' } });
  assert.equal(stale.status, 412);
  assert.equal((await stale.json()).etag, etag);
  const ok = await req(e, "PUT", "/api/file?path=A%2Fb.md", { body: "two", headers: { ...W, "If-Match": `"${etag}"`, "X-Mtime": "1700000000" } });
  assert.equal(ok.status, 200);
  assert.equal(await (await e.VAULT.get("A/b.md")).text(), "two");
  assert.equal((await e.VAULT.get("A/b.md")).customMetadata.mtime, "1700000000");
  const v = await (await req(e, "GET", "/api/versions?path=A%2Fb.md")).json();
  assert.equal(v.versions.length, 1, "the old text was backed up");
  const s = await (await req(e, "GET", "/api/search?q=two")).json();
  assert.deepEqual(s.results.map((r) => r.path), ["A/b.md"]);
  const mv = await req(e, "POST", "/api/move", { body: JSON.stringify({ from: "A/b.md", to: "C.md" }), headers: { ...W, "Content-Type": "application/json" } });
  assert.equal(mv.status, 200);
  assert.equal(await e.VAULT.get("A/b.md"), null);
  assert.equal((await req(e, "GET", "/api/nope")).status, 404);
});

test("writes need the X-Requested-With header", async () => {
  const e = env();
  await e.VAULT.put("a.md", "keep");
  assert.equal((await req(e, "PUT", "/api/file?path=a.md", { body: "x", headers: { "If-None-Match": "*" } })).status, 403);
  assert.equal((await req(e, "DELETE", "/api/file?path=a.md")).status, 403);
  assert.equal((await req(e, "POST", "/api/move", { body: "{}" })).status, 403);
  assert.equal(await (await e.VAULT.get("a.md")).text(), "keep");
});

test("raw files get a content type by extension and a sandbox CSP", async () => {
  const e = env();
  await e.VAULT.put("img/a.svg", "<svg/>");
  const res = await req(e, "GET", "/api/file?path=img%2Fa.svg");
  assert.equal(res.headers.get("Content-Type"), "image/svg+xml");
  assert.match(res.headers.get("Content-Security-Policy"), /sandbox/);
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  assert.match(res.headers.get("ETag"), /^".+"$/);
  assert.equal(fileType("x.MD"), "text/plain; charset=utf-8");
  assert.equal(fileType("x.exe"), "application/octet-stream");
});

test("hidden paths stay hidden", async () => {
  const e = env();
  await e.VAULT.put(".obsidian/app.json", "{}");
  assert.equal((await req(e, "GET", "/api/file?path=.obsidian%2Fapp.json")).status, 400);
});

test("config names the vault and the signed-in person", async () => {
  const res = await req(env({ VAULT_NAME: "KB" }), "GET", "/api/config");
  assert.deepEqual(await res.json(), { vault: "KB", user: "me@example.com" });
});

test("a missing binding is a clear 500", async () => {
  const res = await req(env({ VAULT: undefined }), "GET", "/api/manifest");
  assert.equal(res.status, 500);
  assert.match(await res.text(), /VAULT/);
});

test("reindex needs the X-Requested-With header and runs a batch", async () => {
  const { FakeD1 } = await import("../../test/helpers/fake-d1.js");
  const e = env({ SEARCH: new FakeD1() });
  await e.VAULT.put("A.md", "one");
  assert.equal((await req(e, "POST", "/api/reindex")).status, 403);
  const r = await (await req(e, "POST", "/api/reindex", { headers: W })).json();
  assert.equal(r.done, true);
  assert.equal(r.indexed, 1);
});
