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

test("candidateNotes: only notes that could be companions are read", () => {
  const paths = ["Scan.pdf", "Scan.md", "Scan.pdf.md", "a.png.md", "notes.md", "b.txt.md", "Daily/2026-12-16.md", "Docs/x.docx", "Docs/x.md", "c.md.md"];
  assert.deepEqual(candidateNotes(paths), ["Scan.md", "Scan.pdf.md", "a.png.md", "Docs/x.md"]);
});
