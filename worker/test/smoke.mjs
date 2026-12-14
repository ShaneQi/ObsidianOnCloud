// End-to-end smoke test against a running Worker (wrangler dev or deployed).
// Usage: MCP_URL=http://localhost:8787/mcp MCP_TOKEN=... node test/smoke.mjs
const url = process.env.MCP_URL ?? "http://localhost:8787/mcp";
const token = process.env.MCP_TOKEN;
let id = 0;
async function rpc(method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${text}`);
  const json = text.startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").find((l) => l.startsWith("data:")).slice(5));
  if (json.error) throw new Error(`${method}: ${JSON.stringify(json.error)}`);
  return json.result;
}
const call = async (name, args) => {
  const r = await rpc("tools/call", { name, arguments: args });
  const text = r.content.map((c) => c.text).join("");
  let value;
  try { value = JSON.parse(text); } catch { value = text; }
  return { error: !!r.isError, value };
};
const check = (cond, msg) => { if (!cond) { console.error("FAIL:", msg); process.exitCode = 1; } else console.log("ok:", msg); };

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
const tools = (await rpc("tools/list", {})).tools.map((t) => t.name);
check(tools.includes("read_note") && tools.length === 11, `tools listed: ${tools.join(", ")}`);

const p = `Smoke/Test ${Date.now()}.md`;
let r = await call("write_note", { path: p, content: "# Test\nhello world\n" });
check(!r.error, "create note");
r = await call("write_note", { path: p, content: "overwrite" });
check(r.error && /already exists/.test(r.value), "refuse overwrite without version");
r = await call("read_note", { path: p });
const v1 = r.value.version;
check(r.value.content.includes("hello world"), "read note");
r = await call("append_note", { path: p, text: "appended line" });
check(!r.error, "append");
r = await call("write_note", { path: p, content: "stale", version: v1 });
check(r.error && /changed since/.test(r.value), "refuse stale version");
r = await call("replace_in_note", { path: p, find: "hello", replace: "goodbye" });
check(!r.error, "replace");
r = await call("replace_in_note", { path: p, find: "nope", replace: "x" });
check(r.error, "replace missing text fails");
r = await call("read_note", { path: p });
check(r.value.content === "# Test\ngoodbye world\nappended line", `content now: ${JSON.stringify(r.value.content)}`);
r = await call("search_notes", { query: "GOODBYE" });
check(r.value.results.some((x) => x.path === p && x.match === "content"), "search content");
r = await call("list_notes", { folder: "Smoke" });
check(r.value.files.some((f) => f.path === p), "list folder");
r = await call("list_notes", {});
check(r.value.folders.includes("Smoke/") && !r.value.folders.some((f) => f.startsWith(".")), "root list hides .history");
const p2 = p.replace("Test", "Moved");
r = await call("move_note", { from: p, to: p2 });
check(!r.error, "move");
r = await call("delete_note", { path: p2 });
check(!r.error, "delete");
r = await call("list_note_versions", { path: p2 });
check(r.value.length >= 1 && r.value[0].reason === "delete", "version saved on delete");
r = await call("restore_note_version", { path: p2, id: r.value[0].id });
check(!r.error, "restore deleted note");
r = await call("read_note", { path: p2 });
check(r.value.content.includes("goodbye"), "restored content");
r = await call("list_note_versions", { path: p });
check(r.value.length === 3, `history of original path has ${r.value.length} versions (append, replace, move)`);
r = await call("read_note", { path: ".history/x" });
check(r.error && /hidden/.test(r.value), "hidden paths refused");
r = await call("read_note", { path: "../etc" });
check(r.error, "'..' refused");
await call("delete_note", { path: p2 });
