import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Vault, VaultError } from "./vault";

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (value: unknown): Result => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});

async function run(fn: () => Promise<unknown>): Promise<Result> {
  try {
    return ok(await fn());
  } catch (e) {
    if (e instanceof VaultError) return { content: [{ type: "text", text: e.message }], isError: true };
    throw e;
  }
}

const path = z.string().describe("Vault path, e.g. 'Projects/Plan.md'");
const version = z
  .string()
  .describe("The `version` returned by read_note; the call fails if the note changed since");

export function createServer(bucket: R2Bucket): McpServer {
  const vault = new Vault(bucket);
  const server = new McpServer({ name: "obsidian-vault", version: "0.1.0" });
  const read = { readOnlyHint: true, openWorldHint: false } as const;
  const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

  server.registerTool(
    "list_notes",
    {
      description: "List files and subfolders in a vault folder (the vault root by default).",
      inputSchema: z.object({
        folder: z.string().optional().describe("Folder path; omit for the root"),
        recursive: z.boolean().optional().describe("Include files in all subfolders"),
      }),
      annotations: read,
    },
    ({ folder, recursive }) =>
      run(async () => {
        const { files, folders } = await vault.list(folder, recursive ?? false);
        return { folders, files: files.map(({ path, size, modified }) => ({ path, size, modified })) };
      }),
  );

  server.registerTool(
    "read_note",
    {
      description: "Read a note. Returns its content and a `version` to pass when changing it.",
      inputSchema: z.object({ path }),
      annotations: read,
    },
    ({ path }) => run(() => vault.read(path)),
  );

  server.registerTool(
    "search_notes",
    {
      description:
        "Find notes whose name or text contains the query (case-insensitive). Content search covers the most recently changed notes.",
      inputSchema: z.object({
        query: z.string(),
        folder: z.string().optional().describe("Limit to this folder"),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      annotations: read,
    },
    ({ query, folder, limit }) => run(() => vault.search(query, folder, limit ?? 20)),
  );

  server.registerTool(
    "write_note",
    {
      description:
        "Create a note, or replace a whole note. To replace an existing note, pass the `version` from read_note. Prefer append_note or replace_in_note for small changes.",
      inputSchema: z.object({ path, content: z.string(), version: version.optional() }),
      annotations: write,
    },
    ({ path, content, version }) => run(() => vault.write(path, content, version)),
  );

  server.registerTool(
    "append_note",
    {
      description: "Add text to the end of an existing note, on a new line.",
      inputSchema: z.object({ path, text: z.string() }),
      annotations: write,
    },
    ({ path, text }) => run(() => vault.append(path, text)),
  );

  server.registerTool(
    "replace_in_note",
    {
      description:
        "Replace text inside a note. `find` must match exactly once unless `all` is true. Use this for edits instead of rewriting the whole note.",
      inputSchema: z.object({
        path,
        find: z.string(),
        replace: z.string(),
        all: z.boolean().optional(),
      }),
      annotations: write,
    },
    ({ path, find, replace, all }) => run(() => vault.replace(path, find, replace, all ?? false)),
  );

  server.registerTool(
    "move_note",
    {
      description: "Move or rename a note. Fails if the destination exists. Links in other notes are not updated.",
      inputSchema: z.object({ from: path, to: path }),
      annotations: write,
    },
    ({ from, to }) => run(() => vault.move(from, to)),
  );

  server.registerTool(
    "delete_note",
    {
      description: "Delete a note. A copy is kept and can be restored with restore_note_version.",
      inputSchema: z.object({ path, version: version.optional() }),
      annotations: { ...write, destructiveHint: true },
    },
    ({ path, version }) => run(async () => (await vault.delete(path, version), `deleted ${path}`)),
  );

  server.registerTool(
    "list_note_versions",
    {
      description: "List earlier versions of a note saved before each change made through this server.",
      inputSchema: z.object({ path }),
      annotations: read,
    },
    ({ path }) => run(() => vault.versions(path)),
  );

  server.registerTool(
    "read_note_version",
    {
      description: "Read an earlier version of a note (id from list_note_versions).",
      inputSchema: z.object({ path, id: z.string() }),
      annotations: read,
    },
    ({ path, id }) => run(() => vault.readVersion(path, id)),
  );

  server.registerTool(
    "restore_note_version",
    {
      description: "Restore an earlier version of a note, or bring back a deleted note. The current text is saved first.",
      inputSchema: z.object({ path, id: z.string() }),
      annotations: write,
    },
    ({ path, id }) => run(() => vault.restore(path, id)),
  );

  return server;
}
