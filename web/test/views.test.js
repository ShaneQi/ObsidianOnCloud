import { test } from "node:test";
import assert from "node:assert/strict";
import { renderCanvas } from "../src/client/canvas.js";
import { buildRows, evaluateBase, formatDate, parseExpr, renderBaseView } from "../src/client/bases.js";
import { escapeHtml, makeResolver } from "../src/client/markdown.js";

const canvasCtx = (paths) => ({
  escapeHtml,
  resolve: makeResolver(paths),
  fileUrl: (p) => `/api/file?path=${encodeURIComponent(p)}`,
  linkHref: (p) => `#/${p}`,
  renderText: (md) => `<p>${escapeHtml(md)}</p>`,
});

test("canvas: cards at their positions, groups, edges with arrows and labels", () => {
  const text = JSON.stringify({
    nodes: [
      { id: "g", type: "group", x: -50, y: -50, width: 600, height: 300, label: "Team", color: "4" },
      { id: "a", type: "text", text: "Hello", x: 0, y: 0, width: 200, height: 80 },
      { id: "b", type: "file", file: "Notes/Plan.md", x: 300, y: 0, width: 200, height: 80, color: "#ff0000" },
      { id: "c", type: "file", file: "cat.png", x: 0, y: 150, width: 100, height: 100 },
      { id: "d", type: "link", url: "https://example.com", x: 300, y: 150, width: 200, height: 60 },
      { id: "e", type: "file", file: "Missing.md", x: 600, y: 150, width: 100, height: 60 },
    ],
    edges: [{ id: "1", fromNode: "a", fromSide: "right", toNode: "b", toSide: "left", label: "uses" }, { id: "2", fromNode: "a", toNode: "c", toEnd: "none" }],
  });
  const html = renderCanvas(text, canvasCtx(["Notes/Plan.md", "cat.png"]));
  assert.match(html, /canvas-group[^"]*" style="left:40px;top:40px;width:600px;height:300px;--card:#08b94e;"/);
  assert.match(html, /<p>Hello<\/p>/);
  assert.match(html, /data-path="Notes\/Plan.md">Plan</);
  assert.match(html, /<img src="\/api\/file\?path=cat.png"/);
  assert.match(html, /href="https:\/\/example.com"/);
  assert.match(html, /missing file/);
  assert.equal((html.match(/stroke-width="2"/g) || []).length, 2);
  assert.equal((html.match(/marker-end/g) || []).length, 1, "toEnd none has no arrow");
  assert.match(html, /canvas-edge-label[^>]*>uses</);
  assert.match(renderCanvas("{oops", canvasCtx([])), /isn't valid JSON/);
  assert.match(renderCanvas("{}", canvasCtx([])), /empty/);
});

test("expressions parse with precedence and member calls", () => {
  assert.deepEqual(parseExpr("a + b * 2 > 3 && !c").k, "bin");
  assert.throws(() => parseExpr("a +"), /unexpected end/);
  assert.throws(() => parseExpr("a b"), /unexpected/);
  assert.equal(formatDate(new Date(2026, 0, 5, 14, 7), "YYYY-MM-DD ddd HH:mm [at] h A"), "2026-01-05 Mon 14:07 at 2 PM");
});

const FILES = [
  { path: "Books/Dune.md", size: 100, mtime: Date.parse("2026-12-10T00:00:00Z") / 1000 },
  { path: "Books/Emma.md", size: 200, mtime: Date.parse("2026-12-01T00:00:00Z") / 1000 },
  { path: "Books/Old/Iliad.md", size: 300, mtime: Date.parse("2025-01-01T00:00:00Z") / 1000 },
  { path: "Inbox.md", size: 10, mtime: Date.parse("2026-12-15T00:00:00Z") / 1000 },
  { path: "Books/cover.png", size: 5000, mtime: 1 },
  { path: "Library.base", size: 1, mtime: 1 },
];
const META = [
  { path: "Books/Dune.md", frontMatter: "tags: [book, scifi]\nrating: 5\nprice: 12.5\nread: 2026-11-02\nauthor: \"[[Herbert]]\"\ncover: \"[[cover.png]]\"\ndone: true", tags: [], links: ["Herbert"], embeds: [] },
  { path: "Books/Emma.md", frontMatter: "tags: book\nrating: 3\nprice: 8\nread: 2026-06-10\ndone: false", tags: ["classic"], links: ["Inbox"], embeds: [] },
  { path: "Books/Old/Iliad.md", frontMatter: "rating: 4\nstatus: reading", tags: ["book/epic"], links: [], embeds: [] },
  { path: "Inbox.md", frontMatter: null, tags: [], links: ["Dune"], embeds: [] },
];
const ctx = { basePath: "Library.base", resolve: makeResolver(FILES.map((f) => f.path)) };
const rows = buildRows(FILES, META);
const names = (view) => view.groups.flatMap((g) => g.rows.map((r) => r.file.path));

test("bases: global and view filters, formulas, sort, limit, groupBy, summaries", () => {
  const base = `
filters:
  and:
    - file.hasTag("book")
    - file.ext == "md"
formulas:
  value: "rating / price"
  label: 'if(rating >= 4, "great", "ok") + " (" + rating + ")"'
  twice: "formula.value * 2"
  recent: 'file.mtime > date("2026-11-01")'
properties:
  note.rating:
    displayName: Stars
views:
  - type: table
    name: All
    order: [file.name, note.rating, formula.label, formula.twice]
    sort:
      - property: note.rating
        direction: DESC
    summaries:
      note.rating: Average
  - type: cards
    name: Top
    image: note.cover
    filters: 'rating > 3 && !file.inFolder("Books/Old")'
  - type: list
    name: By folder
    limit: 2
    groupBy:
      property: file.folder
      direction: ASC
  - type: kanban
    name: Recent
    filters:
      or:
        - formula.recent
        - not:
            - file.hasTag("book")
`;
  const r = evaluateBase(base, rows, ctx);
  assert.deepEqual(r.errors, []);
  const [all, top, byFolder, recent] = r.views;
  assert.deepEqual(names(all), ["Books/Dune.md", "Books/Old/Iliad.md", "Books/Emma.md"], "tag hierarchy: book/epic counts; sorted by rating desc");
  assert.equal(all.groups[0].rows[0].values["formula.label"], "great (5)");
  assert.equal(all.groups[0].rows[0].values["formula.twice"], 0.8);
  assert.equal(all.summaries["note.rating"].value, 4);
  assert.deepEqual(names(top), ["Books/Dune.md"]);
  assert.equal(byFolder.total, 3);
  assert.equal(byFolder.shown, 2);
  assert.deepEqual(names(recent), ["Books/Dune.md", "Books/Emma.md"]);

  const html = renderBaseView(r, 0, { escapeHtml, resolve: ctx.resolve, linkHref: (p) => `#/${p}`, fileUrl: (p) => `/f/${p}` });
  assert.match(html, /<th>Stars<\/th>/);
  assert.match(html, /data-base-view="1"/);
  assert.match(html, /Average<\/span> 4/);
  const cards = renderBaseView(r, 1, { escapeHtml, resolve: ctx.resolve, linkHref: (p) => `#/${p}`, fileUrl: (p) => `/f/${p}` });
  assert.match(cards, /<img src="\/f\/Books\/cover.png"/);
  const kanban = renderBaseView(r, 3, { escapeHtml, resolve: ctx.resolve, linkHref: (p) => `#/${p}`, fileUrl: (p) => `/f/${p}` });
  assert.match(kanban, /shown as a table here/);
});

test("bases: links, lists, dates, this, and errors are reported, not thrown", () => {
  const base = `
views:
  - type: table
    name: Links
    filters:
      - 'file.hasLink("Dune") || author == link("Herbert")'
  - type: table
    name: Dates
    filters: 'read >= date("2026-07-01") && read < now() && tags.contains("scifi") && file.name.startsWith("D")'
  - type: table
    name: This
    filters: 'file.links.contains(this.file.basename) || file.path == this.file.path'
  - type: table
    name: Bad
    filters: 'nosuch(1)'
`;
  const r = evaluateBase(base, rows, ctx);
  assert.deepEqual(names(r.views[0]), ["Books/Dune.md", "Inbox.md"]);
  assert.deepEqual(names(r.views[1]), ["Books/Dune.md"]);
  assert.deepEqual(names(r.views[2]), ["Library.base"]);
  assert.deepEqual(names(r.views[3]), []);
  assert.match(r.errors.join("\n"), /nosuch\(\) isn't supported/);
  assert.match(evaluateBase("views: [", rows, ctx).errors[0], /YAML can't be read/);
  // No views: one table of everything that passes.
  assert.equal(evaluateBase("", rows, ctx).views[0].total, FILES.length);
});

test("bases: date arithmetic with durations", () => {
  const r = evaluateBase(`
formulas:
  due: 'read + "1 week"'
  age: '(date("2026-12-11") - read) / 86400000'
views:
  - type: table
    order: [formula.due, formula.age]
    filters: 'file.basename == "Dune"'
`, rows, ctx);
  const v = r.views[0].groups[0].rows[0].values;
  assert.equal(formatDate(v["formula.due"]), "2026-11-09");
  assert.equal(Math.round(v["formula.age"]), 39);
});

test("bases: if() evaluates only the branch taken; methods on a missing value give no value", () => {
  const r = evaluateBase(`
formulas:
  value: 'if(price, (rating / price).toFixed(2), "n/a")'
  up: "status.upper()"
views:
  - type: table
    order: [formula.value, formula.up]
    filters: 'file.inFolder("Books")  && file.ext == "md"'
    sort: [{ property: file.name, direction: ASC }]
`, rows, ctx);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.views[0].groups[0].rows.map((x) => [x.values["formula.value"], x.values["formula.up"]]), [["0.40", null], ["0.38", null], ["n/a", "READING"]]);
});
