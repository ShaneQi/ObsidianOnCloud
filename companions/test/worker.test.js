import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { MAX_READS } from "../src/runner.js";
import { ChangeLog } from "../../src/change-log.js";
import { SearchIndex } from "../../src/search-index.js";
import { FakeR2 } from "../../test/helpers/fake-r2.js";
import { FakeD1 } from "../../test/helpers/fake-d1.js";
import { ACCESS_ENV, TOKEN } from "../../test/helpers/access.js";

function setup(extra = {}) {
  const env = { ...ACCESS_ENV, VAULT: new FakeR2(), SEARCH: new FakeD1(), COMPANIONS: new FakeD1(), ...extra };
  env.VAULT.contentEtags = true;
  const rpc = async (method, params, headers = { "Cf-Access-Jwt-Assertion": TOKEN }) => {
    const res = await worker.fetch(
      new Request("https://companions.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      env,
    );
    return res;
  };
  const call = async (name, args = {}) => {
    const r = (await (await rpc("tools/call", { name, arguments: args })).json()).result;
    return { error: r.isError ? r.content[0].text : null, out: r.structuredContent, content: r.content };
  };
  const work = async (args) => {
    const r = await call("get_companion_work", args);
    assert.equal(r.error, null, r.error);
    return r.out;
  };
  const text = async (key) => (await env.VAULT.get(key))?.text();
  const etag = (key) => env.VAULT.objects.get(key).etag;
  return { env, r2: env.VAULT, rpc, call, work, text, etag };
}

test("three tools, and Access in front of them", async () => {
  const { rpc } = setup();
  const init = await (await rpc("initialize", { protocolVersion: "2025-06-18" })).json();
  assert.match(init.result.instructions, /get_companion_work/);
  const list = await (await rpc("tools/list", {})).json();
  assert.deepEqual(list.result.tools.map((t) => t.name), ["get_companion_work", "read_companion_source", "write_companion"]);
  assert.equal((await rpc("tools/list", {}, {})).status, 401, "no Access token");
  const bare = setup({ COMPANIONS: undefined });
  assert.equal((await bare.rpc("tools/list", {})).status, 500, "missing COMPANIONS binding");
});

test("new files: list, read, write, and the list empties", async () => {
  const { r2, call, work, text, etag, env } = setup();
  await r2.device("Health/scan.pdf", "%PDF-1 scan");
  await r2.device("photo.png", "png bytes");
  await r2.device("plain.md", "a note");
  await r2.device("a.txt", "text search holds");
  let w = await work();
  assert.equal(w.total, 2);
  assert.deepEqual(w.items.map((i) => [i.type, i.file]).sort(), [["new", "Health/scan.pdf"], ["new", "photo.png"]]);
  assert.match(w.how_to_write, /Why there is no text/);
  const pdf = w.items.find((i) => i.file === "Health/scan.pdf");
  assert.equal(pdf.etag, etag("Health/scan.pdf"));

  const img = await call("read_companion_source", { file: "photo.png" });
  assert.equal(img.error, null, img.error);
  assert.equal(img.content.at(-1).type, "image");
  const src = await call("read_companion_source", { file: "Health/scan.pdf" });
  assert.equal(src.content.at(-1).type, "resource");
  assert.equal(Buffer.from(src.content.at(-1).resource.blob, "base64").toString(), "%PDF-1 scan");
  assert.match((await call("read_companion_source", { file: "plain.md" })).error, /^NOT_OPEN/);
  assert.match((await call("read_companion_source", { file: "nope.pdf" })).error, /^NOT_FOUND/);

  const wrote = await call("write_companion", { file: "Health/scan.pdf", etag: pdf.etag, text: "extracted", content: "> Text of the scan.\n\nHello." });
  assert.equal(wrote.error, null, wrote.error);
  assert.deepEqual(wrote.out, { note: "Health/scan.pdf.comp.md", file: "Health/scan.pdf", action: "created", text: "extracted" });
  assert.equal(await text("Health/scan.pdf.comp.md"), [
    "---", "companion: true", 'source: "[[Health/scan.pdf]]"', `source_etag: ${pdf.etag}`, "orphan: false", "text: extracted", "---",
    "![[Health/scan.pdf]]", "", "> Text of the scan.\n\nHello.", "",
  ].join("\n"));
  assert.match((await call("write_companion", { file: "Health/scan.pdf", etag: pdf.etag, text: "extracted", content: "again" })).error, /^NOT_OPEN/, "up to date now");

  w = await work();
  assert.deepEqual(w.items.map((i) => i.file), ["photo.png"]);

  const { changes } = await new ChangeLog(env.SEARCH).list({ source: "companion" });
  assert.deepEqual(changes.map((c) => [c.op, c.path, c.reason]), [["create", "Health/scan.pdf.comp.md", "companion"]]);
  const hits = await new SearchIndex(env.SEARCH).search("Hello", "", 10);
  assert.ok(JSON.stringify(hits).includes("Health/scan.pdf.comp.md"), "the companion is in the search index");
});

test("a changed file is stale; the rewrite keeps My notes", async () => {
  const { r2, call, work, text } = setup();
  await r2.device("r.pdf", "v1");
  let [item] = (await work()).items;
  await call("write_companion", { file: "r.pdf", etag: item.etag, text: "extracted", content: "old text" });
  await r2.put("r.pdf.comp.md", `${await text("r.pdf.comp.md")}\n## My notes\nMine, keep this.\n`);
  await r2.device("r.pdf", "v2");
  [item] = (await work()).items;
  assert.equal(item.type, "stale");
  assert.match((await call("write_companion", { file: "r.pdf", etag: "wrong", text: "extracted", content: "x" })).error, /^CHANGED/);
  const r = await call("write_companion", { file: "r.pdf", etag: item.etag, text: "extracted", content: "new text" });
  assert.equal(r.out.action, "updated");
  const t = await text("r.pdf.comp.md");
  assert.match(t, new RegExp(`source_etag: ${item.etag}`));
  assert.match(t, /new text\n\n## My notes\nMine, keep this\.\n$/);
  assert.doesNotMatch(t, /old text/);
  assert.equal((await work()).total, 0);
});

test("moves, orphan marks and regular notes in the way are done without the agent", async () => {
  const { r2, call, work, text } = setup();
  await r2.device("old name.pdf", "same bytes");
  await r2.device("gone.png", "png");
  for (const i of (await work()).items) await call("write_companion", { file: i.file, etag: i.etag, text: "described", content: `About ${i.file}` });
  // On a device: rename the PDF (same bytes), delete the image, and a regular note takes a companion's name.
  await r2.delete("old name.pdf");
  await r2.device("Folder/new name.pdf", "same bytes");
  await r2.delete("gone.png");
  await r2.device("plan.docx", "docx");
  await r2.device("plan.docx.comp.md", "my own note about the plan");

  const w = await work();
  assert.deepEqual(w.done.moved, [{ from: "old name.pdf.comp.md", to: "Folder/new name.pdf.comp.md", file: "Folder/new name.pdf" }]);
  assert.deepEqual(w.done.orphaned, [{ note: "gone.png.comp.md", file: "gone.png" }]);
  assert.deepEqual(w.done.renamed, [{ from: "plan.docx.comp.md", to: "plan.docx (note).md" }]);
  assert.deepEqual(w.done.failed, []);
  assert.deepEqual(w.items.map((i) => [i.type, i.file]), [["new", "plan.docx"]]);

  const moved = await text("Folder/new name.pdf.comp.md");
  assert.match(moved, /source: "\[\[Folder\/new name\.pdf\]\]"/);
  assert.match(moved, /^!\[\[Folder\/new name\.pdf\]\]$/m);
  assert.match(moved, /About old name\.pdf/);
  assert.equal(r2.objects.has("old name.pdf.comp.md"), false);
  assert.match(await text("gone.png.comp.md"), /orphan: true/);
  assert.equal(await text("plan.docx (note).md"), "my own note about the plan");

  const again = await work();
  assert.equal(again.done, undefined, "nothing routine left");
  assert.equal(again.total, 1);
});

test("companions with an older name are moved to <file>.comp.md", async () => {
  const { r2, work, text } = setup();
  await r2.device("a.pdf", "pdf");
  await r2.device("a.pdf.md", "---\ncompanion: true\nsource: \"[[a.pdf]]\"\nsource_etag: x\n---\nOld text.");
  await r2.device("b.png", "png");
  await r2.device("b.md", "---\ncompanion: true\nsource: \"[[b.png]]\"\n---\nAbout b.");
  await r2.device("Meeting 2.5.md", "a regular note");
  await r2.device("links.md", "See [[a.pdf.md]].");
  const w = await work();
  assert.deepEqual(w.done.moved.map((m) => [m.from, m.to]).sort(), [["a.pdf.md", "a.pdf.comp.md"], ["b.md", "b.png.comp.md"]]);
  assert.match(await text("a.pdf.comp.md"), /Old text\./);
  assert.equal(r2.objects.has("a.pdf.md"), false);
  assert.equal(await text("links.md"), "See [[a.pdf.comp.md]].", "links to the old name follow the move");
  assert.equal(await text("Meeting 2.5.md"), "a regular note");
  assert.deepEqual(w.items.map((i) => [i.type, i.file]).sort(), [["stale", "a.pdf"], ["stale", "b.png"]], "old versions, so both are rewritten");
});

test("what the agent sends is checked", async () => {
  const { r2, call, work } = setup();
  await r2.device("x.pdf", "x");
  const [i] = (await work()).items;
  const send = (args) => call("write_companion", { file: "x.pdf", etag: i.etag, text: "extracted", content: "ok", ...args });
  assert.match((await send({ text: "none", content: "nothing" })).error, /Why there is no text/);
  assert.match((await send({ content: "---\na: 1\n---\nbody" })).error, /front matter/);
  assert.match((await send({ content: "body\n## My notes\nx" })).error, /My notes/);
  assert.match((await send({ text: "maybe" })).error, /^INVALID_ARGUMENTS/);
  assert.match((await call("write_companion", { file: "x.pdf" })).error, /required/);
  const ok = await send({ text: "none", content: "![[x.pdf]]\n> Nothing.\n\n## Why there is no text\nEncrypted." });
  assert.equal(ok.error, null, ok.error);
  assert.equal((await r2.get("x.pdf.comp.md").then((o) => o.text())).match(/!\[\[x\.pdf\]\]/g).length, 1, "the agent's embed line isn't doubled");
});

test("with many notes unread, no list until they are all read", async () => {
  const { r2, work } = setup();
  for (let n = 0; n <= MAX_READS; n++) await r2.device(`f${n}.png.comp.md`, "---\ncompanion: true\n---\nx");
  const first = await work();
  assert.equal(first.total, null);
  assert.equal(first.pending, 1);
  const second = await work();
  assert.equal(second.pending, undefined);
  assert.equal(second.total, 0, "all orphans, now marked");
  assert.equal(second.done.orphaned.length, Math.min(MAX_READS + 1, 30));
});
