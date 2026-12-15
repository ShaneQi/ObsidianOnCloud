// Copied from the ObsidianVaultSync plugin (test/merge.test.ts): the web editor must merge the same way.
import { test } from "node:test";
import assert from "node:assert/strict";
import { merge2, merge3 } from "../src/client/merge.js";

const L = { local: "iPhone", remote: "server" };

test("edits to different lines merge with no conflict", () => {
  const base = "# Day\n\n- one\n- two\n- three\n";
  const local = "# Day\n\n- ONE\n- two\n- three\n";
  const remote = "# Day\n\n- one\n- two\n- THREE\n";
  assert.deepEqual(merge3(local, base, remote, L), { text: "# Day\n\n- ONE\n- two\n- THREE\n", conflicts: 0 });
});

test("two appends to the end keep both, local first, no markers", () => {
  const base = "# Inbox\n- a\n";
  const local = "# Inbox\n- a\n- from phone\n";
  const remote = "# Inbox\n- a\n- from Claude\n";
  assert.deepEqual(merge3(local, base, remote, L), { text: "# Inbox\n- a\n- from phone\n- from Claude\n", conflicts: 0 });
});

test("appends to a note with no trailing newline keep both", () => {
  const r = merge3("a\nb\nphone", "a\nb", "a\nb\nclaude", L);
  assert.deepEqual(r, { text: "a\nb\nphone\nclaude", conflicts: 0 });
});

test("an edit plus an append merge", () => {
  const r = merge3("x\nY\nz\n", "x\ny\nz\n", "x\ny\nz\nadded\n", L);
  assert.deepEqual(r, { text: "x\nY\nz\nadded\n", conflicts: 0 });
});

test("the same edit on both sides counts once", () => {
  assert.deepEqual(merge3("a\nB\nc", "a\nb\nc", "a\nB\nc\nd", L), { text: "a\nB\nc\nd", conflicts: 0 });
});

test("the same line changed differently keeps both between markers", () => {
  const r = merge3("a\nphone\nc\n", "a\nb\nc\n", "a\nmac\nc\n", L);
  assert.equal(r.conflicts, 1);
  assert.equal(r.text, "a\n<<<<<<< iPhone\nphone\n=======\nmac\n>>>>>>> server\nc\n");
});

test("one side unchanged returns the other exactly", () => {
  assert.equal(merge3("base", "base", "remote", L).text, "remote");
  assert.equal(merge3("local", "base", "base", L).text, "local");
});

test("front matter edits to different properties merge", () => {
  const base = "---\ntags: [a]\nstatus: draft\n---\nBody\n";
  const local = "---\ntags: [a, b]\nstatus: draft\n---\nBody\n";
  const remote = "---\ntags: [a]\nstatus: done\n---\nBody\n";
  assert.deepEqual(merge3(local, base, remote, L), { text: "---\ntags: [a, b]\nstatus: done\n---\nBody\n", conflicts: 0 });
});

test("two-way merge without a base marks each differing run", () => {
  const r = merge2("a\nphone\nc\n", "a\nmac\nc\n", L);
  assert.equal(r.conflicts, 1);
  assert.equal(r.text, "a\n<<<<<<< iPhone\nphone\n=======\nmac\n>>>>>>> server\nc\n");
  assert.deepEqual(merge2("same", "same", L), { text: "same", conflicts: 0 });
});

test("edits to two neighbouring lines merge", () => {
  assert.deepEqual(merge3("A\nb\nc", "a\nb\nc", "a\nB\nc", L), { text: "A\nB\nc", conflicts: 0 });
});

test("an edit to the last line while the other side appends below it keeps both", () => {
  assert.deepEqual(merge3("a\nB\n", "a\nb\n", "a\nb\nadded\n", L), { text: "a\nB\nadded\n", conflicts: 0 });
  assert.deepEqual(merge3("a\nb\nadded\n", "a\nb\n", "a\nB\n", L), { text: "a\nB\nadded\n", conflicts: 0 });
  assert.deepEqual(merge3("new\nA\nb", "a\nb", "a\nb", L).text, "new\nA\nb");
});

test("two-way merge keeps lines only one side has, with no markers", () => {
  // The first sync after Remotely Save: the device has a trailing newline, the server an MCP append.
  const local = "# Welcome\nserver edit 2\n";
  const remote = "# Welcome\nserver edit 2\nhello from Claude (end-to-end test)";
  assert.deepEqual(merge2(local, remote, L), { text: remote, conflicts: 0 });
  assert.deepEqual(merge2("a\nonly here\nb", "a\nb", L), { text: "a\nonly here\nb", conflicts: 0 });
});
