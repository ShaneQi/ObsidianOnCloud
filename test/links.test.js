import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { reconcile } from "../src/sync-worker.js";
import { handleWebApi } from "../src/web-api.js";
import { linkTerms, makeResolver, rewriteCanvas, rewriteLinks } from "../src/links.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { FakeD1 } from "./helpers/fake-d1.js";
import { ACCESS_ENV, TOKEN } from "./helpers/access.js";

function opts(paths, from, to, notePath = "Note.md", oldPath = notePath) {
  const before = makeResolver(paths);
  const after = makeResolver([...paths.filter((p) => p !== from), to]);
  return { notePath, oldPath, from, to, before, after };
}

const VAULT = ["Note.md", "Projects/Plan.md", "Other/Idea.md", "img/cat.png", "Index.md"];

test("wikilinks keep their style: short name, full path, heading, alias, embed", () => {
  const text = [
    "See [[Plan]] and [[Plan#Goals|the goals]].",
    "Full: [[Projects/Plan]] and [[Projects/Plan.md]].",
    "Block: [[Plan#^abc123]]. Embed: ![[Plan]] and ![[cat.png|300]].",
    "Not it: [[Idea]], [[Plans]], [[#Local heading]].",
  ].join("\n");
  const r = rewriteLinks(text, opts(VAULT, "Projects/Plan.md", "Archive/Roadmap.md"));
  assert.equal(r.count, 6);
  assert.equal(
    r.text,
    [
      "See [[Roadmap]] and [[Roadmap#Goals|the goals]].",
      "Full: [[Archive/Roadmap]] and [[Archive/Roadmap.md]].",
      "Block: [[Roadmap#^abc123]]. Embed: ![[Roadmap]] and ![[cat.png|300]].",
      "Not it: [[Idea]], [[Plans]], [[#Local heading]].",
    ].join("\n"),
  );
  const img = rewriteLinks("![[cat.png|300]] ![[img/cat.png]]", opts(VAULT, "img/cat.png", "Attachments/kitten.png"));
  assert.equal(img.text, "![[kitten.png|300]] ![[Attachments/kitten.png]]");
});

test("a short link becomes a path when the new name is taken elsewhere", () => {
  const paths = [...VAULT, "Elsewhere/Roadmap.md"];
  const r = rewriteLinks("[[Plan]]", opts(paths, "Projects/Plan.md", "Archive/Roadmap.md"));
  assert.equal(r.text, "[[Archive/Roadmap]]");
});

test("Markdown links: encoded, relative, angle brackets, headings, titles; external ones untouched", () => {
  const paths = ["A/Note.md", "A/My Plan.md", "B/x.md"];
  const text = [
    "[a](My%20Plan.md) [b](A/My%20Plan.md#Goals) [c](./My%20Plan.md) [d](<My Plan.md>)",
    '[e](../A/My%20Plan.md "title") [f](https://example.com/My%20Plan.md) [g](#Goals)',
  ].join("\n");
  const r = rewriteLinks(text, opts(paths, "A/My Plan.md", "C/Big (Plan).md", "A/Note.md"));
  assert.equal(r.count, 5);
  assert.equal(
    r.text,
    [
      "[a](Big%20%28Plan%29.md) [b](C/Big%20%28Plan%29.md#Goals) [c](../C/Big%20%28Plan%29.md) [d](<Big (Plan).md>)",
      '[e](../C/Big%20%28Plan%29.md "title") [f](https://example.com/My%20Plan.md) [g](#Goals)',
    ].join("\n"),
  );
});

test("links in code blocks and inline code are left alone; front matter links are updated", () => {
  const text = ['---\nsource: "[[Projects/Plan.md]]"\n---', "```\n[[Plan]]\n```", "`[[Plan]]` and [[Plan]]", "~~~md\n[[Plan]]\n~~~", ""].join("\n");
  const r = rewriteLinks(text, opts(VAULT, "Projects/Plan.md", "Roadmap.md"));
  assert.equal(r.count, 2);
  assert.equal(r.text, ['---\nsource: "[[Roadmap.md]]"\n---', "```\n[[Plan]]\n```", "`[[Plan]]` and [[Roadmap]]", "~~~md\n[[Plan]]\n~~~", ""].join("\n"));
});

test("the moved note's own relative links are re-aimed from its new folder", () => {
  const paths = ["A/Note.md", "A/Pic.png", "A/Sub/Deep.md"];
  const o = opts(paths, "A/Note.md", "B/C/Note.md", "B/C/Note.md", "A/Note.md");
  const r = rewriteLinks("![p](./Pic.png) [d](Sub/Deep.md) [[Deep]] [s](./Note.md)", o);
  assert.equal(r.text, "![p](../../A/Pic.png) [d](Sub/Deep.md) [[Deep]] [s](./Note.md)");
});

test("canvas: file cards and links in text cards", () => {
  const canvas = JSON.stringify({
    nodes: [
      { id: "1", type: "file", file: "Projects/Plan.md", x: 0, y: 0, width: 100, height: 100 },
      { id: "2", type: "text", text: "See [[Plan]]", x: 0, y: 0, width: 100, height: 100 },
      { id: "3", type: "file", file: "Other/Idea.md", x: 0, y: 0, width: 100, height: 100 },
    ],
    edges: [],
  });
  const r = rewriteCanvas(canvas, opts(VAULT, "Projects/Plan.md", "Roadmap.md", "Board.canvas"));
  assert.equal(r.count, 2);
  const nodes = JSON.parse(r.text).nodes;
  assert.equal(nodes[0].file, "Roadmap.md");
  assert.equal(nodes[1].text, "See [[Roadmap]]");
  assert.equal(nodes[2].file, "Other/Idea.md");
  assert.deepEqual(rewriteCanvas("not json", opts(VAULT, "Projects/Plan.md", "R.md")), { text: "not json", count: 0 });
});

test("linkTerms: the name as typed and URL-encoded", () => {
  assert.deepEqual(linkTerms("A/My Plan.md"), ["My Plan", "My%20Plan"]);
  assert.deepEqual(linkTerms("x.pdf"), ["x.pdf"]);
});

function setup({ index = true } = {}) {
  const env = { ...ACCESS_ENV, VAULT: new FakeR2(), ALLOW_WRITES: "true" };
  if (index) env.SEARCH = new FakeD1();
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
  const text = async (p) => (await env.VAULT.get(p))?.text();
  return { env, r2: env.VAULT, call, text };
}

for (const index of [true, false]) {
  test(`move_note updates links in other notes (${index ? "found through the index" : "no index: scan"})`, async () => {
    const { env, r2, call, text } = setup({ index });
    await r2.device("Projects/Plan.md", "# Plan\n![chart](./chart.png)\n");
    await r2.device("Projects/chart.png", "PNG");
    await r2.device("Daily/Mon.md", "Worked on [[Plan]] today.\n");
    await r2.device("Board.canvas", JSON.stringify({ nodes: [{ id: "1", type: "file", file: "Projects/Plan.md" }], edges: [] }));
    await r2.device("Unrelated.md", "Nothing here about plans.\n");
    if (index) await reconcile(env);

    const dry = await call("move_note", { from: "Projects/Plan.md", to: "Archive/Roadmap.md", dry_run: true });
    assert.deepEqual(dry.out.links_to_update.map((u) => u.path), ["Board.canvas", "Daily/Mon.md"]);
    assert.equal(await text("Daily/Mon.md"), "Worked on [[Plan]] today.\n", "dry run writes nothing");

    const { out, summary, error } = await call("move_note", { from: "Projects/Plan.md", to: "Archive/Roadmap.md" });
    assert.equal(error, null);
    assert.match(summary, /updated links in 3 file\(s\)/);
    assert.deepEqual(out.links_updated.map((u) => u.path).sort(), ["Archive/Roadmap.md", "Board.canvas", "Daily/Mon.md"]);
    assert.equal(await text("Daily/Mon.md"), "Worked on [[Roadmap]] today.\n");
    assert.equal(JSON.parse(await text("Board.canvas")).nodes[0].file, "Archive/Roadmap.md");
    assert.equal(await text("Archive/Roadmap.md"), "# Plan\n![chart](../Projects/chart.png)\n");
    assert.equal(out.version, (await r2.head("Archive/Roadmap.md")).etag, "result carries the moved note's final version");
    assert.equal(await text("Unrelated.md"), "Nothing here about plans.\n");
    // The old text of every changed note is in its history.
    const { out: v } = await call("list_note_versions", { path: "Daily/Mon.md" });
    assert.equal(v.versions[0].reason, "links");
  });
}

test("move_note with update_links false leaves links alone", async () => {
  const { r2, call, text } = setup({ index: false });
  await r2.device("Plan.md", "x");
  await r2.device("Mon.md", "[[Plan]]");
  const { out } = await call("move_note", { from: "Plan.md", to: "Roadmap.md", update_links: false });
  assert.equal(out.links_updated, undefined);
  assert.equal(await text("Mon.md"), "[[Plan]]");
});

test("web API move updates links too", async () => {
  const r2 = new FakeR2();
  await r2.device("Plan.md", "x");
  await r2.device("Mon.md", "[[Plan]]");
  const res = await handleWebApi(
    new Request("https://web.example/web/move", { method: "POST", body: JSON.stringify({ from: "Plan.md", to: "Roadmap.md" }) }),
    r2,
  );
  const out = await res.json();
  assert.deepEqual(out.links_updated, [{ path: "Mon.md", links: 1 }]);
  assert.equal(await (await r2.get("Mon.md")).text(), "[[Roadmap]]");
});

test("web API notes-meta: front matter, tags and links of every note, in pages", async () => {
  const { env, r2 } = setup();
  await r2.device("A.md", "---\ntags: [x]\nrating: 5\n---\nBody #inline and [[B|bee]] ![[pic.png]] [m](Sub/C%20D.md#h)\n```\n#notatag [[NotALink]]\n```\n");
  await r2.device("B.md", "no front matter");
  await r2.device("pic.png", "PNG");
  const get = async (after = 0) => (await handleWebApi(new Request(`https://web.example/web/notes-meta?after=${after}`), r2, null)).json();
  assert.match((await get()).error, /isn't set up/);
  const { SearchIndex } = await import("../src/search-index.js");
  const index = new SearchIndex(env.SEARCH);
  const notBuilt = await handleWebApi(new Request("https://web.example/web/notes-meta"), r2, index);
  assert.equal(notBuilt.status, 409);
  await reconcile(env);
  const page = await (await handleWebApi(new Request("https://web.example/web/notes-meta"), r2, index)).json();
  assert.equal(page.next, null);
  const a = page.notes.find((n) => n.path === "A.md");
  assert.equal(a.frontMatter, "tags: [x]\nrating: 5");
  assert.deepEqual(a.tags, ["inline"]);
  assert.deepEqual(a.links, ["B", "Sub/C D.md"]);
  assert.deepEqual(a.embeds, ["pic.png"]);
  assert.equal(page.notes.find((n) => n.path === "B.md").frontMatter, null);
  assert.equal(page.notes.some((n) => n.path === "pic.png"), false);
});
