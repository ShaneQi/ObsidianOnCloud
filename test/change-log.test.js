import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import syncWorker, { hourly } from "../src/sync-worker.js";
import webWorker from "../web/src/index.js";
import { ChangeLog } from "../src/change-log.js";
import { signUploadToken } from "../src/upload-links.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { FakeD1 } from "./helpers/fake-d1.js";
import { ACCESS_ENV, TOKEN, signToken } from "./helpers/access.js";

const SERVICE = await signToken({ email: undefined, common_name: "abc123.access", sub: "" });
const SECRET = "s".repeat(40);

function setup(extra = {}) {
  const env = { ...ACCESS_ENV, VAULT: new FakeR2(), SEARCH: new FakeD1(), ALLOW_WRITES: "true", INDEX_LOG: "false", ...extra };
  const call = async (name, args = {}) => {
    const res = await worker.fetch(
      new Request("https://vault.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": TOKEN },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      env,
    );
    const r = (await res.json()).result;
    return { error: r.isError ? r.content[0].text : null, out: r.structuredContent, summary: r.content[0].text };
  };
  const changes = async (args = {}) => (await call("list_changes", args)).out.changes;
  const plugin = (method, path, { headers = {}, body } = {}) =>
    syncWorker.fetch(new Request(`https://sync.example/sync/file?path=${encodeURIComponent(path)}`, {
      method, body, headers: { "Cf-Access-Jwt-Assertion": SERVICE, ...headers },
    }), env);
  const web = (method, path, { headers = {}, body } = {}) =>
    webWorker.fetch(new Request(`https://web.example/api/file?path=${encodeURIComponent(path)}`, {
      method, body, headers: { "Cf-Access-Jwt-Assertion": TOKEN, "X-Requested-With": "vault-web", ...headers },
    }), env);
  return { env, r2: env.VAULT, d1: env.SEARCH, call, changes, plugin, web };
}

test("MCP writes log one row each, newest first, with etags and the .history/ id", async () => {
  const { call, changes } = setup();
  const created = (await call("write_note", { path: "A/Note.md", content: "one" })).out;
  const replaced = (await call("write_note", { path: "A/Note.md", content: "two", version: created.version })).out;
  const appended = (await call("append_note", { path: "A/Note.md", text: "three" })).out;
  const moved = (await call("move_note", { from: "A/Note.md", to: "B/Note.md" })).out;
  await call("delete_note", { path: "B/Note.md", version: moved.version });

  const rows = await changes();
  assert.deepEqual(rows.map((r) => [r.source, r.op, r.reason]), [
    ["mcp", "delete", "delete"],
    ["mcp", "move", "move"],
    ["mcp", "update", "append"],
    ["mcp", "update", "write"],
    ["mcp", "create", "write"],
  ]);
  const [del, mv, app, rep, cre] = rows;
  assert.equal(cre.path, "A/Note.md");
  assert.equal(cre.new_etag, created.version);
  assert.equal(cre.old_etag, undefined, "a create has no old version");
  assert.equal(cre.history, undefined, "a create keeps no copy");
  assert.equal(cre.size, 3);
  assert.deepEqual([rep.old_etag, rep.new_etag], [created.version, replaced.version]);
  assert.deepEqual([app.old_etag, app.new_etag], [replaced.version, appended.version]);
  assert.deepEqual([mv.path, mv.new_path, mv.old_etag, mv.new_etag], ["A/Note.md", "B/Note.md", appended.version, moved.version]);
  assert.deepEqual([del.path, del.old_etag, del.new_etag, del.size], ["B/Note.md", moved.version, undefined, moved.size]);
  assert.match(cre.at, /^\d{4}-\d\d-\d\dT/);

  // `history` names the copy kept before the change: readable and restorable.
  const v = (await call("read_note_version", { path: "A/Note.md", id: rep.history })).out;
  assert.equal(v.content, "one");
  assert.equal((await call("read_note_version", { path: "B/Note.md", id: del.history })).out.content, "two\nthree");
  await call("restore_note_version", { path: "B/Note.md", id: del.history });
  const [restored] = await changes({ limit: 1 });
  assert.deepEqual([restored.op, restored.reason, restored.path], ["create", "restore", "B/Note.md"]);
});

test("list_changes filters by path, folder, source, op and time, and pages with limit", async () => {
  const { call, changes, d1 } = setup();
  await call("write_note", { path: "A/One.md", content: "1" });
  await call("write_note", { path: "B/Two.md", content: "2" });
  await call("move_note", { from: "A/One.md", to: "C/One.md" });
  // An old row, to test the time filters.
  await new ChangeLog(d1, "plugin").record({ at: "2026-01-01T00:00:00.000Z", op: "create", path: "A/Old.md" });

  assert.deepEqual((await changes({ path: "C/One.md" })).map((r) => r.op), ["move"], "the new path of a move");
  assert.deepEqual((await changes({ path: "/A/One.md" })).map((r) => r.op), ["move", "create"], "old path, leading slash ignored");
  assert.deepEqual((await changes({ folder: "A" })).map((r) => r.path), ["A/One.md", "A/One.md", "A/Old.md"]);
  assert.deepEqual((await changes({ source: "plugin" })).map((r) => r.path), ["A/Old.md"]);
  assert.deepEqual((await changes({ op: "create" })).length, 3);
  assert.deepEqual((await changes({ until: "2026-06-01" })).map((r) => r.path), ["A/Old.md"]);
  assert.equal((await changes({ since: "2026-06-01" })).length, 3);

  const page = await call("list_changes", { limit: 2 });
  assert.equal(page.out.changes.length, 2);
  assert.equal(page.out.more, true);
  assert.match(page.summary, /more match/);
  assert.equal((await call("list_changes", { limit: 4 })).out.more, false);
  // `next` fetches the rest, with nothing repeated or skipped.
  const rest = await call("list_changes", { limit: 2, before: page.out.next });
  assert.deepEqual(
    [...page.out.changes, ...rest.out.changes].map((r) => r.id),
    (await changes({ limit: 4 })).map((r) => r.id),
  );
  assert.equal(rest.out.more, false);
  assert.equal(rest.out.next, undefined);
  assert.match((await call("list_changes", { before: "x" })).error, /^INVALID_ARGUMENTS: before/);

  assert.match((await call("list_changes", { source: "phone" })).error, /^INVALID_ARGUMENTS: source must be one of/);
  assert.match((await call("list_changes", { op: "read" })).error, /^INVALID_ARGUMENTS: op/);
  assert.match((await call("list_changes", { since: "yesterday-ish" })).error, /^INVALID_ARGUMENTS: since/);
});

test("list_changes is read-only: works with writes off, before anything is logged, and says so without D1", async () => {
  const off = setup({ ALLOW_WRITES: undefined });
  assert.deepEqual((await off.call("list_changes")).out, { changes: [], more: false });
  const noD1 = setup({ SEARCH: undefined });
  assert.match((await noD1.call("list_changes")).error, /^NO_CHANGE_LOG/);
  assert.equal((await noD1.call("write_note", { path: "N.md", content: "x" })).error, null, "writes work without it");
});

test("plugin, web editor and upload link changes are told apart", async () => {
  const { r2, changes, plugin, web, env } = setup();
  // Plugin (sync Worker): create, update, delete.
  const c = await plugin("PUT", "P.md", { body: "one", headers: { "If-None-Match": "*" } });
  assert.equal(c.status, 201);
  const etag = (await c.json()).etag;
  const u = await plugin("PUT", "P.md", { body: "two", headers: { "If-Match": `"${etag}"` } });
  assert.equal(u.status, 200);
  assert.equal((await plugin("DELETE", "P.md", { headers: { "If-Match": (await u.json()).etag } })).status, 200);
  // A name some devices can't create: stored under a safe name.
  assert.equal((await plugin("PUT", "Q: x.md", { body: "q", headers: { "If-None-Match": "*" } })).status, 201);
  // Web editor (web Worker, same sync.js code underneath).
  assert.equal((await web("PUT", "W.md", { body: "web", headers: { "If-None-Match": "*" } })).status, 201);
  // Upload link (MCP Worker, same code again).
  const token = await signUploadToken(SECRET, { path: "U.pdf", version: null, expiresAt: new Date(Date.now() + 60_000) });
  const up = await worker.fetch(new Request(`https://vault.example/upload/${token}`, { method: "PUT", body: new Uint8Array([1, 2, 3]) }), { ...env, LINK_SECRET: SECRET });
  assert.equal(up.status, 201);

  assert.deepEqual((await changes()).map((r) => [r.source, r.op, r.path, r.reason]), [
    ["upload", "create", "U.pdf", "sync"],
    ["web", "create", "W.md", "sync"],
    ["plugin", "create", "Q- x.md", "safe-name"],
    ["plugin", "delete", "P.md", "sync-delete"],
    ["plugin", "update", "P.md", "sync"],
    ["plugin", "create", "P.md", "sync"],
  ]);
  assert.ok(r2.objects.has("U.pdf"));
});

test("the cron logs changes made outside the Workers as external, once, after the first full index", async () => {
  const { r2, changes, call, env } = setup();
  await r2.device("Before.md", "already here");
  await hourly(env); // first full index: everything is new, nothing logged
  assert.deepEqual(await changes(), []);

  await r2.device("New.md", "from Remotely Save");
  await r2.device("Before.md", "edited elsewhere");
  const beforeEtag = r2.objects.get("Before.md").etag;
  await r2.put("Gone.md", "x");
  await hourly(env);
  await r2.delete("Gone.md");
  await call("write_note", { path: "Mine.md", content: "through MCP" }); // logged as mcp, and indexed: not external
  await hourly(env);

  const rows = await changes({ source: "external" });
  assert.deepEqual(rows.map((r) => [r.op, r.path]).sort(), [
    ["create", "Gone.md"], ["create", "New.md"], ["delete", "Gone.md"], ["update", "Before.md"],
  ]);
  const upd = rows.find((r) => r.path === "Before.md");
  assert.equal(upd.new_etag, beforeEtag);
  assert.ok(upd.old_etag && upd.old_etag !== beforeEtag);
  assert.equal(rows.find((r) => r.op === "delete").size, 1, "the deleted file's size, from the index");
  assert.deepEqual((await changes({ path: "Mine.md" })).map((r) => r.source), ["mcp"]);

  await hourly(env);
  assert.equal((await changes({ source: "external" })).length, 4, "nothing new, nothing logged");
});

test("a Worker write whose index update failed is not logged again as external", async () => {
  const { d1, changes, call, env } = setup();
  await call("write_note", { path: "Seed.md", content: "s" });
  await hourly(env);
  // Break only the index's writes to `files`, so the write is logged but not indexed.
  const prepare = d1.prepare.bind(d1);
  d1.prepare = (sql) => {
    if (/INSERT INTO files /.test(sql)) throw new Error("D1 hiccup");
    return prepare(sql);
  };
  await call("write_note", { path: "Missed.md", content: "m" });
  d1.prepare = prepare;
  await hourly(env); // the reconcile indexes it now and sees the mcp row
  assert.deepEqual((await changes({ path: "Missed.md" })).map((r) => r.source), ["mcp"]);
});

test("cron renames are logged as cron moves, and the cron drops rows older than 90 days", async () => {
  const { r2, d1, changes, env } = setup();
  await r2.device("A:B.md", "bad name");
  const log = new ChangeLog(d1, "plugin");
  const day = 86_400_000;
  await log.record({ at: new Date(Date.now() - 91 * day).toISOString(), op: "create", path: "Ancient.md" });
  await log.record({ at: new Date(Date.now() - 89 * day).toISOString(), op: "create", path: "Recent.md" });
  await hourly(env);
  const rows = await changes();
  assert.deepEqual(rows.map((r) => [r.source, r.op, r.path, r.new_path]), [
    ["cron", "move", "A:B.md", "A-B.md"],
    ["plugin", "create", "Recent.md", undefined],
  ]);
});

test("logging never fails a write: D1 down, or the table missing", async () => {
  const { r2, d1, call, changes } = setup();
  d1.fail = true;
  const r = await call("write_note", { path: "Down.md", content: "still saved" });
  assert.equal(r.error, null);
  assert.equal(await (await r2.get("Down.md")).text(), "still saved");
  d1.fail = false;
  // A fresh database: the first write creates the table.
  assert.equal((await call("write_note", { path: "First.md", content: "x" })).error, null);
  assert.deepEqual((await changes()).map((row) => row.path), ["First.md"]);
  // A broken insert is only a warning.
  d1.sqlite.exec("DROP TABLE changes; CREATE TABLE changes (id INTEGER PRIMARY KEY)");
  assert.equal((await call("write_note", { path: "Second.md", content: "y" })).error, null);
  assert.ok(r2.objects.has("Second.md"));
});

test("the change log is never written into the vault or R2", async () => {
  const { r2, call } = setup();
  await call("write_note", { path: "N.md", content: "x" });
  assert.deepEqual([...r2.objects.keys()].filter((k) => !k.startsWith(".history/")), ["N.md"]);
});

test("the web editor's /api/changes lists the log with the same filters and paging", async () => {
  const { env, web } = setup();
  const api = (query, headers = {}) =>
    webWorker.fetch(new Request(`https://web.example/api/changes${query}`, { headers: { "Cf-Access-Jwt-Assertion": TOKEN, ...headers } }), env);
  await web("PUT", "Notes/A.md", { body: "a", headers: { "If-None-Match": "*" } });
  await web("PUT", "Notes/B.md", { body: "b", headers: { "If-None-Match": "*" } });
  await web("PUT", "Other.md", { body: "c", headers: { "If-None-Match": "*" } });

  const all = await (await api("")).json();
  assert.deepEqual(all.changes.map((r) => [r.source, r.op, r.path]), [["web", "create", "Other.md"], ["web", "create", "Notes/B.md"], ["web", "create", "Notes/A.md"]]);
  assert.deepEqual((await (await api("?folder=Notes")).json()).changes.map((r) => r.path), ["Notes/B.md", "Notes/A.md"]);
  assert.deepEqual((await (await api("?path=%2FNotes%2FA.md")).json()).changes.map((r) => r.path), ["Notes/A.md"]);
  assert.equal((await (await api("?source=plugin")).json()).changes.length, 0);
  assert.equal((await (await api("?op=delete&source=")).json()).changes.length, 0, "empty filters are ignored");

  const first = await (await api("?limit=2")).json();
  assert.equal(first.more, true);
  const second = await (await api(`?limit=2&before=${encodeURIComponent(first.next)}`)).json();
  assert.deepEqual(second.changes.map((r) => r.path), ["Notes/A.md"]);

  const bad = await api("?op=read");
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /^INVALID_ARGUMENTS: op/);
  assert.equal((await api("", { "X-Requested-With": "vault-web" })).status, 200, "a GET needs no extra header, but may send it");
  const post = await webWorker.fetch(new Request("https://web.example/api/changes", {
    method: "POST", headers: { "Cf-Access-Jwt-Assertion": TOKEN, "X-Requested-With": "vault-web" },
  }), env);
  assert.equal(post.status, 405, "read-only");

  const { env: noD1 } = setup({ SEARCH: undefined });
  const missing = await webWorker.fetch(new Request("https://web.example/api/changes", { headers: { "Cf-Access-Jwt-Assertion": TOKEN } }), noD1);
  assert.equal(missing.status, 409);
  assert.match((await missing.json()).error, /^NO_CHANGE_LOG/);
});
