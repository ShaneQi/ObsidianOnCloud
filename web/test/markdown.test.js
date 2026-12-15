import { test } from "node:test";
import assert from "node:assert/strict";
import { makeResolver, parseProperties, relative, renderMarkdown, splitFrontMatter, taskLines, toggleTask } from "../src/client/markdown.js";

const resolve = makeResolver(["Inbox.md", "Projects/Inbox.md", "Daily/2026-12-14.md", "img/cat.png", "Notes/Deep/Idea.md"]);
const ctx = { resolve, fileUrl: (p) => `/api/file?path=${encodeURIComponent(p)}`, linkHref: (p, h) => `#/${p}${h ? `#${h}` : ""}`, currentPath: "Daily/2026-12-14.md" };
const html = (md) => renderMarkdown(md, ctx).html;

test("links resolve like Obsidian: exact path first, else the shortest match", () => {
  assert.equal(resolve("Inbox"), "Inbox.md");
  assert.equal(resolve("projects/inbox"), "Projects/Inbox.md");
  assert.equal(resolve("Idea"), "Notes/Deep/Idea.md");
  assert.equal(resolve("Deep/Idea"), "Notes/Deep/Idea.md");
  assert.equal(resolve("cat.png"), "img/cat.png");
  assert.equal(resolve("Nope"), null);
  assert.equal(relative("Daily/a.md", "../img/cat.png"), "img/cat.png");
});

test("wikilinks, aliases, headings and unresolved links", () => {
  const out = html("[[Inbox]] [[Idea|my idea]] [[Inbox#Next Steps]] [[Missing]]");
  assert.match(out, /<a class="internal" href="#\/Inbox.md" data-path="Inbox.md">Inbox<\/a>/);
  assert.match(out, />my idea<\/a>/);
  assert.match(out, /data-heading="next-steps"/);
  assert.match(out, /class="internal unresolved"[^>]*data-create="Missing"/);
});

test("embeds, sizes, tags, highlights and comments", () => {
  const out = html("![[cat.png|200]]\n\n#project/web ==key== %%hidden%% a#b");
  assert.match(out, /<img class="embed" src="\/api\/file\?path=img%2Fcat.png" alt="cat.png" width="200">/);
  assert.match(out, /data-tag="project\/web"/);
  assert.match(out, /<mark>key<\/mark>/);
  assert.doesNotMatch(out, /hidden/);
  assert.doesNotMatch(out, /data-tag="b"/);
});

test("callouts and heading ids", () => {
  const out = html("# My Heading\n\n> [!tip] Nice\n> body");
  assert.match(out, /<h1 id="my-heading">/);
  assert.match(out, /class="callout" data-callout="tip"><div class="callout-title">Nice<\/div>/);
});

test("front matter becomes a properties table", () => {
  const { front, body } = splitFrontMatter("---\ntags: [a, b]\naliases:\n  - x\n  - y\n---\nText");
  assert.equal(body, "Text");
  assert.deepEqual(parseProperties(front), [{ key: "tags", value: ["a", "b"] }, { key: "aliases", value: ["x", "y"] }]);
  assert.match(html("---\ntitle: Hi\n---\nText"), /<table class="properties">.*<th>title<\/th><td>Hi<\/td>/);
});

test("task checkboxes map to source lines, skipping code blocks and front matter", () => {
  const md = "---\nx: - [ ] no\n---\n- [ ] one\n```\n- [ ] code\n```\n- [x] two";
  assert.deepEqual(taskLines(md), [3, 7]);
  assert.equal(toggleTask(md, 1).split("\n")[7], "- [ ] two");
  assert.equal(toggleTask(md, 0).split("\n")[3], "- [x] one");
  const out = html("- [ ] a\n- [x] b");
  assert.match(out, /data-task="0"/);
  assert.match(out, /data-task="1" checked/);
});

test("relative Markdown links and images resolve in the vault; web links open a new tab", () => {
  const out = html("[i](../Inbox.md) ![c](../img/cat.png) [w](https://example.com)");
  assert.match(out, /href="#\/Inbox.md" data-path="Inbox.md">i/);
  assert.match(out, /src="\/api\/file\?path=img%2Fcat.png"/);
  assert.match(out, /href="https:\/\/example.com" target="_blank" rel="noopener noreferrer"/);
});
