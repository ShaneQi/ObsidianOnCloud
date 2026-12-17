import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { ACCESS_ENV, TOKEN, signToken } from "./helpers/access.js";

const env = (extra = {}) => ({ ...ACCESS_ENV, VAULT: new FakeR2(), ALLOW_WRITES: "true", ...extra });

async function post(e, body, token = TOKEN) {
  const res = await worker.fetch(
    new Request("https://vault.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token && { "Cf-Access-Jwt-Assertion": token }) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    e,
  );
  return { status: res.status, body: res.status === 200 ? await res.json() : await res.text() };
}

const rpc = (e, method, params, id = 1) => post(e, { jsonrpc: "2.0", id, method, params });
async function call(e, name, args) {
  const { body } = await rpc(e, "tools/call", { name, arguments: args });
  const r = body.result;
  return { error: r.isError ? r.content[0].text : null, out: r.structuredContent, text: r.content[0].text };
}

// ---------- endpoints and Access ----------

test("/health and / are open and reveal nothing", async () => {
  for (const p of ["/health", "/healthz", "/"]) {
    const res = await worker.fetch(new Request(`https://vault.example${p}`), {});
    assert.equal(res.status, 200);
  }
});

test("missing Access settings fail closed with 500", async () => {
  const res = await post({ VAULT: new FakeR2() }, { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(res.status, 500);
});

test("Access token checks", async () => {
  const e = env();
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  assert.equal((await post(e, ping, null)).status, 401);
  assert.equal((await post(e, ping, TOKEN.slice(0, -4) + "AAAA")).status, 401, "bad signature");
  assert.equal((await post(e, ping, await signToken({ aud: ["other"] }))).status, 401, "wrong aud");
  assert.equal((await post(e, ping, await signToken({ iss: "https://evil.cloudflareaccess.com" }))).status, 401, "wrong iss");
  assert.equal((await post(e, ping, await signToken({ exp: Math.floor(Date.now() / 1000) - 3600 }))).status, 401, "expired");
  assert.equal((await post(e, ping, await signToken({}, { kid: "nope" }))).status, 401, "unknown kid");
  const ok = await post(e, ping);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.result, {});
});

test("non-POST on /mcp is 405 after auth", async () => {
  const res = await worker.fetch(new Request("https://vault.example/mcp", { headers: { "Cf-Access-Jwt-Assertion": TOKEN } }), env());
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("Allow"), "POST");
});

test("config errors answer 500 with the message", async () => {
  let res = await post(env({ ALLOW_WRITES: "yes" }), { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(res.status, 500);
  assert.match(res.body, /ALLOW_WRITES must be true or false/);
  res = await post(env({ VAULT: undefined }), { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.match(res.body, /VAULT/);
});

// ---------- protocol ----------

test("initialize returns instructions and a truthful title", async () => {
  const { body } = await rpc(env(), "initialize", { protocolVersion: "2025-03-26" });
  assert.equal(body.result.protocolVersion, "2025-03-26");
  assert.match(body.result.instructions, /read a note before changing it/i);
  assert.match(body.result.instructions, /X\.comp\.md/, "names companion notes, for reading");
  assert.doesNotMatch(body.result.instructions, /list_companion_work/, "companion work is the companion Worker's");
  assert.match(body.result.serverInfo.title, /read and write/);
});

test("bad JSON, unknown method, notifications and batches", async () => {
  const e = env();
  const bad = await post(e, "{nope");
  assert.equal(bad.status, 400);
  assert.equal(JSON.parse(bad.body).error.code, -32700);
  assert.equal((await rpc(e, "nope/nope")).body.error.code, -32601);
  assert.equal((await post(e, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const batch = await post(e, [{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" }]);
  assert.equal(batch.body.length, 2);
  assert.equal((await rpc(e, "tools/call", { name: "nope" })).body.error.code, -32602);
});

test("every tool has a title, description, schema and accurate annotations", async () => {
  const { body } = await rpc(env(), "tools/list");
  const tools = Object.fromEntries(body.result.tools.map((t) => [t.name, t]));
  assert.equal(Object.keys(tools).length, 16);
  for (const t of Object.values(tools)) {
    assert.ok(t.title && t.description && t.inputSchema?.type === "object", t.name);
    assert.equal(t.annotations.openWorldHint, false, t.name);
  }
  for (const n of ["list_notes", "read_note", "search_notes", "list_note_versions", "read_note_version", "reindex_search", "read_file", "list_changes"]) {
    assert.equal(tools[n].annotations.readOnlyHint, true, n);
  }
  for (const n of ["write_note", "replace_in_note", "move_note", "delete_note", "restore_note_version", "write_file", "create_upload_link"]) {
    assert.equal(tools[n].annotations.destructiveHint, true, n);
  }
  assert.equal(tools.append_note.annotations.destructiveHint, false);
});

// ---------- writes gate ----------

test("writes are off by default; dry_run still works; reads work", async () => {
  const e = env({ ALLOW_WRITES: undefined });
  await e.VAULT.device("Note.md", "hello");
  const { body } = await rpc(e, "tools/list");
  assert.match(body.result.tools.find((t) => t.name === "write_note").description, /Writing is disabled/);
  assert.match((await call(e, "append_note", { path: "Note.md", text: "x" })).error, /^WRITES_DISABLED/);
  const dry = await call(e, "replace_in_note", { path: "Note.md", find: "hello", replace: "bye", dry_run: true });
  assert.equal(dry.error, null);
  assert.equal(dry.out.dry_run, true);
  assert.equal((await call(e, "read_note", { path: "Note.md" })).out.content, "hello");
});

// ---------- argument validation ----------

test("arguments are validated with precise messages", async () => {
  const e = env();
  assert.match((await call(e, "read_note", {})).error, /path is required/);
  assert.match((await call(e, "read_note", { path: 3 })).error, /path must be a string/);
  assert.match((await call(e, "read_note", { path: "a.md", extra: 1 })).error, /unknown argument extra/);
  assert.match((await call(e, "search_notes", { query: "x", limit: 99 })).error, /limit must be between 1 and 50/);
  assert.match((await call(e, "read_note", { path: "../x.md" })).error, /'\.\.'/);
  assert.match((await call(e, "read_note", { path: ".history/x" })).error, /^HIDDEN_PATH/);
  assert.match((await call(e, "read_note", { path: "_remotely-save-metadata-on-remote.json" })).error, /^HIDDEN_PATH/);
  assert.match((await call(e, "read_note_version", { path: "a.md", id: "../../b" })).error, /^INVALID_ARGUMENTS/);
});

// ---------- results ----------

test("results start with a text line and carry obsidian:// urls when OBSIDIAN_VAULT is set", async () => {
  const e = env({ OBSIDIAN_VAULT: "My Vault" });
  await e.VAULT.device("Daily/Today.md", "hi");
  const r = await call(e, "read_note", { path: "Daily/Today.md" });
  assert.match(r.text, /^Daily\/Today\.md \(2 bytes/);
  assert.equal(r.out.url, "obsidian://open?vault=My%20Vault&file=Daily%2FToday.md");
  const l = await call(e, "list_notes", { folder: "Daily" });
  assert.equal(l.out.files[0].url, r.out.url);
});

test("with WEB_URL, urls are https links to the web editor's /open page", async () => {
  const e = env({ OBSIDIAN_VAULT: "My Vault", WEB_URL: "https://web.example/" });
  await e.VAULT.device("Daily/Today.md", "hi");
  const r = await call(e, "read_note", { path: "Daily/Today.md" });
  assert.equal(r.out.url, "https://web.example/open?vault=My%20Vault&file=Daily%2FToday.md");
  const l = await call(e, "list_notes", { folder: "Daily" });
  assert.equal(l.out.files[0].url, r.out.url);
});

test("WEB_URL must be an https URL", async () => {
  for (const bad of ["http://web.example", "web.example", "https://web.example?x=1"]) {
    const { settingsFrom } = await import("../src/index.js");
    assert.throws(() => settingsFrom({ VAULT: new (class { get() {} })(), WEB_URL: bad }), /WEB_URL/);
  }
});

test("the MCP Worker no longer serves /sync (that is obsidian-vault-sync)", async () => {
  const { default: mcpWorker } = await import("../src/index.js");
  const { ACCESS_ENV: A, TOKEN: T } = await import("./helpers/access.js");
  const { FakeR2: R } = await import("./helpers/fake-r2.js");
  const res = await mcpWorker.fetch(new Request("https://vault.example/sync/manifest", { headers: { "Cf-Access-Jwt-Assertion": T } }), { ...A, VAULT: new R() });
  assert.equal(res.status, 404);
});
