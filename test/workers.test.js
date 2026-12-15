import { test } from "node:test";
import assert from "node:assert/strict";
import syncWorker from "../src/sync-worker.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { ACCESS_ENV, TOKEN, signToken } from "./helpers/access.js";

const SERVICE = await signToken({ email: undefined, common_name: "abc123.access", sub: "" });
const call = (w, env, method, path, { token, headers = {}, body } = {}) =>
  w.fetch(new Request(`https://obsidian-vault-mcp.example${path}`, { method, body, headers: { ...(token && { "Cf-Access-Jwt-Assertion": token }), ...headers } }), env);

test("sync Worker: service tokens only, same API", async () => {
  const env = { ...ACCESS_ENV, VAULT: new FakeR2() };
  await env.VAULT.put("A.md", "one");
  assert.equal((await call(syncWorker, env, "GET", "/sync/manifest")).status, 401);
  assert.equal((await call(syncWorker, env, "GET", "/sync/manifest", { token: TOKEN })).status, 403, "a person's sign-in is refused");
  assert.equal((await call(syncWorker, { ...env, CF_ACCESS_AUD: undefined }, "GET", "/sync/manifest", { token: SERVICE })).status, 500);
  assert.equal((await call(syncWorker, env, "GET", "/mcp", { token: SERVICE })).status, 404);
  assert.equal((await call(syncWorker, env, "GET", "/health")).status, 200);
  const m = await call(syncWorker, env, "GET", "/sync/manifest", { token: SERVICE });
  assert.equal(m.status, 200);
  const etag = (await m.json()).files[0].etag;
  const put = await call(syncWorker, env, "PUT", "/sync/file?path=A.md", { token: SERVICE, body: "two", headers: { "If-Match": etag } });
  assert.equal(put.status, 200);
  assert.equal(await (await env.VAULT.get("A.md")).text(), "two");
});

test("sync Worker: /sync/reindex runs a batch for a service token, not for a person", async () => {
  const { FakeD1 } = await import("./helpers/fake-d1.js");
  const env = { ...ACCESS_ENV, VAULT: new FakeR2(), SEARCH: new FakeD1() };
  await env.VAULT.put("A.md", "one");
  const r = await call(syncWorker, env, "POST", "/sync/reindex", { token: SERVICE });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual([j.files, j.indexed, j.pending, j.done], [1, 1, 0, true]);
  assert.equal((await call(syncWorker, env, "POST", "/sync/reindex", { token: TOKEN })).status, 403);
  assert.equal((await call(syncWorker, env, "POST", "/sync/reindex")).status, 401);
});
