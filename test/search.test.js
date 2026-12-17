import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import syncWorker, { reconcile } from "../src/sync-worker.js";
import { SearchIndex, parseQuery } from "../src/search-index.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { Vault } from "../src/vault.js";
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
  r2.get = (k) => (k === "Agents/Index logs.md" || gets++, get(k)); // the index log's own read doesn't count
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
  const { r2, call, paths, sync } = setup();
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
  await call("delete_note", { path: "Moved/W2.md", version: r2.objects.get("Moved/W2.md").etag });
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
  const first = await index.reconcile(new Vault(env.VAULT), { maxFiles: 3 });
  assert.deepEqual([first.indexed, first.pending], [3, 2]);
  assert.equal((await search("needle")).source, "scan");
  const second = await index.reconcile(new Vault(env.VAULT), { maxFiles: 3 });
  assert.deepEqual([second.indexed, second.pending], [2, 0]);
  const r = await search("needle");
  assert.equal(r.source, "index");
  assert.equal(r.results.length, 5);

  // Later backlogs keep the index in use and are reported.
  for (let i = 5; i < 10; i++) await r2.device(`N${i}.md`, `needle ${i}`);
  await index.reconcile(new Vault(env.VAULT), { maxFiles: 3 });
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

test("the sync Worker's cron runs a reconcile; the MCP Worker has none", async () => {
  const { env, r2, paths } = setup();
  assert.equal(worker.scheduled, undefined);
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

test("the MCP Worker has no /reindex page", async () => {
  const { env } = setup();
  const res = await worker.fetch(new Request("https://vault.example/reindex", { headers: { "Cf-Access-Jwt-Assertion": TOKEN } }), env);
  assert.equal(res.status, 404);
});

test("reindex_search tool runs batches until done, even with writes off", async () => {
  const { env, r2, call, paths } = setup();
  env.ALLOW_WRITES = "false";
  for (let i = 0; i < 250; i++) await r2.device(`T${i}.md`, `tool note ${i}`);
  const a = await call("reindex_search", {});
  assert.equal(a.error, null);
  assert.deepEqual([a.out.indexed, a.out.pending, a.out.done], [200, 50, false]);
  const b = await call("reindex_search", {});
  assert.deepEqual([b.out.indexed, b.out.pending, b.out.done], [50, 0, true]);
  assert.equal((await paths("tool note 249")).length, 1);
  delete env.SEARCH;
  assert.match((await call("reindex_search", {})).error, /NO_INDEX/);
});
