import { test } from "node:test";
import assert from "node:assert/strict";
import { candidateNotes, companionInfo, findWork, linkTarget, parseFrontMatter } from "../src/work.js";

const note = ({ source, etag, orphan = false }, body = "Text.") =>
  `---\ncompanion: true\nsource: "[[${source}]]"\nsource_etag: ${etag}\norphan: ${orphan}\n---\n${body}\n`;

test("front matter parsing and companion info", () => {
  assert.deepEqual(parseFrontMatter("---\na: 1\nb: \"x y\"\nc: 'it''s'\nlist:\n  - q\nd: v # note\n---\nbody"), { a: "1", b: "x y", c: "it's", list: "", d: "v" });
  assert.equal(parseFrontMatter("no front matter"), null);
  assert.equal(parseFrontMatter("---\na: 1\nnever closed"), null);
  assert.equal(linkTarget('[[Scans/R.pdf|Report]]'), "Scans/R.pdf");
  assert.equal(linkTarget("![[/Scans/R.pdf]]"), "Scans/R.pdf");
  assert.equal(linkTarget("Scans/R.pdf"), "Scans/R.pdf");
  assert.deepEqual(companionInfo("A/x.pdf.comp.md", note({ source: "A/x.pdf", etag: "e1" })), { source: "A/x.pdf", source_etag: "e1", orphan: false });
  assert.deepEqual(companionInfo("A/x.pdf.comp.md", "---\ncompanion: true\n---\n"), { source: "A/x.pdf", source_etag: "", orphan: false }, "source defaults to the name");
  assert.equal(companionInfo("A/x.pdf.comp.md", "---\ncompanion: false\n---\n"), null);
  assert.equal(companionInfo("A/x.pdf.comp.md", "plain"), null);
  assert.deepEqual(companionInfo("A/x.pdf.md", "---\ncompanion: true\n---\n").source, "A/x.pdf", "an older name: the source is the name without .md");
  assert.equal(companionInfo("A/x.pdf", note({ source: "A/x.pdf", etag: "e" })), null, "only notes");
});

test("findWork: every case", () => {
  const files = [
    { path: "new.png", etag: "n1" },
    { path: "ok.pdf", etag: "o1" }, { path: "ok.pdf.comp.md", etag: "x" },
    { path: "stale.pdf", etag: "s2" }, { path: "stale.pdf.comp.md", etag: "x" },
    { path: "taken.docx", etag: "t1" }, { path: "taken.docx.comp.md", etag: "x" },
    { path: "gone.pdf.comp.md", etag: "x" },
    { path: "marked.pdf.comp.md", etag: "x" },
    { path: "back.jpg", etag: "b1" }, { path: "back.jpg.comp.md", etag: "x" },
    { path: "New folder/renamed.pdf", etag: "r1" }, { path: "old name.pdf.comp.md", etag: "x" },
    { path: "Scan.pdf", etag: "p1" }, { path: "Scan.md", etag: "x" },
    { path: "plain note.md", etag: "x" },
  ];
  const companions = [
    { path: "ok.pdf.comp.md", source: "ok.pdf", source_etag: "o1", orphan: false },
    { path: "stale.pdf.comp.md", source: "stale.pdf", source_etag: "s1", orphan: false },
    { path: "gone.pdf.comp.md", source: "gone.pdf", source_etag: "g1", orphan: false },
    { path: "marked.pdf.comp.md", source: "marked.pdf", source_etag: "m1", orphan: true },
    { path: "back.jpg.comp.md", source: "back.jpg", source_etag: "b1", orphan: true },
    { path: "old name.pdf.comp.md", source: "old name.pdf", source_etag: "r1", orphan: false },
    { path: "Scan.md", source: "Scan.pdf", source_etag: "p0", orphan: false },
  ];
  const w = findWork(files, companions);
  assert.deepEqual(w.map((i) => [i.type, i.note]), [
    ["move", "Scan.md"],
    ["move", "old name.pdf.comp.md"],
    ["name_taken", "taken.docx.comp.md"],
    ["stale", "back.jpg.comp.md"],
    ["stale", "stale.pdf.comp.md"],
    ["new", "new.png.comp.md"],
    ["orphan", "gone.pdf.comp.md"],
  ]);
  assert.deepEqual(w[1], { type: "move", note: "old name.pdf.comp.md", to: "New folder/renamed.pdf.comp.md", file: "New folder/renamed.pdf", etag: "r1", from_file: "old name.pdf", stale: false });
  assert.deepEqual(w[0], { type: "move", note: "Scan.md", to: "Scan.pdf.comp.md", file: "Scan.pdf", etag: "p1", stale: true });
  assert.equal(w[3].reason, "the file is back; clear orphan");
  assert.equal(w[4].note_etag, "s1");
});

test("findWork: short links resolve next to the note", () => {
  const files = [{ path: "H/T/scan.pdf", etag: "p1" }, { path: "H/T/scan.md", etag: "x" }, { path: "H/T/old.png.comp.md", etag: "x" }];
  const w = findWork(files, [
    { path: "H/T/scan.md", source: "scan.pdf", source_etag: "", orphan: false },
    { path: "H/T/old.png.comp.md", source: "old.png", source_etag: "z", orphan: false },
  ]);
  assert.deepEqual(w.map((i) => [i.type, i.note, i.to, i.file]), [
    ["move", "H/T/scan.md", "H/T/scan.pdf.comp.md", "H/T/scan.pdf"],
    ["orphan", "H/T/old.png.comp.md", undefined, "H/T/old.png"],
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
    [{ path: "a.png", etag: "e" }, { path: "b.png", etag: "e" }, { path: "old.png.comp.md", etag: "x" }],
    [{ path: "old.png.comp.md", source: "old.png", source_etag: "e", orphan: false }],
  );
  assert.deepEqual(w.map((i) => i.type), ["new", "new", "orphan"]);
});

test("candidateNotes: a companion has one name, <file>.comp.md", () => {
  const paths = [
    "Scan.pdf", "Scan.pdf.comp.md", "a.png.comp.md", "b.txt.comp.md", "c.md.comp.md", "Meeting 2.5.md", "notes.comp.md",
    "Docs/.comp.md", "Scan.md", "Old.pdf.md", "Daily/2026-12-16.md",
  ];
  assert.deepEqual(candidateNotes(paths, { legacy: false }), ["Scan.pdf.comp.md", "a.png.comp.md"]);
  // Older names are read too, only so they can be moved to the new name.
  assert.deepEqual(candidateNotes(paths), ["Scan.pdf.comp.md", "a.png.comp.md", "Meeting 2.5.md", "Scan.md", "Old.pdf.md"]);
});

test("findWork: companions with an older name are moved to <file>.comp.md", () => {
  const files = [
    { path: "a.pdf", etag: "a1" }, { path: "a.pdf.md", etag: "x" },
    { path: "b.png", etag: "b1" }, { path: "b.md", etag: "x" },
    { path: "c.jpg", etag: "c1" }, { path: "c.jpg.md", etag: "x" }, { path: "c.jpg.comp.md", etag: "y" },
  ];
  const w = findWork(files, [
    { path: "a.pdf.md", source: "a.pdf", source_etag: "a1", orphan: false },
    { path: "b.md", source: "b.png", source_etag: "old", orphan: false },
    { path: "c.jpg.md", source: "c.jpg", source_etag: "c1", orphan: false },
    { path: "c.jpg.comp.md", source: "c.jpg", source_etag: "c1", orphan: false },
  ]);
  // c.jpg already has its .comp.md note; the older one is a duplicate and is left alone.
  assert.deepEqual(w.map((i) => [i.type, i.note, i.to, i.stale]), [
    ["move", "a.pdf.md", "a.pdf.comp.md", false],
    ["move", "b.md", "b.png.comp.md", true],
  ]);
});
