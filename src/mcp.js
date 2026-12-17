// Minimal stateless MCP server over Streamable HTTP (JSON responses only).
import { TOOLS, listTools, runTool } from "./tools.js";

const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
export const VERSION = "0.2.0";

export const INSTRUCTIONS =
  "Read and edit the user's Obsidian vault: Markdown notes kept in the cloud and synced to their devices by the Vault Merge Sync plugin. " +
  "Paths are vault-relative with extensions ('Daily/2026-12-14.md'). Notes use Obsidian Markdown: keep YAML " +
  "front matter, [[wikilinks]] and #tags intact. Read a note before changing it. Prefer append_note and " +
  "replace_in_note over write_note, which replaces the whole note and needs the version from read_note. " +
  "read_file and write_file handle any other file (images, PDFs); for a large upload, create_upload_link gives a one-time URL to send it with curl or a browser. " +
  "Edits reach devices on their next sync, and a device that edited the same note before syncing may keep its " +
  "own copy: tell the user what you changed. Every change keeps the previous text; use list_note_versions and " +
  "restore_note_version to undo; list_changes shows what changed in the vault, when and from where. move_note updates links to the moved file in other notes. Confirm deletions with the user. " +
  "search_notes finds notes containing every word of the query anywhere in the vault; device edits synced by the " +
  "Vault Merge Sync plugin reach it at once; it holds the text of .md, .txt and .canvas files and only the names of others. " +
  "Every other file gets a companion note ('X.pdf' -> 'X.pdf.md', front matter `companion: true`) that holds its content: " +
  "for a file 'X' (PDF, image, anything not .md, .txt or .canvas), read " +
  "its companion 'X.md' instead of the file, unless the companion's `text:` is `none` or `described` or you need the original. " +
  "read_file names the companion when there is one. list_companion_work lists what to create or fix and returns the rules to follow. " +
  "Give the user the url fields as links: they open the note in the Obsidian app.";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

export async function handleMcp(request, settings, stores) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json(fail(null, -32700, "Parse error"), 400);
  }
  const batch = Array.isArray(body);
  const replies = [];
  for (const msg of batch ? body : [body]) {
    const reply = await handleMessage(msg, settings, stores);
    if (reply) replies.push(reply);
  }
  if (!replies.length) return new Response(null, { status: 202 });
  return json(batch ? replies : replies[0]);
}

async function handleMessage(msg, settings, stores) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return msg && typeof msg === "object" && "id" in msg ? fail(msg.id ?? null, -32600, "Invalid request") : null;
  }
  if (!("id" in msg)) return null; // notification

  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return ok(msg.id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "obsidian-vault", title: "Obsidian vault (read and write)", version: VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok(msg.id, {});
    case "tools/list":
      return ok(msg.id, { tools: listTools(settings) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return fail(msg.id, -32602, `Unknown tool: ${msg.params?.name}`);
      return ok(msg.id, await runTool(tool, msg.params.arguments ?? {}, settings, stores));
    }
    default:
      return fail(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}
