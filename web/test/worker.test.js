import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { MAX_UPLOAD_BYTES, fileType } from "../src/index.js";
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

test("/open needs no sign-in and forwards to obsidian://open", async () => {
  const res = await req(env(), "GET", "/open?vault=My%20Vault&file=Daily%2FA%20%26%20%3Cb%3E.md", { token: null });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /href="obsidian:\/\/open\?vault=My%20Vault&amp;file=Daily%2FA%20%26%20%3Cb%3E\.md"/);
  assert.match(html, /href="\/#\/Daily\/A%20%26%20%3Cb%3E\.md"/, "web editor fallback");
  assert.match(html, /<h1>A &amp; &lt;b&gt;<\/h1>/, "file name is escaped");
  assert.doesNotMatch(html, /<b>/);
  const csp = res.headers.get("Content-Security-Policy");
  assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+'/);
  const script = html.match(/<script>(.*)<\/script>/)[1];
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(script));
  assert.ok(csp.includes(btoa(String.fromCharCode(...new Uint8Array(digest)))), "CSP hash matches the script");
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal((await req(env(), "GET", "/open?file=a.md", { token: null })).status, 400);
  assert.equal((await req(env(), "POST", "/open?vault=V&file=a.md", { token: null })).status, 401, "only GET is open");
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
  assert.equal(fileType("x.html"), "text/plain; charset=utf-8");
  assert.equal(fileType("x.canvas"), "text/plain; charset=utf-8");
  assert.equal(fileType("x.PNG"), "image/png");
});

test("hidden paths stay hidden", async () => {
  const e = env();
  await e.VAULT.put(".obsidian/app.json", "{}");
  assert.equal((await req(e, "GET", "/api/file?path=.obsidian%2Fapp.json")).status, 400);
});

test("config names the vault and the signed-in person", async () => {
  const res = await req(env({ VAULT_NAME: "KB" }), "GET", "/api/config");
  assert.deepEqual(await res.json(), { vault: "KB", user: "me@example.com", attachmentFolder: "/", maxUploadBytes: MAX_UPLOAD_BYTES });
  const custom = await req(env({ ATTACHMENT_FOLDER: " ./assets " }), "GET", "/api/config");
  assert.equal((await custom.json()).attachmentFolder, "./assets");
});

test("binary uploads are stored byte for byte with their content type, and never overwrite unseen", async () => {
  const e = env();
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0x80, 0xfe]);
  const create = { ...W, "Content-Type": "application/octet-stream", "If-None-Match": "*" };
  const res = await req(e, "PUT", "/api/file?path=Attachments%2Fpic.png", { headers: create, body: new Blob([png]) });
  assert.equal(res.status, 201);
  const stored = e.VAULT.objects.get("Attachments/pic.png");
  assert.deepEqual([...stored.bytes], [...png]);
  assert.equal(stored.httpMetadata.contentType, "image/png");
  // The same name again is refused, so the page picks "pic 1.png" instead.
  assert.equal((await req(e, "PUT", "/api/file?path=Attachments%2Fpic.png", { headers: create, body: new Blob([png]) })).status, 412);
  // Replacing needs the current etag; the old bytes go to history.
  const { etag } = await res.json();
  const next = new Uint8Array([1, 2, 3]);
  const put = await req(e, "PUT", "/api/file?path=Attachments%2Fpic.png", { headers: { ...W, "If-Match": `"${etag}"` }, body: next });
  assert.equal(put.status, 200);
  assert.deepEqual([...e.VAULT.objects.get("Attachments/pic.png").bytes], [1, 2, 3]);
  assert.ok([...e.VAULT.objects.keys()].some((k) => k.startsWith(".history/Attachments/pic.png/")));
  const got = await req(e, "GET", "/api/file?path=Attachments%2Fpic.png");
  assert.equal(got.headers.get("Content-Type"), "image/png");
});

test("uploads over the size limit are refused before they are read", async () => {
  const e = env();
  const res = await req(e, "PUT", "/api/file?path=big.mp4", {
    headers: { ...W, "If-None-Match": "*", "Content-Length": String(MAX_UPLOAD_BYTES + 1) },
    body: "x",
  });
  assert.equal(res.status, 413);
  assert.equal(e.VAULT.objects.size, 0);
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
