import { test } from "node:test";
import assert from "node:assert/strict";
import syncWorker from "../src/sync-worker.js";
import webApiWorker from "../src/web-api-worker.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { ACCESS_ENV, TOKEN, signToken } from "./helpers/access.js";

const SERVICE = await signToken({ email: undefined, common_name: "abc123.access", sub: "" });
const call = (w, env, method, path, { token, headers = {}, body } = {}) =>
  w.fetch(new Request(`https://obsidian-vault-mcp.example${path}`, { method, body, headers: { ...(token && { "Cf-Access-Jwt-Assertion": token }), ...headers } }), env);

test("sync Worker: service tokens only, SYNC_ENABLED, same API", async () => {
  const env = { ...ACCESS_ENV, VAULT: new FakeR2(), SYNC_ENABLED: "true" };
  await env.VAULT.put("A.md", "one");
  assert.equal((await call(syncWorker, env, "GET", "/sync/manifest")).status, 401);
  assert.equal((await call(syncWorker, env, "GET", "/sync/manifest", { token: TOKEN })).status, 403, "a person's sign-in is refused");
  assert.equal((await call(syncWorker, { ...env, SYNC_ENABLED: "false" }, "GET", "/sync/manifest", { token: SERVICE })).status, 403);
  assert.equal((await call(syncWorker, { ...env, SYNC_ENABLED: "maybe" }, "GET", "/sync/manifest", { token: SERVICE })).status, 500);
  assert.equal((await call(syncWorker, { ...env, CF_ACCESS_AUD: undefined }, "GET", "/sync/manifest", { token: SERVICE })).status, 500);
  assert.equal((await call(syncWorker, env, "GET", "/mcp", { token: SERVICE })).status, 404);
  const m = await call(syncWorker, env, "GET", "/sync/manifest", { token: SERVICE });
  assert.equal(m.status, 200);
  const etag = (await m.json()).files[0].etag;
  const put = await call(syncWorker, env, "PUT", "/sync/file?path=A.md", { token: SERVICE, body: "two", headers: { "If-Match": etag } });
  assert.equal(put.status, 200);
  assert.equal(await (await env.VAULT.get("A.md")).text(), "two");
});

test("web API Worker: the web API with no auth (reachable only by a service binding)", async () => {
  const env = { VAULT: new FakeR2() };
  await env.VAULT.put("Notes/Pear.md", "green fruit");
  const s = await call(webApiWorker, env, "GET", "/web/search?q=green");
  assert.deepEqual((await s.json()).results.map((r) => r.path), ["Notes/Pear.md"]);
  assert.equal((await call(webApiWorker, env, "GET", "/sync/manifest")).status, 200);
  assert.equal((await call(webApiWorker, env, "POST", "/mcp")).status, 404);
  assert.equal((await call(webApiWorker, {}, "GET", "/sync/manifest")).status, 500);
});
