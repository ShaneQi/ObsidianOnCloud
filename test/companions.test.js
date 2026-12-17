import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { hourly, reconcile } from "../src/sync-worker.js";
import { companionInfo, findWork, linkTarget, parseFrontMatter } from "../src/companions.js";
import { SearchIndex } from "../src/search-index.js";
import { ChangeLog } from "../src/change-log.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { FakeD1 } from "./helpers/fake-d1.js";
import { ACCESS_ENV, TOKEN } from "./helpers/access.js";

const note = ({ source, etag, orphan = false }, body = "Text.") =>
  `---\ncompanion: true\nsource: "[[${source}]]"\nsource_etag: ${etag}\norphan: ${orphan}\n---\n${body}\n`;

function setup(extraEnv = {}) {
  const env = { ...ACCESS_ENV, VAULT: new FakeR2(), SEARCH: new FakeD1(), ALLOW_WRITES: "true", ...extraEnv };
  env.VAULT.contentEtags = true;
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
  const work = async (args) => {
    const r = await call("list_companion_work", args);
    assert.equal(r.error, null, r.error);
    return r.out;
  };
  const etag = (key) => env.VAULT.objects.get(key).etag;
  return { env, r2: env.VAULT, call, work, etag, sync: () => reconcile(env) };
}

test("front matter parsing and companion info", () => {
  assert.deepEqual(parseFrontMatter("---\na: 1\nb: \"x y\"\nc: 'it''s'\nlist:\n  - q\nd: v # note\n---\nbody"), { a: "1", b: "x y", c: "it's", list: "", d: "v" });
  assert.equal(parseFrontMatter("no front matter"), null);
  assert.equal(parseFrontMatter("---\na: 1\nnever closed"), null);
  assert.equal(linkTarget('[[Scans/R.pdf|Report]]'), "Scans/R.pdf");
  assert.equal(linkTarget("![[/Scans/R.pdf]]"), "Scans/R.pdf");
  assert.equal(linkTarget("Scans/R.pdf"), "Scans/R.pdf");
  assert.deepEqual(companionInfo("A/x.pdf.md", note({ source: "A/x.pdf", etag: "e1" })), { source: "A/x.pdf", source_etag: "e1", orphan: false });
  assert.deepEqual(companionInfo("A/x.pdf.md", "---\ncompanion: true\n---\n"), { source: "A/x.pdf", source_etag: "", orphan: false }, "source defaults to the name");
  assert.equal(companionInfo("A/x.pdf.md", "---\ncompanion: false\n---\n"), null);
  assert.equal(companionInfo("A/x.pdf.md", "plain"), null);
  assert.equal(companionInfo("A/x.pdf", note({ source: "A/x.pdf", etag: "e" })), null, "only notes");
});

test("findWork: every case", () => {
  const files = [
    { path: "new.png", etag: "n1" },
    { path: "ok.pdf", etag: "o1" }, { path: "ok.pdf.md", etag: "x" },
    { path: "stale.pdf", etag: "s2" }, { path: "stale.pdf.md", etag: "x" },
    { path: "taken.docx", etag: "t1" }, { path: "taken.docx.md", etag: "x" },
    { path: "gone.pdf.md", etag: "x" },
    { path: "marked.pdf.md", etag: "x" },
    { path: "back.jpg", etag: "b1" }, { path: "back.jpg.md", etag: "x" },
    { path: "New folder/renamed.pdf", etag: "r1" }, { path: "old name.pdf.md", etag: "x" },
    { path: "Scan.pdf", etag: "p1" }, { path: "Scan.md", etag: "x" },
    { path: "plain note.md", etag: "x" },
  ];
  const companions = [
    { path: "ok.pdf.md", source: "ok.pdf", source_etag: "o1", orphan: false },
    { path: "stale.pdf.md", source: "stale.pdf", source_etag: "s1", orphan: false },
    { path: "gone.pdf.md", source: "gone.pdf", source_etag: "g1", orphan: false },
    { path: "marked.pdf.md", source: "marked.pdf", source_etag: "m1", orphan: true },
    { path: "back.jpg.md", source: "back.jpg", source_etag: "b1", orphan: true },
    { path: "old name.pdf.md", source: "old name.pdf", source_etag: "r1", orphan: false },
    { path: "Scan.md", source: "Scan.pdf", source_etag: "p0", orphan: false },
  ];
  const w = findWork(files, companions);
  assert.deepEqual(w.map((i) => [i.type, i.note]), [
    ["move", "Scan.md"],
    ["move", "old name.pdf.md"],
    ["name_taken", "taken.docx.md"],
    ["stale", "back.jpg.md"],
    ["stale", "stale.pdf.md"],
    ["new", "new.png.md"],
    ["orphan", "gone.pdf.md"],
  ]);
  assert.deepEqual(w[1], { type: "move", note: "old name.pdf.md", to: "New folder/renamed.pdf.md", file: "New folder/renamed.pdf", etag: "r1", from_file: "old name.pdf", stale: false });
  assert.deepEqual(w[0], { type: "move", note: "Scan.md", to: "Scan.pdf.md", file: "Scan.pdf", etag: "p1", stale: true });
  assert.equal(w[3].reason, "the file is back; clear orphan");
  assert.equal(w[4].note_etag, "s1");
});

test("findWork: short links resolve next to the note", () => {
  const files = [{ path: "H/T/scan.pdf", etag: "p1" }, { path: "H/T/scan.md", etag: "x" }, { path: "H/T/old.png.md", etag: "x" }];
  const w = findWork(files, [
    { path: "H/T/scan.md", source: "scan.pdf", source_etag: "", orphan: false },
    { path: "H/T/old.png.md", source: "old.png", source_etag: "z", orphan: false },
  ]);
  assert.deepEqual(w.map((i) => [i.type, i.note, i.to, i.file]), [
    ["move", "H/T/scan.md", "H/T/scan.pdf.md", "H/T/scan.pdf"],
    ["orphan", "H/T/old.png.md", undefined, "H/T/old.png"],
  ]);
});

test("findWork: files whose text search holds (.md, .txt, .canvas) get no companion", () => {
  const files = [
    { path: "a.txt", etag: "t" }, { path: "b.canvas", etag: "c" }, { path: "C.TXT", etag: "u" }, { path: "n.md", etag: "m" },
    { path: "d.csv", etag: "v" }, { path: "a.txt.md", etag: "x" },
  ];
  // An older companion of a .txt is neither stale, moved nor orphaned.
  const w = findWork(files, [{ path: "a.txt.md", source: "a.txt", source_etag: "old", orphan: false }]);
  assert.deepEqual(w.map((i) => [i.type, i.file]), [["new", "d.csv"]]);
});

test("findWork: ambiguous rename stays orphan + new", () => {
  const w = findWork(
    [{ path: "a.png", etag: "e" }, { path: "b.png", etag: "e" }, { path: "old.png.md", etag: "x" }],
    [{ path: "old.png.md", source: "old.png", source_etag: "e", orphan: false }],
  );
  assert.deepEqual(w.map((i) => i.type), ["new", "new", "orphan"]);
});

test("new files and move targets with names some devices refuse get a safe name", async () => {
  const r2 = new FakeR2();
  const e = { ...ACCESS_ENV, VAULT: r2, ALLOW_WRITES: "true" };
  const call = async (name, args) => {
    const res = await worker.fetch(
      new Request("https://vault.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": TOKEN },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      e,
    );
    const r = (await res.json()).result;
    assert.equal(r.isError, undefined, r.content[0].text);
    return r.structuredContent;
  };
  let out = await call("write_note", { path: "Lab/W:EGFR.pdf.md", content: "x" });
  assert.deepEqual([out.path, out.renamed_from], ["Lab/W-EGFR.pdf.md", "Lab/W:EGFR.pdf.md"]);
  out = await call("create_upload_link", { path: "Lab/what?.pdf" });
  assert.deepEqual([out.path, out.renamed_from], ["Lab/what-.pdf", "Lab/what?.pdf"]);
  await r2.device("Lab/A:B.pdf", "pdf");
  out = await call("move_note", { from: "Lab/A:B.pdf", to: "Lab/A*B.pdf" });
  assert.deepEqual([out.path, out.renamed_from], ["Lab/A-B.pdf", "Lab/A*B.pdf"]);
  assert.equal(r2.objects.has("Lab/A:B.pdf"), false);
});

test("the hourly job renames bad names, file first, and the companion's links follow", async () => {
  const { env, r2, work, etag } = setup();
  const pdf = "Lab/CBC (DIFF:PLT).pdf";
  await r2.device(pdf, "pdf bytes");
  await r2.device(`${pdf}.md`, note({ source: pdf, etag: etag(pdf) }, `![[${pdf}]]\ntext`));
  await r2.device("Lab/W-EGFR.md", "taken");
  await r2.device("Lab/W:EGFR.md", "note");
  await hourly(env);
  const keys = [...r2.objects.keys()].filter((k) => !k.startsWith(".")).sort();
  assert.deepEqual(keys, ["Lab/CBC (DIFF-PLT).pdf", "Lab/CBC (DIFF-PLT).pdf.md", "Lab/W-EGFR 2.md", "Lab/W-EGFR.md"]);
  const text = await (await r2.get("Lab/CBC (DIFF-PLT).pdf.md")).text();
  assert.match(text, /source: "\[\[Lab\/CBC \(DIFF-PLT\)\.pdf\]\]"/);
  assert.match(text, /!\[\[Lab\/CBC \(DIFF-PLT\)\.pdf\]\]/);
  assert.equal((await work()).total, 0);
  const { changes } = await new ChangeLog(env.SEARCH).list({ source: "cron", op: "move", path: "Lab/CBC (DIFF:PLT).pdf" });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].new_path, "Lab/CBC (DIFF-PLT).pdf");
  assert.equal(r2.objects.has("Agents/Index logs.md"), false, "no index log note");
});

test("list_companion_work end to end: index, agent writes, rename, orphan", async () => {
  const { r2, call, work, etag, sync } = setup();
  await r2.device("Agents/Companion rules.md", "# Rules\nDo it well.");
  await r2.device("Health/scan.pdf", "%PDF-1 scan");
  await r2.device("Photos/cat.jpg", "ÿJPEG cat");
  await r2.device("Daily/Mon.md", "a note");
  assert.match((await call("list_companion_work")).error, /NOT_READY/, "index not built");
  await sync();

  let w = await work();
  assert.equal(w.total, 2);
  assert.deepEqual(w.counts, { move: 0, name_taken: 0, stale: 0, new: 2, orphan: 0 });
  assert.deepEqual(w.items.map((i) => i.note), ["Health/scan.pdf.md", "Photos/cat.jpg.md"]);
  assert.equal(w.rules, "# Rules\nDo it well.");
  assert.equal(w.rules_note, "Agents/Companion rules.md");
  assert.equal((await work({ folder: "Photos" })).total, 1);
  assert.equal((await work({ limit: 1 })).items.length, 1);

  // The agent writes both companions through the MCP server: they drop out at once.
  for (const i of w.items) {
    const r = await call("write_note", { path: i.note, content: note({ source: i.file, etag: i.etag }) });
    assert.equal(r.error, null);
  }
  w = await work();
  assert.equal(w.total, 0);
  assert.match((await call("list_companion_work")).summary, /No companion work/);

  // A device edits the PDF: stale after the cron.
  await r2.device("Health/scan.pdf", "%PDF-1 scan, page 2");
  await sync();
  w = await work();
  assert.deepEqual(w.items.map((i) => [i.type, i.file, i.etag]), [["stale", "Health/scan.pdf", etag("Health/scan.pdf")]]);

  // A device renames the photo (same bytes): one move, not orphan + new.
  const bytes = r2.objects.get("Photos/cat.jpg").bytes;
  await r2.delete("Photos/cat.jpg");
  await r2.put("Photos/Pets/cat.jpg", bytes);
  await sync();
  w = await work();
  assert.deepEqual(w.items.map((i) => [i.type, i.note, i.to]), [
    ["move", "Photos/cat.jpg.md", "Photos/Pets/cat.jpg.md"],
    ["stale", "Health/scan.pdf.md", undefined],
  ]);

  // A device deletes the PDF: its note becomes an orphan until marked.
  await r2.delete("Health/scan.pdf");
  await sync();
  w = await work();
  assert.deepEqual(w.items.filter((i) => i.type === "orphan").map((i) => [i.note, i.file]), [["Health/scan.pdf.md", "Health/scan.pdf"]]);
  const cur = await call("read_note", { path: "Health/scan.pdf.md" });
  await call("replace_in_note", { path: "Health/scan.pdf.md", find: "orphan: false", replace: "orphan: true" });
  assert.equal((await work()).counts.orphan, 0, "marked orphans are done");
  assert.ok(cur.out.version);
});

test("name taken by a regular note, and a missing rules note", async () => {
  const { r2, work, sync } = setup({ COMPANION_RULES: "System/Rules.md" });
  await r2.device("Docs/plan.docx", "PK docx");
  await r2.device("Docs/plan.docx.md", "My own note, not a companion");
  await sync();
  const w = await work();
  assert.deepEqual(w.items, [{ type: "name_taken", file: "Docs/plan.docx", etag: r2.objects.get("Docs/plan.docx").etag, note: "Docs/plan.docx.md" }]);
  assert.equal(w.rules, null);
  assert.equal(w.rules_note, "System/Rules.md");
  assert.match(w.warning, /does not exist/);
});

test("companions indexed before the table existed are backfilled", async () => {
  const { r2, env, work, sync } = setup();
  await r2.device("a.pdf", "pdf");
  await r2.device("a.pdf.md", note({ source: "a.pdf", etag: r2.objects.get("a.pdf").etag }));
  await sync();
  assert.equal((await work()).total, 0);
  // Simulate an index from before this change: no companions rows, no version mark.
  env.SEARCH.sqlite.exec("DELETE FROM companions; DELETE FROM meta WHERE key = 'companions_version'");
  const ix = new SearchIndex(env.SEARCH);
  assert.equal((await ix.companionWork()).length, 0, "backfilled from the indexed text");
  assert.equal(env.SEARCH.sqlite.prepare("SELECT count(*) AS n FROM companions").get().n, 1);
});

test("files come from a live listing: uploads the index missed show as new at once", async () => {
  const { r2, work, sync } = setup();
  await r2.device("Health/a.pdf", "pdf a");
  await r2.device("Health/a.pdf.md", note({ source: "Health/a.pdf", etag: r2.objects.get("Health/a.pdf").etag }));
  await sync();
  assert.equal((await work()).total, 0);
  // Uploaded after the last cron run, and not through a Worker: not in the index.
  await r2.device("Health/b.pdf", "pdf b");
  await r2.device("Health/c.png", "png c");
  const w = await work();
  assert.deepEqual(w.items.map((i) => [i.type, i.file]), [["new", "Health/b.pdf"], ["new", "Health/c.png"]]);
});

test("a file deleted and uploaded again through /sync, right after a deploy added the companions table", async () => {
  const { default: syncWorker } = await import("../src/sync-worker.js");
  const { signToken } = await import("./helpers/access.js");
  const SERVICE = await signToken({ email: undefined, common_name: "dev.access", sub: "" });
  const { env, r2, work, sync } = setup();
  const put = (path, body, headers) => syncWorker.fetch(new Request(`https://s.example/sync/file?path=${encodeURIComponent(path)}`, {
    method: body === null ? "DELETE" : "PUT", body: body ?? undefined, headers: { "Cf-Access-Jwt-Assertion": SERVICE, ...headers },
  }), env);
  await r2.device("Scans/pet.pdf", "%PDF pet");
  const etag = r2.objects.get("Scans/pet.pdf").etag;
  await r2.device("Scans/pet.pdf.md", note({ source: "Scans/pet.pdf", etag }));
  await sync();
  // The new code is live but nothing has created its table yet (the first tool call then backfills it).
  env.SEARCH.sqlite.exec("DROP TABLE companions; DELETE FROM meta WHERE key = 'companions_version'");
  assert.equal((await put("Scans/pet.pdf", null, { "If-Match": etag })).status, 200);
  assert.equal((await put("Scans/pet.pdf", "%PDF pet", { "If-None-Match": "*" })).status, 201);
  assert.equal((await put("Scans/lab.pdf", "%PDF lab", { "If-None-Match": "*" })).status, 201);
  const rows = env.SEARCH.sqlite.prepare("SELECT path FROM files WHERE path LIKE 'Scans/%.pdf' ORDER BY path").all().map((r) => r.path);
  assert.deepEqual(rows, ["Scans/lab.pdf", "Scans/pet.pdf"], "the writes were indexed after creating the table");
  const w = await work();
  assert.deepEqual(w.items.map((i) => [i.type, i.file]), [["new", "Scans/lab.pdf"]], "pet.pdf is back with the same bytes: no orphan, nothing to do");
});
