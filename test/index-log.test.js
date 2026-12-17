import { test } from "node:test";
import assert from "node:assert/strict";
import mcpWorker from "../src/index.js";
import syncWorker, { reconcile } from "../src/sync-worker.js";
import { INDEX_LOG_PATH, IndexLog, MAX_CHARS, appendLines } from "../src/index-log.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { Vault } from "../src/vault.js";
import { FakeD1 } from "./helpers/fake-d1.js";
import { ACCESS_ENV, TOKEN, signToken } from "./helpers/access.js";

const SERVICE = await signToken({ email: undefined, common_name: "dev.access", sub: "" });

function setup() {
  const env = { ...ACCESS_ENV, VAULT: new FakeR2(), SEARCH: new FakeD1(), ALLOW_WRITES: "true" };
  const mcp = async (name, args) => {
    const res = await mcpWorker.fetch(new Request("https://m.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": TOKEN },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }), env);
    return (await res.json()).result;
  };
  const sync = (method, path, body, headers = {}) => syncWorker.fetch(new Request(`https://s.example/sync/file?path=${encodeURIComponent(path)}`, {
    method, body, headers: { "Cf-Access-Jwt-Assertion": SERVICE, ...headers },
  }), env);
  const lines = () => {
    const o = env.VAULT.objects.get(INDEX_LOG_PATH);
    // The note is newest first; reversed here so tests read in the order things happened.
    return o ? new TextDecoder().decode(o.bytes).split("\n").filter((l) => l.startsWith("- ")).reverse() : [];
  };
  const events = () => lines().map((l) => l.replace(/^- \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC · /, ""));
  return { env, mcp, sync, lines, events };
}

test("every index event is logged, with who caused it", async () => {
  const { env, mcp, sync, lines, events } = setup();
  await env.VAULT.device("Old.md", "old");
  await reconcile(env);
  assert.match(lines()[0], /^- \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC · cron · indexed Old\.md$/);

  const put = await sync("PUT", "Scans/a.pdf", "%PDF", { "If-None-Match": "*" });
  await sync("DELETE", "Scans/a.pdf", undefined, { "If-Match": (await put.json()).etag });
  await mcp("write_note", { path: "New.md", content: "hello" });
  await mcp("reindex_search", {});
  assert.deepEqual(events(), [
    "cron · indexed Old.md",
    "cron · run: 1 files, 1 indexed, 0 removed, 0 pending (" + events()[1].match(/\((\d+ ms)\)/)[1] + ")",
    "sync · indexed Scans/a.pdf",
    "sync · removed Scans/a.pdf",
    "mcp · indexed New.md",
    events()[5],
  ]);
  assert.match(events()[5], /^mcp · reindex_search batch: 2 files, 0 indexed, 0 removed, 0 pending \(\d+ ms\)$/);
  const note = new TextDecoder().decode(env.VAULT.objects.get(INDEX_LOG_PATH).bytes);
  assert.ok(note.startsWith("Every search index event"), "no heading: Obsidian shows the title");
  assert.match(note.split("\n").find((l) => l.startsWith("- ")), /reindex_search batch/, "newest on top");
  assert.ok(env.VAULT.objects.get(INDEX_LOG_PATH).customMetadata.mtime, "devices see the change");
});

test("the log never indexes or logs itself, and isn't searched", async () => {
  const { env, mcp, sync, events } = setup();
  await reconcile(env);
  await reconcile(env);
  assert.deepEqual(events().map((e) => e.replace(/\(\d+ ms\)/, "")), [
    "cron · run: 0 files, 0 indexed, 0 removed, 0 pending ",
    "cron · run: 0 files, 0 indexed, 0 removed, 0 pending ",
  ], "the log note written by the first run isn't picked up by the second");
  assert.equal(env.SEARCH.sqlite.prepare("SELECT count(*) AS n FROM files").get().n, 0);
  // A device edits the log: the sync write doesn't index or log it.
  const cur = env.VAULT.objects.get(INDEX_LOG_PATH);
  const before = events().length;
  await sync("PUT", INDEX_LOG_PATH, new TextDecoder().decode(cur.bytes) + "- my own line\n", { "If-Match": cur.etag });
  assert.equal(env.SEARCH.sqlite.prepare("SELECT count(*) AS n FROM files").get().n, 0);
  assert.equal(events().length, before + 1, "only the device's own line was added");
  const r = await mcp("search_notes", { query: "cron" });
  assert.equal(r.structuredContent.results.length, 0);
});

test("failures and missing-table retries are logged; the write still succeeds", async () => {
  const { env, sync, events } = setup();
  await reconcile(env);
  env.SEARCH.sqlite.exec("DROP TABLE companions");
  assert.equal((await sync("PUT", "a.md", "a", { "If-None-Match": "*" })).status, 201);
  assert.equal(events().at(-1), "sync · indexed a.md (tables were missing: created them and retried)");
  env.SEARCH.fail = true;
  assert.equal((await sync("PUT", "b.md", "b", { "If-None-Match": "*" })).status, 201);
  assert.equal(events().at(-1), "sync · FAILED to index b.md: D1 unavailable");
  await assert.rejects(reconcile(env));
  assert.equal(events().at(-1), "cron · run FAILED: D1 unavailable");
});

test("concurrent appends all land", async () => {
  const r2 = new FakeR2();
  const log = new IndexLog(new Vault(r2), "t", { sleep: async () => {} });
  // Interleave: every get happens before any put, so most puts lose the race and retry.
  await Promise.all(Array.from({ length: 5 }, (_, i) => log.write(`event ${i}`)));
  const text = new TextDecoder().decode(r2.objects.get(INDEX_LOG_PATH).bytes);
  for (let i = 0; i < 5; i++) assert.match(text, new RegExp(`· t · event ${i}\\n`));
});

test("past the cap the oldest lines are dropped and the header stays", () => {
  const lines = Array.from({ length: 3000 }, (_, i) => `- line ${i} ${"x".repeat(80)}`);
  const text = appendLines(null, lines);
  assert.ok(text.length <= MAX_CHARS);
  assert.ok(text.startsWith("Every search index event"));
  assert.ok(text.includes(`\n\n- line 2999 ${"x".repeat(80)}\n`), "newest right under the header");
  assert.ok(!text.includes("- line 0 "), "oldest dropped from the bottom");
});

test("INDEX_LOG=false turns logging off; unset or true keeps it on", async () => {
  const { indexLogOn } = await import("../src/search-index.js");
  assert.equal(indexLogOn({}), true);
  assert.equal(indexLogOn({ INDEX_LOG: "" }), true);
  assert.equal(indexLogOn({ INDEX_LOG: "true" }), true);
  assert.equal(indexLogOn({ INDEX_LOG: "false" }), false);
  assert.equal(indexLogOn({ INDEX_LOG: " FALSE " }), false);
  const { env, sync } = setup();
  env.INDEX_LOG = "false";
  await reconcile(env);
  assert.equal((await sync("PUT", "a.md", "a", { "If-None-Match": "*" })).status, 201);
  assert.equal(env.VAULT.objects.has(INDEX_LOG_PATH), false);
  assert.equal(env.SEARCH.sqlite.prepare("SELECT count(*) AS n FROM files").get().n, 1, "indexing itself is unaffected");
});

test("newest first, and an older note (heading, oldest-first lines) is taken over", () => {
  const old = "# Index logs\n\nOld header text.\n\n- a\n- b\n";
  const text = appendLines(old, ["- c", "- d"]);
  assert.ok(text.startsWith("Every search index event"));
  assert.ok(!text.includes("# Index logs") && !text.includes("Old header"));
  assert.deepEqual(text.split("\n").filter((l) => l.startsWith("- ")), ["- d", "- c", "- a", "- b"]);
});
