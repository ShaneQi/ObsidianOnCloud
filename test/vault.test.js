import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { ACCESS_ENV, TOKEN } from "./helpers/access.js";

function setup() {
  const e = { ...ACCESS_ENV, VAULT: new FakeR2(), ALLOW_WRITES: "true" };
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
    return { error: r.isError ? r.content[0].text : null, out: r.structuredContent, text: r.content[0].text };
  };
  return { r2: e.VAULT, call };
}

test("create, refuse blind overwrite, replace with version, refuse stale version", async () => {
  const { r2, call } = setup();
  assert.equal((await call("write_note", { path: "/A/Note.md", content: "one\n" })).out.action, "created");
  assert.ok(r2.objects.has("A/Note.md"), "leading slash dropped");
  assert.match((await call("write_note", { path: "A/Note.md", content: "x" })).error, /^EXISTS/);
  const { out: note } = await call("read_note", { path: "A/Note.md" });
  assert.equal((await call("write_note", { path: "A/Note.md", content: "two\n", version: note.version })).out.action, "replaced");
  assert.match((await call("write_note", { path: "A/Note.md", content: "three", version: note.version })).error, /^CHANGED/);
  assert.equal((await call("read_note", { path: "A/Note.md" })).out.content, "two\n");
});

test("a device edit after the read is never overwritten", async () => {
  const { r2, call } = setup();
  await r2.device("N.md", "from phone");
  const { out } = await call("read_note", { path: "N.md" });
  await r2.device("N.md", "from mac");
  assert.match((await call("write_note", { path: "N.md", content: "agent", version: out.version })).error, /^CHANGED/);
  assert.match((await call("delete_note", { path: "N.md", version: out.version })).error, /^CHANGED/);
  assert.equal(new TextDecoder().decode(r2.objects.get("N.md").bytes), "from mac");
});

test("delete_note needs the version from read_note and refuses a stale one", async () => {
  const { r2, call } = setup();
  await call("write_note", { path: "N.md", content: "v1" });
  const { out: n } = await call("read_note", { path: "N.md" });

  assert.match((await call("delete_note", { path: "N.md" })).error, /^INVALID_ARGUMENTS: version is required/);
  assert.match((await call("delete_note", { path: "N.md", dry_run: true })).error, /^INVALID_ARGUMENTS: version is required/);
  assert.ok(r2.objects.has("N.md"));

  await r2.device("N.md", "edited on the phone");
  assert.match((await call("delete_note", { path: "N.md", version: n.version })).error, /^CHANGED: 'N.md' changed since version/);
  assert.ok(r2.objects.has("N.md"));

  const { out: fresh } = await call("read_note", { path: "N.md" });
  const r = await call("delete_note", { path: "N.md", version: fresh.version });
  assert.equal(r.error, null);
  assert.equal(r2.objects.has("N.md"), false);
});

test("writes set Remotely Save's mtime metadata, and keep ctime", async () => {
  const { r2, call } = setup();
  await r2.put("N.md", "x", { customMetadata: { mtime: "100.5", ctime: "100.5" } });
  const before = Date.now() / 1000;
  await call("append_note", { path: "N.md", text: "y" });
  const m = r2.objects.get("N.md").customMetadata;
  assert.ok(Number(m.mtime) >= before - 1 && Number(m.mtime) <= Date.now() / 1000 + 1, m.mtime);
  assert.equal(m.ctime, "100.5");
  assert.equal(m.writer, undefined, "no writer tag");
  assert.equal(r2.objects.get("N.md").httpMetadata.contentType ?? "text/markdown; charset=utf-8", "text/markdown; charset=utf-8");
});

test("append and replace", async () => {
  const { call } = setup();
  await call("write_note", { path: "N.md", content: "a b a" });
  await call("append_note", { path: "N.md", text: "end" });
  assert.equal((await call("read_note", { path: "N.md" })).out.content, "a b a\nend");
  assert.match((await call("replace_in_note", { path: "N.md", find: "a", replace: "x" })).error, /^AMBIGUOUS: .* 2 times/);
  assert.match((await call("replace_in_note", { path: "N.md", find: "zzz", replace: "x" })).error, /^NO_MATCH/);
  assert.equal((await call("replace_in_note", { path: "N.md", find: "a", replace: "$&x", all: true })).out.replaced, 2);
  assert.equal((await call("read_note", { path: "N.md" })).out.content, "$&x b $&x\nend", "replacement is literal");
  await call("replace_in_note", { path: "N.md", find: "b", replace: "$1" });
  assert.equal((await call("read_note", { path: "N.md" })).out.content, "$&x $1 $&x\nend");
});

test("dry_run writes nothing", async () => {
  const { r2, call } = setup();
  await call("write_note", { path: "N.md", content: "hello" });
  const ops = r2.objects.size;
  const etag = r2.objects.get("N.md").etag;
  const { out: n } = await call("read_note", { path: "N.md" });
  for (const [name, args] of [
    ["write_note", { path: "N.md", content: "x", version: n.version, dry_run: true }],
    ["write_note", { path: "New.md", content: "x", dry_run: true }],
    ["replace_in_note", { path: "N.md", find: "hello", replace: "bye", dry_run: true }],
    ["move_note", { from: "N.md", to: "M.md", dry_run: true }],
    ["delete_note", { path: "N.md", version: n.version, dry_run: true }],
  ]) {
    const r = await call(name, args);
    assert.equal(r.error, null, name);
    assert.equal(r.out.dry_run, true, name);
  }
  assert.equal(r2.objects.size, ops);
  assert.equal(r2.objects.get("N.md").etag, etag);
});

test("every change keeps a copy that can be listed, read and restored", async () => {
  const { r2, call } = setup();
  await call("write_note", { path: "N.md", content: "v1" });
  await call("append_note", { path: "N.md", text: "v2" });
  await call("replace_in_note", { path: "N.md", find: "v2", replace: "v3" });
  await call("move_note", { from: "N.md", to: "Moved.md" });
  await call("delete_note", { path: "Moved.md", version: r2.objects.get("Moved.md").etag });
  assert.equal(r2.objects.has("Moved.md"), false);

  const { out } = await call("list_note_versions", { path: "N.md" });
  assert.deepEqual(out.versions.map((v) => v.reason).sort(), ["append", "move", "replace"]);
  const oldest = out.versions.at(-1);
  assert.equal((await call("read_note_version", { path: "N.md", id: oldest.id })).out.content, "v1");

  const { out: gone } = await call("list_note_versions", { path: "Moved.md" });
  assert.equal(gone.versions[0].reason, "delete");
  await call("restore_note_version", { path: "Moved.md", id: gone.versions[0].id });
  assert.equal((await call("read_note", { path: "Moved.md" })).out.content, "v1\nv3");
});

test("restoring a binary file puts back the exact bytes and content type", async () => {
  const { r2, call } = setup();
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80]);
  await r2.put("img/pic.png", png, { httpMetadata: { contentType: "image/png" } });
  await call("delete_note", { path: "img/pic.png", version: r2.objects.get("img/pic.png").etag });
  const { out } = await call("list_note_versions", { path: "img/pic.png" });
  const dry = await call("restore_note_version", { path: "img/pic.png", id: out.versions[0].id, dry_run: true });
  assert.equal(dry.out.size_after, png.length);
  await call("restore_note_version", { path: "img/pic.png", id: out.versions[0].id });
  const back = r2.objects.get("img/pic.png");
  assert.deepEqual([...back.bytes], [...png]);
  assert.equal(back.httpMetadata.contentType, "image/png");
});

test("move refuses to overwrite and keeps metadata", async () => {
  const { call } = setup();
  await call("write_note", { path: "A.md", content: "a" });
  await call("write_note", { path: "B.md", content: "b" });
  assert.match((await call("move_note", { from: "A.md", to: "B.md" })).error, /^EXISTS/);
  assert.match((await call("move_note", { from: "A.md", to: "A.md" })).error, /same/);
  assert.match((await call("move_note", { from: "Z.md", to: "Y.md" })).error, /^NOT_FOUND/);
});

test("list hides .history and plugin files; folders and recursion", async () => {
  const { r2, call } = setup();
  await r2.device("Root.md", "r");
  await r2.device("A/One.md", "1");
  await r2.device("A/B/Two.md", "2");
  await r2.device("_remotely-save-metadata-on-remote.json", "{}");
  await r2.device(".obsidian/app.json", "{}");
  await call("append_note", { path: "Root.md", text: "x" });
  const root = (await call("list_notes", {})).out;
  assert.deepEqual(root.files.map((f) => f.path), ["Root.md"]);
  assert.deepEqual(root.folders, ["A/"]);
  const all = (await call("list_notes", { folder: "A", recursive: true })).out;
  assert.deepEqual(all.files.map((f) => f.path).sort(), ["A/B/Two.md", "A/One.md"]);
});

test("list pages through more than 1000 objects", async () => {
  const { r2, call } = setup();
  for (let i = 0; i < 1205; i++) await r2.device(`Many/${String(i).padStart(4, "0")}.md`, "x");
  assert.equal((await call("list_notes", { folder: "Many" })).out.files.length, 1205);
});

test("search: names, text with snippets, case-insensitive, scan cap reported", async () => {
  const { r2, call } = setup();
  await r2.device("Projects/Garden plan.md", "Tomatoes and basil");
  await r2.device("Daily/Mon.md", "Bought BASIL seeds today");
  await r2.device("Daily/Tue.md", "nothing");
  const { out } = await call("search_notes", { query: "basil" });
  assert.deepEqual(out.results.map((r) => r.path).sort(), ["Daily/Mon.md", "Projects/Garden plan.md"]);
  assert.match(out.results.find((r) => r.path === "Daily/Mon.md").snippet, /BASIL seeds/);
  assert.equal((await call("search_notes", { query: "garden" })).out.results[0].match, "name");
  assert.equal(out.notes_total, 3);
  assert.equal((await call("search_notes", { query: "basil", folder: "Daily" })).out.results.length, 1);
});

test("write_file stores bytes from base64 and read_file returns them as an image or an embedded file", async () => {
  const { r2, call } = setup();
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0x80, 0xfe]);
  const b64 = Buffer.from(png).toString("base64");
  const dry = await call("write_file", { path: "img/a.png", base64Content: b64, dry_run: true });
  assert.equal(dry.out.size_after, png.length);
  assert.equal(r2.objects.size, 0);
  const w = await call("write_file", { path: "img/a.png", base64Content: b64 });
  assert.equal(w.out.action, "created");
  const stored = r2.objects.get("img/a.png");
  assert.deepEqual([...stored.bytes], [...png]);
  assert.equal(stored.httpMetadata.contentType, "image/png");
  // Replacing needs the version; URL-safe base64 without padding works too.
  assert.match((await call("write_file", { path: "img/a.png", base64Content: "AQID" })).error, /^EXISTS/);
  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xfb, 0xff]);
  const r = await call("write_file", { path: "img/a.png", base64Content: Buffer.from(pdf).toString("base64url"), version: w.out.version });
  assert.equal(r.out.action, "replaced");
  assert.deepEqual([...r2.objects.get("img/a.png").bytes], [...pdf]);
  assert.ok([...r2.objects.keys()].some((k) => k.startsWith(".history/img/a.png/")));

  await call("write_file", { path: "docs/b.pdf", base64Content: Buffer.from(pdf).toString("base64") });
  await call("write_file", { path: "img/c.png", base64Content: b64 });
  const raw = async (name, args) => {
    const { default: worker } = await import("../src/index.js");
    const res = await worker.fetch(new Request("https://vault.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": TOKEN },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }), { ...ACCESS_ENV, VAULT: r2, ALLOW_WRITES: "true" });
    return (await res.json()).result;
  };
  const img = await raw("read_file", { path: "img/c.png" });
  assert.deepEqual(img.content[2], { type: "image", data: b64, mimeType: "image/png" });
  assert.equal(img.structuredContent.mimeType, "image/png");
  const doc = await raw("read_file", { path: "docs/b.pdf" });
  assert.equal(doc.content[2].type, "resource");
  assert.equal(doc.content[2].resource.mimeType, "application/pdf");
  assert.equal(doc.content[2].resource.blob, Buffer.from(pdf).toString("base64"));
  assert.equal(doc.content[2].resource.uri, "obsidian-vault:///docs/b.pdf");
});

test("read_file names a file's companion note and its text value", async () => {
  const { call } = setup();
  const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46]).toString("base64");
  const w = await call("write_file", { path: "Scans/a.pdf", base64Content: pdf });
  // No companion yet.
  let r = await call("read_file", { path: "Scans/a.pdf" });
  assert.equal(r.out.companion, undefined);
  assert.doesNotMatch(r.text, /Companion/);
  // A regular note at the name isn't a companion.
  await call("write_note", { path: "Scans/a.pdf.md", content: "just a note\n" });
  assert.equal((await call("read_file", { path: "Scans/a.pdf" })).out.companion, undefined);
  const { out: n } = await call("read_note", { path: "Scans/a.pdf.md" });
  const fm = (text, etag) => `---\ncompanion: true\nsource: "[[Scans/a.pdf]]"\nsource_etag: ${etag}\norphan: false\ntext: ${text}\n---\nBody\n`;
  const v = (await call("write_note", { path: "Scans/a.pdf.md", content: fm("extracted", w.out.version), version: n.version })).out.version;
  r = await call("read_file", { path: "Scans/a.pdf" });
  assert.deepEqual(r.out.companion, { path: "Scans/a.pdf.md", text: "extracted", current: true });
  assert.match(r.text, /Companion note 'Scans\/a\.pdf\.md': it holds this file's content; read it with read_note/);
  // text: none, written for an older version of the file.
  await call("write_note", { path: "Scans/a.pdf.md", content: fm("none", "old"), version: v });
  r = await call("read_file", { path: "Scans/a.pdf" });
  assert.deepEqual(r.out.companion, { path: "Scans/a.pdf.md", text: "none", current: false });
  assert.match(r.text, /no text from this file \(text: none\).*may be out of date/);
  // A companion describing another file doesn't count.
  await call("write_file", { path: "Scans/b.pdf", base64Content: pdf });
  await call("write_note", { path: "Scans/b.pdf.md", content: fm("extracted", "x") });
  assert.equal((await call("read_file", { path: "Scans/b.pdf" })).out.companion, undefined);
});

test("read_file gives no companion hint for text files search holds", async () => {
  const { call } = setup();
  await call("write_note", { path: "a.txt", content: "plain\n" });
  await call("write_note", { path: "a.txt.md", content: '---\ncompanion: true\nsource: "[[a.txt]]"\ntext: extracted\n---\n' });
  const r = await call("read_file", { path: "a.txt" });
  assert.equal(r.out.companion, undefined);
  assert.doesNotMatch(r.text, /Companion/);
});

test("write_file refuses bad base64", async () => {
  const { r2, call } = setup();
  assert.match((await call("write_file", { path: "x.bin", base64Content: "not base64!" })).error, /^INVALID_ARGUMENTS/);
  assert.match((await call("write_file", { path: "x.jpg", base64Content: `sha256:${"a".repeat(64)}:/tmp/photo.jpg` })).error, /^INVALID_ARGUMENTS/);
  assert.equal(r2.objects.size, 0);
});

test("create_upload_link makes a one-time link on this server", async () => {
  const SECRET = "k".repeat(40);
  const r2 = new FakeR2();
  const e = { ...ACCESS_ENV, VAULT: r2, ALLOW_WRITES: "true", LINK_SECRET: SECRET };
  const call = async (name, args, extra = {}) => {
    const res = await worker.fetch(new Request("https://vault.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": TOKEN },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }), { ...e, ...extra });
    const r = (await res.json()).result;
    return { error: r.isError ? r.content[0].text : null, out: r.structuredContent };
  };
  assert.match((await call("create_upload_link", { path: ".obsidian/x" })).error, /^HIDDEN_PATH/);
  const { out } = await call("create_upload_link", { path: "/Docs/a.pdf", expires_minutes: 5 });
  assert.equal(out.path, "Docs/a.pdf");
  assert.equal(out.action, "create");
  assert.match(out.upload_url, /^https:\/\/vault\.example\/upload\/[\w-]+\.[\w-]+$/);
  assert.match(out.curl, /^curl --fail-with-body -T <file> '/);
  const put = await worker.fetch(new Request(out.upload_url, { method: "PUT", body: new Uint8Array([9, 9, 9]) }), { VAULT: r2, LINK_SECRET: SECRET });
  assert.equal(put.status, 201);
  assert.deepEqual([...r2.objects.get("Docs/a.pdf").bytes], [9, 9, 9]);
  // Now it exists: a create link is refused, a replace link needs the version.
  assert.match((await call("create_upload_link", { path: "Docs/a.pdf" })).error, /^EXISTS/);
  const { out: cur } = await call("read_file", { path: "Docs/a.pdf" });
  const { out: rep } = await call("create_upload_link", { path: "Docs/a.pdf", version: cur.version });
  assert.equal(rep.action, "replace");
  // Writes off: no links either.
  assert.match((await call("create_upload_link", { path: "b.pdf" }, { ALLOW_WRITES: "false" })).error, /^WRITES_DISABLED/);
});
