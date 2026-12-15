import { test } from "node:test";
import assert from "node:assert/strict";
import { handleWebApi } from "../src/web-api.js";
import { FakeR2 } from "./helpers/fake-r2.js";

async function call(bucket, method, path, body) {
  const res = await handleWebApi(
    new Request(`https://web-api${path}`, { method, body: body == null ? undefined : JSON.stringify(body) }),
    bucket,
  );
  const type = res.headers.get("Content-Type") ?? "";
  return { status: res.status, data: type.startsWith("application/json") ? await res.json() : await res.text(), headers: res.headers };
}

test("sync paths are the /sync API, with etag conditions", async () => {
  const b = new FakeR2();
  await b.put("A.md", "one");
  const m = await call(b, "GET", "/sync/manifest");
  assert.equal(m.status, 200);
  assert.deepEqual(m.data.files.map((f) => f.path), ["A.md"]);
  const etag = m.data.files[0].etag;
  const stale = await handleWebApi(new Request("https://web-api/sync/file?path=A.md", { method: "PUT", body: "x", headers: { "If-Match": "nope" } }), b);
  assert.equal(stale.status, 412);
  const ok = await handleWebApi(new Request("https://web-api/sync/file?path=A.md", { method: "PUT", body: "two", headers: { "If-Match": `"${etag}"` } }), b);
  assert.equal(ok.status, 200);
  assert.equal(await (await b.get("A.md")).text(), "two");
});

test("search falls back to a scan without the index", async () => {
  const b = new FakeR2();
  await b.put("Notes/Apple.md", "red fruit");
  await b.put("Notes/Pear.md", "green fruit");
  const r = await call(b, "GET", "/web/search?q=green");
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.results.map((x) => x.path), ["Notes/Pear.md"]);
  assert.equal((await call(b, "GET", "/web/search?q=")).status, 400);
  assert.equal((await call(b, "POST", "/web/search?q=x")).status, 405);
});

test("move renames a file and keeps a backup", async () => {
  const b = new FakeR2();
  await b.put("Old.md", "text");
  const r = await call(b, "POST", "/web/move", { from: "Old.md", to: "Folder/New.md" });
  assert.equal(r.status, 200);
  assert.equal(r.data.path, "Folder/New.md");
  assert.equal(await b.get("Old.md"), null);
  assert.equal(await (await b.get("Folder/New.md")).text(), "text");
  assert.equal((await call(b, "POST", "/web/move", { from: "Old.md", to: "X.md" })).status, 404);
  assert.equal((await call(b, "POST", "/web/move", { from: 1 })).status, 400);
  assert.equal((await call(b, "POST", "/web/move", { from: "Folder/New.md", to: ".obsidian/x.md" })).status, 400);
});

test("versions lists backups and reads one", async () => {
  const b = new FakeR2();
  await b.put("N.md", "v1");
  const m = await call(b, "GET", "/sync/manifest");
  await handleWebApi(new Request("https://web-api/sync/file?path=N.md", { method: "PUT", body: "v2", headers: { "If-Match": m.data.files[0].etag } }), b);
  const v = await call(b, "GET", "/web/versions?path=N.md");
  assert.equal(v.data.versions.length, 1);
  assert.equal(v.data.versions[0].reason, "sync");
  const one = await call(b, "GET", `/web/version?path=N.md&id=${encodeURIComponent(v.data.versions[0].id)}`);
  assert.equal(one.data.content, "v1");
  assert.equal((await call(b, "GET", "/web/version?path=N.md&id=bad")).status, 400);
});

test("unknown paths are 404", async () => {
  assert.equal((await call(new FakeR2(), "GET", "/mcp")).status, 404);
});

test("reindex runs one batch and says when it is done", async () => {
  const { FakeD1 } = await import("./helpers/fake-d1.js");
  const { SearchIndex } = await import("../src/search-index.js");
  const b = new FakeR2();
  for (let i = 0; i < 250; i++) await b.put(`N${i}.md`, `note ${i}`);
  const index = new SearchIndex(new FakeD1());
  const hit = (method = "POST") => handleWebApi(new Request("https://web-api/web/reindex", { method }), b, index);
  assert.equal((await hit("GET")).status, 405);
  const first = await (await hit()).json();
  assert.deepEqual([first.indexed, first.pending, first.done], [200, 50, false]);
  const second = await (await hit()).json();
  assert.deepEqual([second.indexed, second.pending, second.done], [50, 0, true]);
  assert.equal((await handleWebApi(new Request("https://web-api/web/reindex", { method: "POST" }), b, null)).status, 500);
});
