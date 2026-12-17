// The MCP tools: definitions, argument checks, the ALLOW_WRITES gate and
// result formatting. Vault logic lives in vault.js.
import { UserError } from "./errors.js";
import { DEFAULT_RULES_NOTE, findCompanion } from "./companions.js";
import { linkSecret, signUploadToken } from "./upload-links.js";
import { OPS, RETENTION_DAYS, SOURCES } from "./change-log.js";
import { MAX_UPLOAD_BYTES, UPLOAD_PREFIX } from "./upload-route.js";
import { RENAMED_NOTE, Vault, folderPrefix, newFilePath, normalizePath } from "./vault.js";

// ---------- argument schemas and checks ----------

const MAX_CONTENT = 1_000_000; // characters; R2 takes more, but a note this big is a mistake
const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const opt = (spec) => ({ ...spec, optional: true });
const bool = (description) => opt({ type: "boolean", description });
const path = str("Vault path with extension, e.g. 'Projects/Plan.md'", { maxLength: 512 });
const version = str("The `version` from read_note; refused if the note changed since", { maxLength: 128 });
const dryRun = bool("true: report what would change and write nothing");
const MAX_FILE_BYTES = 25_000_000; // decoded; the base64 request stays well inside a Worker's 128 MB
const MAX_BASE64 = Math.ceil(MAX_FILE_BYTES / 3) * 4;
const content = str(`Full note text (at most ${MAX_CONTENT} characters)`, { maxLength: MAX_CONTENT });

/** Decodes base64 (standard or URL-safe, padding optional) and refuses anything else. */
export function encodeBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_IMAGE_BYTES = 5_000_000; // larger images come back as a file instead

export function decodeBase64(input) {
  const b64 = input.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 === 1) throw new UserError("INVALID_ARGUMENTS: base64Content is not valid base64");
  let bin;
  try {
    bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  } catch {
    throw new UserError("INVALID_ARGUMENTS: base64Content is not valid base64");
  }
  if (bin.length > MAX_FILE_BYTES) throw new UserError(`TOO_LARGE: the file is over ${MAX_FILE_BYTES / 1_000_000} MB`);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function checkArgs(properties, args) {
  if (args === undefined || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) throw new UserError("INVALID_ARGUMENTS: arguments must be an object");
  const out = {};
  for (const [name, spec] of Object.entries(properties)) {
    const v = args[name];
    if (v === undefined || v === null) {
      if (!spec.optional) throw new UserError(`INVALID_ARGUMENTS: ${name} is required`);
      out[name] = undefined;
      continue;
    }
    const bad = (why) => new UserError(`INVALID_ARGUMENTS: ${name} ${why}`);
    if (spec.type === "string") {
      if (typeof v !== "string") throw bad("must be a string");
      if (spec.maxLength !== undefined && v.length > spec.maxLength) throw bad(`must be at most ${spec.maxLength} characters`);
    } else if (spec.type === "boolean") {
      if (typeof v !== "boolean") throw bad("must be true or false");
    } else if (spec.type === "integer") {
      if (!Number.isInteger(v)) throw bad("must be an integer");
      if (v < spec.minimum || v > spec.maximum) throw bad(`must be between ${spec.minimum} and ${spec.maximum}`);
    }
    out[name] = v;
  }
  const unknown = Object.keys(args).filter((k) => !(k in properties));
  if (unknown.length) throw new UserError(`INVALID_ARGUMENTS: unknown argument ${unknown.join(", ")}`);
  return out;
}

const schema = (properties) => ({
  type: "object",
  properties: Object.fromEntries(
    Object.entries(properties).map(([k, { optional, ...s }]) => [k, s]),
  ),
  required: Object.entries(properties).filter(([, s]) => !s.optional).map(([k]) => k),
  additionalProperties: false,
});

// ---------- tools ----------

const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const OVERWRITE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const tool = (name, title, description, properties, annotations, run) => ({
  name, title, description, properties, annotations: { title, ...annotations }, write: !annotations.readOnlyHint, run,
});

export const TOOLS = [
  tool("list_notes", "List notes",
    "List the files and subfolders of a vault folder (the root by default). Hidden files and folders (starting with '.') are left out.",
    { folder: opt(str("Folder path, e.g. 'Projects'; omit for the root", { maxLength: 512 })), recursive: bool("Include files in all subfolders") },
    READ,
    async ({ args, vault }) => {
      const { files, folders } = await vault.list(args.folder, args.recursive ?? false);
      return {
        summary: `${files.length} file(s), ${folders.length} folder(s) in ${args.folder || "the vault root"}`,
        data: { folders, files: files.map(({ path, size, modified }) => ({ path, size, modified })) },
      };
    }),

  tool("read_note", "Read a note",
    "Read a note's full text. Returns `version`, which write_note and delete_note need to change it.",
    { path }, READ,
    async ({ args, vault }) => {
      const note = await vault.read(args.path);
      return { summary: `${note.path} (${note.size} bytes, changed ${note.modified})`, data: note };
    }),

  tool("search_notes", "Search notes",
    "Find notes whose path or text contains every word of the query (case-insensitive substring match, " +
    "not a regex; put \"quotes\" around a phrase). Searches the whole vault through an index; edits synced by " +
    "the Vault Merge Sync plugin are found at once, others within about an hour; best matches first. Results have a snippet around the first word. " +
    "If `source` is 'scan', the index isn't ready and only the most recently changed notes were searched.",
    {
      query: str("Words to look for; \"quoted phrase\" for exact text", { maxLength: 200 }),
      folder: opt(str("Only search this folder", { maxLength: 512 })),
      limit: opt({ type: "integer", minimum: 1, maximum: 50, description: "Most results to return (default 20)" }),
    },
    READ,
    async ({ args, vault }) => {
      const r = await vault.search(args.query, args.folder, args.limit ?? 20);
      const scope = r.source === "index"
        ? `whole vault, index updated ${r.index.synced}${r.index.pending ? `, ${r.index.pending} file(s) not indexed yet` : ""}`
        : `index not ready; searched ${r.notes_searched} of ${r.notes_total} notes`;
      return { summary: `${r.results.length} match(es) (${scope})`, data: r };
    }),

  tool("reindex_search", "Rebuild the search index",
    "Bring the search index up to date with the vault: re-reads up to 200 changed files per call. " +
    "Repeat while `done` is false. Only needed when search_notes misses recent edits; an hourly job does this anyway. " +
    "Doesn't change any note.",
    {},
    { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async ({ vault }) => {
      if (!vault.index) throw new UserError("NO_INDEX: the server has no search index (SEARCH binding missing)");
      const s = await vault.index.reconcile(vault, { label: "reindex_search batch" });
      const data = { files: s.files, indexed: s.indexed, removed: s.removed, pending: s.pending, done: s.pending === 0 };
      return {
        summary: data.done
          ? `Search index up to date (${s.indexed} indexed, ${s.removed} removed this call)`
          : `${s.indexed} indexed, ${s.removed} removed; ${s.pending} file(s) left: call again`,
        data,
      };
    }),

  tool("list_companion_work", "List companion note work",
    "Companion notes: every file whose text search doesn't index (anything but .md, .txt and .canvas: PDF, image, audio...) gets a note named after the file " +
    "plus '.md' ('Scans/Report.pdf' -> 'Scans/Report.pdf.md') holding its text or a description. This lists the companions to " +
    "create, update, move, or mark orphan, and returns the vault's rules note (`rules`) with them: follow those rules to do " +
    "each item, using read_file, read_note, write_note, replace_in_note and move_note. Items are in the order to do them. " +
    "Files come from a live listing of the vault and companion notes from the search index, so uploads show at once and your own " +
    "changes through this server drop out at once: call again for the next page " +
    "until `total` is 0. Doesn't change anything.",
    {
      folder: opt(str("Only items whose file or note is in this folder", { maxLength: 512 })),
      limit: opt({ type: "integer", minimum: 1, maximum: 200, description: "Most items to return (default 50); `counts` covers all" }),
    },
    READ,
    async ({ args, vault, settings }) => {
      if (!vault.index) throw new UserError("NO_INDEX: the server has no search index (SEARCH binding missing), which this needs");
      const status = await vault.index.status();
      if (!status?.built) throw new UserError("NOT_READY: the search index hasn't covered the whole vault yet; call reindex_search until done, then try again");
      const prefix = folderPrefix(args.folder);
      const all = (await vault.index.companionWork(vault))
        .filter((i) => !prefix || [i.file, i.note, i.to].some((p) => p && p.startsWith(prefix)));
      const counts = { move: 0, name_taken: 0, stale: 0, new: 0, orphan: 0 };
      for (const i of all) counts[i.type]++;
      const rulesPath = settings.companionRules ?? DEFAULT_RULES_NOTE;
      const rulesNote = await vault.readKey(rulesPath);
      const items = all.slice(0, args.limit ?? 50);
      const data = {
        total: all.length,
        counts,
        items,
        rules_note: rulesPath,
        rules: rulesNote ? rulesNote.content : null,
        index: { synced: status.synced, pending: status.pending },
      };
      if (!rulesNote) data.warning = `The rules note '${rulesPath}' does not exist; ask the user for the rules before doing any item.`;
      if (status.pending) data.warning = [data.warning, `${status.pending} changed file(s) aren't indexed yet, so companion notes edited outside this server may be missed; call reindex_search first for an exact list.`].filter(Boolean).join(" ");
      const parts = Object.entries(counts).filter(([, n]) => n).map(([t, n]) => `${n} ${t}`);
      return {
        summary: all.length
          ? `${all.length} companion item(s): ${parts.join(", ")}. Showing ${items.length}. Follow \`rules\` for each.`
          : "No companion work: every file has an up-to-date companion note.",
        data,
      };
    }),

  tool("write_note", "Create or replace a note",
    "Create a note, or replace a whole note. Replacing needs the `version` from read_note. " +
    "Prefer append_note or replace_in_note for small changes. The previous text is kept and can be restored.",
    { path, content, version: opt(version), dry_run: dryRun }, OVERWRITE,
    async ({ args, vault }) => {
      const r = await vault.write(args.path, args.content, args.version, args.dry_run);
      return { summary: r.dry_run ? `Would ${r.action} ${r.path}` : `${r.action === "created" ? "Created" : "Replaced"} ${r.path}`, data: r };
    }),

  tool("read_file", "Read any file",
    `Get any file (image, PDF, audio, anything) at most ${MAX_FILE_BYTES / 1_000_000} MB. An image comes back as an image you can see; ` +
    "other files come back as an embedded file. Returns `version`, which write_file needs to replace the file, and `companion` when the file " +
    "has a companion note ('X.pdf' -> 'X.pdf.md') holding its content. Use read_note for Markdown text.",
    { path }, READ,
    async ({ args, vault }) => {
      const f = await vault.readBytes(args.path);
      if (f.size > MAX_FILE_BYTES) throw new UserError(`TOO_LARGE: '${f.path}' is ${f.size} bytes, over ${MAX_FILE_BYTES / 1_000_000} MB; open it in the web editor instead`);
      const { bytes, ...meta } = f;
      const data = encodeBase64(bytes);
      const block = IMAGE_TYPES.has(f.mimeType) && f.size <= MAX_IMAGE_BYTES
        ? { type: "image", data, mimeType: f.mimeType }
        : { type: "resource", resource: { uri: `obsidian-vault:///${f.path.split("/").map(encodeURIComponent).join("/")}`, mimeType: f.mimeType, blob: data } };
      const companion = await findCompanion(vault, f);
      let summary = `${f.path} (${f.mimeType}, ${f.size} bytes)`;
      if (companion) {
        const hint = companion.text === "none" || companion.text === "described"
          ? `it has no text from this file (text: ${companion.text}), only notes about it`
          : "it holds this file's content; read it with read_note instead of this file unless you need the original";
        summary += `. Companion note '${companion.path}': ${hint}.`;
        if (!companion.current) summary += " It was written for an earlier version of this file, so it may be out of date.";
      }
      return { summary, data: companion ? { ...meta, companion } : meta, blocks: [block] };
    }),

  tool("write_file", "Create or replace any file",
    `Create a file of any type (image, PDF, audio, anything) from base64 content, at most ${MAX_FILE_BYTES / 1_000_000} MB, or replace one: ` +
    "replacing needs the `version` from read_file. Use write_note for Markdown text. The previous file is kept and can be restored.",
    { path, base64Content: str(`The file's bytes, base64 encoded (at most ${MAX_FILE_BYTES / 1_000_000} MB decoded)`, { maxLength: MAX_BASE64 }), version: opt(version), dry_run: dryRun },
    OVERWRITE,
    async ({ args, vault }) => {
      const r = await vault.write(args.path, decodeBase64(args.base64Content), args.version, args.dry_run);
      return { summary: r.dry_run ? `Would ${r.action} ${r.path} (${r.size_after} bytes)` : `${r.action === "created" ? "Created" : "Replaced"} ${r.path} (${r.size} bytes)`, data: r };
    }),

  tool("create_upload_link", "Make an upload link",
    "Make a one-time link for uploading a file into the vault over plain HTTP, so its bytes never pass through the conversation. " +
    "With a shell, upload it yourself with the returned curl command; otherwise give the user the link: it opens an upload page in the browser. " +
    `The link writes only this path, once, up to ${MAX_UPLOAD_BYTES / 1_000_000} MB, until it expires. ` +
    "To replace an existing file, pass its `version` from read_file; without one, the path must not exist yet.",
    {
      path,
      version: opt(str("The current `version` of the file to replace; omit to create a new file", { maxLength: 128 })),
      expires_minutes: opt({ type: "integer", minimum: 1, maximum: 60, description: "How long the link works (default 15)" }),
    },
    OVERWRITE,
    async ({ args, vault, settings }) => {
      let current = await vault.stat(args.path);
      let p = normalizePath(args.path);
      let renamed;
      if (!current) {
        ({ path: p, renamed_from: renamed } = newFilePath(p));
        if (renamed) current = await vault.stat(p);
      }
      if (current && !args.version) throw new UserError(`EXISTS: '${current.path}' already exists. Pass its version to replace it.`);
      if (!current && args.version) throw new UserError(`NOT_FOUND: '${p}' does not exist`);
      if (current && args.version !== current.version) throw new UserError(`CHANGED: '${current.path}' changed since version ${args.version}. Read it again.`);
      const minutes = args.expires_minutes ?? 15;
      const expiresAt = new Date(Date.now() + minutes * 60_000);
      const target = current?.path ?? p;
      const token = await signUploadToken(await linkSecret(settings.linkSecret, vault), { path: target, version: current?.version ?? null, expiresAt });
      const url = `${settings.origin}${UPLOAD_PREFIX}${token}`;
      const data = {
        path: target,
        action: current ? "replace" : "create",
        // Not "url": that field holds the link that opens `path` in Obsidian (addUrls).
        upload_url: url,
        curl: `curl --fail-with-body -T <file> '${url}'`,
        expires: expiresAt.toISOString(),
        max_bytes: MAX_UPLOAD_BYTES,
        ...(renamed ? { renamed_from: renamed, note: RENAMED_NOTE } : {}),
      };
      return { summary: `Upload link for ${target}, valid for ${minutes} minute(s), one use`, data };
    }),

  tool("append_note", "Append to a note",
    "Add text to the end of an existing note, on a new line.",
    { path, text: str("Text to add", { maxLength: MAX_CONTENT }) }, WRITE,
    async ({ args, vault }) => {
      const r = await vault.append(args.path, args.text);
      return { summary: `Appended to ${r.path}`, data: r };
    }),

  tool("replace_in_note", "Replace text in a note",
    "Replace text inside a note. `find` must match exactly once (copy it from read_note, including enough " +
    "surrounding text to be unique) unless `all` is true. The previous text is kept and can be restored.",
    {
      path,
      find: str("Exact text to replace", { maxLength: MAX_CONTENT }),
      replace: str("Replacement text (empty to delete)", { maxLength: MAX_CONTENT }),
      all: bool("Replace every occurrence"),
      dry_run: dryRun,
    },
    OVERWRITE,
    async ({ args, vault }) => {
      const r = await vault.replace(args.path, args.find, args.replace, args.all ?? false, args.dry_run);
      return { summary: `${r.dry_run ? "Would replace" : "Replaced"} ${r.replaced} occurrence(s) in ${r.path}`, data: r };
    }),

  tool("move_note", "Move or rename a note",
    "Move or rename a note or any other file. Refused if the destination exists. Links to it in other notes and canvases " +
    "([[wikilinks]], embeds, Markdown links) are updated to the new path, as Obsidian does, unless update_links is false; " +
    "the result lists the notes changed (links_updated).",
    { from: path, to: path, update_links: bool("false: move only, leave links in other notes as they are (default true)"), dry_run: dryRun },
    OVERWRITE,
    async ({ args, vault }) => {
      const r = await vault.move(args.from, args.to, args.dry_run, { updateLinks: args.update_links ?? true });
      const n = (r.dry_run ? r.links_to_update : r.links_updated)?.length;
      const links = n == null ? "" : `; ${r.dry_run ? "would update" : "updated"} links in ${n} file(s)`;
      return { summary: `${r.dry_run ? "Would move" : "Moved"} ${r.from} to ${r.dry_run ? r.to : r.path}${links}`, data: r };
    }),

  tool("delete_note", "Delete a note",
    "Delete a note from every device. Needs the `version` from read_note and refuses if the note changed since. " +
    "A copy is kept and can be brought back with restore_note_version.",
    { path, version, dry_run: dryRun }, OVERWRITE,
    async ({ args, vault }) => {
      const r = await vault.delete(args.path, args.version, args.dry_run);
      return { summary: `${r.dry_run ? "Would delete" : "Deleted"} ${r.path}`, data: r };
    }),

  tool("list_note_versions", "List earlier versions",
    "List earlier versions of a note, saved before each change made through this server (not changes made on devices). Newest first.",
    { path }, READ,
    async ({ args, vault }) => {
      const r = await vault.versions(args.path);
      return { summary: `${r.length} earlier version(s) of ${normalizeForSummary(args.path)}`, data: { versions: r } };
    }),

  tool("list_changes", "List vault changes",
    `List creates, updates, deletes and moves of vault files, newest first, from the change log (kept ${RETENTION_DAYS} days). ` +
    "`source` says where each came from: mcp (these tools), plugin (Vault Merge Sync on a device), web (the web editor), " +
    "upload (an upload link), cron (the hourly name fix), external (found by the hourly check: made outside this server, " +
    "e.g. by Remotely Save, logged up to an hour late). `history` is the id of the copy kept before the change: pass it to " +
    "read_note_version or restore_note_version with `path`. Reads are not logged. Doesn't change anything.",
    {
      path: opt(str("Only changes to this file (as the old or the new path of a move)", { maxLength: 512 })),
      folder: opt(str("Only changes in this folder", { maxLength: 512 })),
      source: opt(str(`Only changes from this source: ${SOURCES.join(", ")}`, { maxLength: 16 })),
      op: opt(str(`Only this kind of change: ${OPS.join(", ")}`, { maxLength: 16 })),
      since: opt(str("Only changes at or after this time (ISO date or time, UTC unless it says otherwise)", { maxLength: 64 })),
      until: opt(str("Only changes at or before this time (ISO date or time)", { maxLength: 64 })),
      limit: opt({ type: "integer", minimum: 1, maximum: 500, description: "Most changes to return (default 50)" }),
    },
    READ,
    async ({ args, vault }) => {
      if (!vault.changes) throw new UserError("NO_CHANGE_LOG: the server has no SEARCH D1 database, where the change log is kept");
      const filters = {
        path: args.path === undefined ? undefined : normalizePath(args.path),
        folder: args.folder === undefined ? undefined : folderPrefix(args.folder) || undefined,
        source: oneOf("source", args.source, SOURCES),
        op: oneOf("op", args.op, OPS),
        since: isoTime("since", args.since),
        until: isoTime("until", args.until),
        limit: args.limit ?? 50,
      };
      const r = await vault.changes.list(filters);
      return {
        summary: `${r.changes.length} change(s)${r.more ? ", newest first; more match: narrow the filters or raise limit" : ""}`,
        data: r,
      };
    }),

  tool("read_note_version", "Read an earlier version",
    "Read an earlier version of a note; `id` comes from list_note_versions.",
    { path, id: str("Version id from list_note_versions", { maxLength: 64 }) }, READ,
    async ({ args, vault }) => {
      const r = await vault.readVersion(args.path, args.id);
      return { summary: `${r.path} as of ${r.id}`, data: r };
    }),

  tool("restore_note_version", "Restore an earlier version",
    "Put an earlier version of a note back, or bring back a deleted note. The current text is kept first.",
    { path, id: str("Version id from list_note_versions", { maxLength: 64 }), dry_run: dryRun }, OVERWRITE,
    async ({ args, vault }) => {
      const r = await vault.restore(args.path, args.id, args.dry_run);
      return { summary: `${r.dry_run ? "Would restore" : "Restored"} ${r.path} to ${r.id ?? r.restored}`, data: r };
    }),
];

for (const t of TOOLS) t.inputSchema = schema(t.properties);

const normalizeForSummary = (p) => String(p).replace(/^\/+/, "");

/** An ISO time from a tool argument (any form Date understands), or undefined. */
function isoTime(name, value) {
  if (value === undefined) return undefined;
  const t = new Date(value);
  if (Number.isNaN(t.getTime())) throw new UserError(`INVALID_ARGUMENTS: ${name} must be a date or time, e.g. '2026-12-16' or '2026-12-16T08:00:00Z'`);
  return t.toISOString();
}

function oneOf(name, value, allowed) {
  if (value !== undefined && !allowed.includes(value)) throw new UserError(`INVALID_ARGUMENTS: ${name} must be one of ${allowed.join(", ")}`);
  return value;
}

/** Tool list as sent to clients; write tools say so when writes are off. */
export function listTools(settings) {
  return TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.write && !settings.allowWrites ? `${t.description} (Writing is disabled on this server.)` : t.description,
    inputSchema: t.inputSchema,
    annotations: t.annotations,
  }));
}

/**
 * Link that opens a note in the Obsidian app, when OBSIDIAN_VAULT is set: the web editor's
 * https /open page when WEB_URL is set (it forwards to obsidian://open; chat apps only make
 * https links tappable), else the obsidian:// link itself.
 */
export function noteUrl(path, vaultName, webUrl) {
  const query = `vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(path)}`;
  return webUrl ? `${webUrl}/open?${query}` : `obsidian://open?${query}`;
}

function addUrls(data, vaultName, webUrl) {
  if (!vaultName || !data || typeof data !== "object") return data;
  const url = (p) => noteUrl(p, vaultName, webUrl);
  if (typeof data.path === "string" && !data.deleted) data.url = url(data.path);
  for (const list of [data.files, data.results]) if (Array.isArray(list)) for (const f of list) f.url = url(f.path);
  return data;
}

/** `stores`: { bucket: the R2 binding, index: a SearchIndex or null, changes: a ChangeLog or null }. */
export async function runTool(t, rawArgs, settings, stores) {
  const started = Date.now();
  try {
    const args = checkArgs(t.properties, rawArgs);
    if (t.write && !settings.allowWrites && !args.dry_run) {
      throw new UserError("WRITES_DISABLED: set ALLOW_WRITES=true on the server to enable writes (dry_run still works)");
    }
    const { summary, data, blocks = [] } = await t.run({ args, settings, vault: new Vault(stores.bucket, undefined, stores.index, stores.changes ?? null) });
    addUrls(data, settings.vaultName, settings.webUrl);
    console.log(`tool ${t.name}: ok (${Date.now() - started} ms)`);
    return {
      content: [{ type: "text", text: summary }, { type: "text", text: JSON.stringify(data, null, 2) }, ...blocks],
      structuredContent: data,
    };
  } catch (e) {
    if (e instanceof UserError) {
      console.log(`tool ${t.name}: error (${Date.now() - started} ms)`);
      return { content: [{ type: "text", text: e.message }], isError: true };
    }
    console.error(`tool ${t.name}: failed (${Date.now() - started} ms)`, e);
    return { content: [{ type: "text", text: `Unexpected error: ${e?.message ?? e}` }], isError: true };
  }
}
