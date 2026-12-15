import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import syncWorker from "../src/sync-worker.js";
import { reconcile } from "../src/reindex.js";
import { SearchIndex, parseQuery } from "../src/search-index.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { FakeD1 } from "./helpers/fake-d1.js";
import { ACCESS_ENV, TOKEN } from "./helpers/access.js";

function setup() {
  const env = { ...ACCESS_ENV, VAULT: new FakeR2(), SEARCH: new FakeD1(), ALLOW_WRITES: "true" };
  const call = async (name, args) => {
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
  const search = async (query, extra = {}) => (await call("search_notes", { query, ...extra })).out;
  const paths = async (query, extra) => (await search(query, extra)).results.map((r) => r.path);
  return { env, r2: env.VAULT, d1: env.SEARCH, call, search, paths, sync: () => reconcile(env) };
}

test("parseQuery: words and quoted phrases", () => {
  assert.deepEqual(parseQuery(' basil  "green tomato" x "" '), ["basil", "green tomato", "x"]);
});

test("whole-vault search after a reconcile, beyond the old 200-note scan", async () => {
  const { r2, search, paths, sync } = setup();
  await r2.device("Archive/Old.md", "An old note about Kubernetes upgrades");
  for (let i = 0; i < 250; i++) await r2.device(`Daily/${String(i).padStart(3, "0")}.md`, `day ${i}`);

  const before = await search("kubernetes");
  assert.equal(before.source, "scan", "index not built yet");
  assert.equal(before.results.length, 0, "the old note is outside the scan");

  const first = await sync(); // at most 200 files per run
  assert.deepEqual([first.files, first.indexed, first.pending], [251, 200, 51]);
  assert.equal((await search("kubernetes")).source, "scan", "not every file indexed yet");
  const second = await sync();
  assert.deepEqual([second.indexed, second.pending], [51, 0]);

  const after = await search("kubernetes");
  assert.equal(after.source, "index");
  assert.equal(after.index.files, 251);
  assert.deepEqual(after.results.map((r) => r.path), ["Archive/Old.md"]);
  assert.match(after.results[0].snippet, /Kubernetes upgrades/);
  assert.equal(after.results[0].match, "content");
  assert.deepEqual(await paths("KUBERNETES"), ["Archive/Old.md"], "case-insensitive");
  assert.deepEqual(await paths("ubernet"), ["Archive/Old.md"], "substring");
});

test("ranking, names, every word, phrases, short words, folders, non-English", async () => {
  const { r2, search, paths, sync } = setup();
  await r2.device("Projects/Garden plan.md", "Tomatoes and basil, green tomato beds");
  await r2.device("Daily/Mon.md", "Bought BASIL seeds today. Tomato is green.");
  await r2.device("Daily/Tue.md", "nothing");
  await r2.device("Notes/中文笔记.md", "今天学习了全文搜索和数据库");
  await r2.device("Notes/AI.md", "AI notes on embeddings");
  await r2.device("Assets/garden.png", "\u0089PNG binary");
  await sync();

  assert.deepEqual((await paths("basil")).sort(), ["Daily/Mon.md", "Projects/Garden plan.md"]);
  const garden = await search("garden");
  assert.deepEqual(garden.results.map((r) => r.path).sort(), ["Assets/garden.png", "Projects/Garden plan.md"]);
  assert.ok(garden.results.every((r) => r.match === "name"));
  assert.deepEqual(await paths("basil seeds"), ["Daily/Mon.md"], "every word must appear");
  assert.deepEqual(await paths('"green tomato"'), ["Projects/Garden plan.md"], "phrase");
  assert.deepEqual((await paths("tomato green")).sort(), ["Daily/Mon.md", "Projects/Garden plan.md"]);
  assert.deepEqual(await paths("basil", { folder: "Daily" }), ["Daily/Mon.md"]);
  assert.deepEqual(await paths("AI", { folder: "Notes" }), ["Notes/AI.md"], "two-letter word");
  assert.ok((await paths("AI")).includes("Daily/Mon.md"), "substring: 'Daily' contains 'ai'");
  assert.deepEqual(await paths("ai embeddings"), ["Notes/AI.md"], "short and long words together");
  assert.deepEqual(await paths("全文搜索"), ["Notes/中文笔记.md"], "CJK substring");
  assert.deepEqual(await paths("笔记"), ["Notes/中文笔记.md"], "short CJK word in the name");
  assert.deepEqual(await paths("png binary"), [], "binary content is not indexed");
  assert.deepEqual(await paths("100%"), []);
  assert.equal((await search("basil", { limit: 1 })).results.length, 1);
});

test("hidden and plugin files are never indexed, and .history is not even listed", async () => {
  const { r2, d1, paths, sync } = setup();
  await r2.device("Note.md", "secretword");
  await r2.device(".history/Note.md/2026-x", "secretword old");
  await r2.device(".obsidian/plugins/x.md", "secretword");
  await r2.device("A/.trash/Gone.md", "secretword");
  await r2.device("_remotely-save-metadata-on-remote.json", "secretword");
  const listed = [];
  const list = r2.list.bind(r2);
  r2.list = (opts) => (listed.push(opts.prefix ?? ""), list(opts));
  await sync();
  assert.deepEqual(await paths("secretword"), ["Note.md"]);
  assert.ok(!listed.some((p) => p.startsWith(".")), `listed ${listed}`);
  const rows = d1.sqlite.prepare("SELECT path FROM files ORDER BY path").all().map((r) => r.path);
  assert.deepEqual(rows, ["Note.md"]);
});

test("device edits, new notes and deletions are picked up; unchanged notes aren't re-read", async () => {
  const { r2, paths, sync } = setup();
  await r2.device("A.md", "alpha");
  await r2.device("B.md", "bravo");
  await r2.device("C.md", "charlie");
  await sync();

  await r2.device("A.md", "alpha edited on the phone");
  await r2.device("D.md", "delta");
  await r2.delete("B.md");
  let gets = 0;
  const get = r2.get.bind(r2);
  r2.get = (k) => (gets++, get(k));
  const stats = await sync();
  assert.equal(gets, 2, "only A and D are read");
  assert.deepEqual([stats.indexed, stats.removed, stats.files], [2, 1, 3]);
  assert.deepEqual(await paths("phone"), ["A.md"]);
  assert.deepEqual(await paths("delta"), ["D.md"]);
  assert.deepEqual(await paths("bravo"), []);

  gets = 0;
  assert.equal((await sync()).indexed, 0);
  assert.equal(gets, 0);
});

test("writes through the server are searchable at once", async () => {
  const { call, paths, sync } = setup();
  await sync(); // empty vault: index built
  await call("write_note", { path: "W.md", content: "written zebra" });
  assert.deepEqual(await paths("zebra"), ["W.md"]);
  await call("append_note", { path: "W.md", text: "appended yak" });
  assert.deepEqual(await paths("yak"), ["W.md"]);
  await call("replace_in_note", { path: "W.md", find: "zebra", replace: "okapi" });
  assert.deepEqual(await paths("zebra"), []);
  assert.deepEqual(await paths("okapi"), ["W.md"]);
  await call("move_note", { from: "W.md", to: "Moved/W2.md" });
  assert.deepEqual(await paths("okapi"), ["Moved/W2.md"]);
  await call("delete_note", { path: "Moved/W2.md" });
  assert.deepEqual(await paths("okapi"), []);
  const { out } = await call("list_note_versions", { path: "Moved/W2.md" });
  await call("restore_note_version", { path: "Moved/W2.md", id: out.versions[0].id });
  assert.deepEqual(await paths("okapi"), ["Moved/W2.md"]);
  // and a reconcile agrees: nothing to do
  const stats = await sync();
  assert.deepEqual([stats.indexed, stats.removed], [0, 0]);
});

test("a large first build takes several runs; search scans until it covers everything", async () => {
  const { env, r2, search } = setup();
  for (let i = 0; i < 5; i++) await r2.device(`N${i}.md`, `needle ${i}`);
  const index = new SearchIndex(env.SEARCH);
  const first = await index.reconcile(env.VAULT, { maxFiles: 3 });
  assert.deepEqual([first.indexed, first.pending], [3, 2]);
  assert.equal((await search("needle")).source, "scan");
  const second = await index.reconcile(env.VAULT, { maxFiles: 3 });
  assert.deepEqual([second.indexed, second.pending], [2, 0]);
  const r = await search("needle");
  assert.equal(r.source, "index");
  assert.equal(r.results.length, 5);

  // Later backlogs keep the index in use and are reported.
  for (let i = 5; i < 10; i++) await r2.device(`N${i}.md`, `needle ${i}`);
  await index.reconcile(env.VAULT, { maxFiles: 3 });
  const later = await search("needle");
  assert.equal(later.source, "index");
  assert.equal(later.index.pending, 2);
});

test("an older version never replaces a newer one in the index", async () => {
  const { env, r2, paths, sync } = setup();
  await sync();
  const index = new SearchIndex(env.SEARCH);
  const newer = await r2.device("N.md", "newer text");
  await index.upsert({ path: "N.md", etag: newer.etag, size: newer.size, modified: newer.uploaded.toISOString() }, "newer text");
  await index.upsert({ path: "N.md", etag: "old", size: 3, modified: "2000-01-01T00:00:00.000Z" }, "older text");
  assert.deepEqual(await paths("newer"), ["N.md"]);
  assert.deepEqual(await paths("older"), []);
});

test("a D1 failure doesn't stop writes; the next reconcile catches up", async () => {
  const { d1, call, paths, sync } = setup();
  await sync();
  d1.fail = true;
  const w = await call("write_note", { path: "F.md", content: "failsafe" });
  assert.equal(w.error, null);
  d1.fail = false;
  assert.deepEqual(await paths("failsafe"), []);
  await sync();
  assert.deepEqual(await paths("failsafe"), ["F.md"]);
});

test("without the SEARCH binding, search scans as before", async () => {
  const { env, r2, search } = setup();
  delete env.SEARCH;
  await r2.device("N.md", "hello");
  const r = await search("hello");
  assert.equal(r.source, "scan");
  assert.equal(r.results.length, 1);
});

test("the cron handler runs a reconcile", async () => {
  const { env, r2, paths } = setup();
  await r2.device("Cron.md", "scheduled indexing");
  const waits = [];
  await syncWorker.scheduled({ cron: "0 * * * *" }, env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  assert.deepEqual(await paths("scheduled"), ["Cron.md"]);
});

test("search summary says what was searched", async () => {
  const { call, sync } = setup();
  await call("write_note", { path: "S.md", content: "x" });
  assert.match((await call("search_notes", { query: "x" })).summary, /index not ready; searched 1 of 1 notes/);
  await sync();
  assert.match((await call("search_notes", { query: "x" })).summary, /1 match\(es\) \(whole vault, index updated /);
});

test("/reindex runs batches until done, for a person's sign-in only", async () => {
  const { env, r2 } = setup();
  const { signToken, TOKEN } = await import("./helpers/access.js");
  for (let i = 0; i < 450; i++) await r2.device(`R${i}.md`, `note ${i}`);
  const hit = (method, token = TOKEN) =>
    syncWorker.fetch(new Request("https://vault-sync.example/reindex", { method, headers: { "Cf-Access-Jwt-Assertion": token } }), env);

  const page = await hit("GET");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Reindex now/);

  const batches = [];
  for (let i = 0; i < 5; i++) {
    const s = await (await hit("POST")).json();
    batches.push([s.indexed, s.pending, s.done]);
    if (s.done) break;
  }
  assert.deepEqual(batches, [[200, 250, false], [200, 50, false], [50, 0, true]]);

  const service = await signToken({ email: undefined, common_name: "x.access", sub: "" });
  assert.equal((await hit("POST", service)).status, 403);
  assert.equal((await hit("POST", null)).status, 401);
  assert.equal((await hit("PUT")).status, 405);
});

test("the MCP Worker no longer has /reindex or a cron (they are on the sync Worker)", async () => {
  const { env } = setup();
  const res = await worker.fetch(new Request("https://vault.example/reindex", { method: "POST", headers: { "Cf-Access-Jwt-Assertion": TOKEN } }), env);
  assert.equal(res.status, 404);
  assert.equal(worker.scheduled, undefined);
});
