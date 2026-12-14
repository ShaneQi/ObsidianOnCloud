// Vault operations on an R2 bucket that Remotely Save syncs (plain files, no encryption).
//
// Compatibility rules learned from Remotely Save's source (see docs/step1-sync-test.md):
// - One object per file, key = vault path (no leading slash).
// - Devices detect server edits by LastModified + size, or by the `mtime`
//   custom metadata (seconds, as a string) when "Use Accurate MTime" is on.
//   Every write here sets `mtime` so both modes order edits correctly.
// - Paths with a segment starting with "." are never synced, so they are
//   hidden here and used for our own data (`.history/`).
// - `_remotely-save-metadata-on-remote.*` belongs to the plugin; never touch it.

export const HISTORY_PREFIX = ".history/";
const PLUGIN_FILES = new Set([
  "_remotely-save-metadata-on-remote.json",
  "_remotely-save-metadata-on-remote.bin",
]);

export class VaultError extends Error {}

export interface NoteInfo {
  path: string;
  size: number;
  modified: string;
  version: string;
}

export interface Note extends NoteInfo {
  content: string;
}

export function normalizePath(input: string): string {
  const parts = input
    .replace(/\\/g, "/")
    .split("/")
    .filter((p) => p !== "" && p !== ".");
  if (parts.length === 0) throw new VaultError("path is empty");
  if (parts.some((p) => p === "..")) throw new VaultError("path must not contain '..'");
  return parts.join("/");
}

export function isHidden(path: string): boolean {
  return PLUGIN_FILES.has(path) || path.split("/").some((p) => p.startsWith("."));
}

function visiblePath(input: string): string {
  const path = normalizePath(input);
  if (isHidden(path)) {
    throw new VaultError(`'${path}' is hidden: files or folders starting with '.' are not synced to devices`);
  }
  return path;
}

function folderPrefix(input?: string): string {
  if (!input || input.trim() === "" || input.trim() === "/") return "";
  return `${visiblePath(input)}/`;
}

const info = (o: R2Object): NoteInfo => ({
  path: o.key,
  size: o.size,
  modified: o.uploaded.toISOString(),
  version: o.etag,
});

function contentType(path: string): string {
  if (path.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (path.endsWith(".json") || path.endsWith(".canvas")) return "application/json; charset=utf-8";
  return "text/plain; charset=utf-8";
}

export class Vault {
  constructor(
    private bucket: R2Bucket,
    private now: () => Date = () => new Date(),
  ) {}

  private meta(ctime?: string) {
    const secs = (this.now().getTime() / 1000).toString();
    return { mtime: secs, ctime: ctime ?? secs };
  }

  /** Lists files (and immediate subfolders unless recursive). */
  async list(folder?: string, recursive = false): Promise<{ files: NoteInfo[]; folders: string[] }> {
    const prefix = folderPrefix(folder);
    const files: NoteInfo[] = [];
    const folders = new Set<string>();
    let cursor: string | undefined;
    do {
      const res = await this.bucket.list({
        prefix,
        cursor,
        delimiter: recursive ? undefined : "/",
        limit: 1000,
      });
      for (const o of res.objects) {
        if (isHidden(o.key) || o.key.endsWith("/")) continue;
        files.push(info(o));
      }
      for (const p of res.delimitedPrefixes) {
        if (!isHidden(p.slice(0, -1))) folders.add(p);
      }
      cursor = res.truncated ? res.cursor : undefined;
    } while (cursor);
    return { files, folders: [...folders].sort() };
  }

  async read(input: string): Promise<Note> {
    const path = visiblePath(input);
    const o = await this.bucket.get(path);
    if (!o) throw new VaultError(`'${path}' not found`);
    return { ...info(o), content: await o.text() };
  }

  /** Saves the current object under .history/ before it changes. */
  private async backup(o: R2Object, body: ArrayBuffer | string, reason: string): Promise<void> {
    const stamp = `${this.now().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 4)}`;
    await this.bucket.put(`${HISTORY_PREFIX}${o.key}/${stamp}`, body, {
      httpMetadata: o.httpMetadata,
      customMetadata: { ...o.customMetadata, reason, version: o.etag },
    });
  }

  /**
   * Creates or replaces a file. Replacing an existing file requires the
   * `version` from a previous read, so an agent never overwrites a change it
   * has not seen.
   */
  async write(input: string, content: string, version?: string): Promise<NoteInfo> {
    const path = visiblePath(input);
    const current = await this.bucket.get(path);
    if (current) {
      if (!version) {
        throw new VaultError(`'${path}' already exists. Read it first and pass its version to replace it.`);
      }
      if (version !== current.etag) {
        throw new VaultError(`'${path}' changed since version ${version} (now ${current.etag}). Read it again.`);
      }
      await this.backup(current, await current.arrayBuffer(), "write");
    } else if (version) {
      throw new VaultError(`'${path}' no longer exists`);
    }
    const put = await this.bucket.put(path, content, {
      httpMetadata: { contentType: contentType(path) },
      customMetadata: this.meta(current?.customMetadata?.ctime),
      onlyIf: current ? { etagMatches: current.etag } : undefined,
    });
    if (!put) throw new VaultError(`'${path}' changed while writing. Read it again.`);
    return info(put);
  }

  /** Read-modify-write with a conditional put, retried if the file changes underneath. */
  private async modify(input: string, reason: string, fn: (text: string) => string): Promise<NoteInfo> {
    const path = visiblePath(input);
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.bucket.get(path);
      if (!current) throw new VaultError(`'${path}' not found`);
      const before = await current.text();
      const after = fn(before);
      await this.backup(current, before, reason);
      const put = await this.bucket.put(path, after, {
        httpMetadata: current.httpMetadata ?? { contentType: contentType(path) },
        customMetadata: this.meta(current.customMetadata?.ctime),
        onlyIf: { etagMatches: current.etag },
      });
      if (put) return info(put);
    }
    throw new VaultError(`'${path}' kept changing while writing; try again`);
  }

  append(input: string, text: string): Promise<NoteInfo> {
    return this.modify(input, "append", (cur) =>
      cur === "" ? text : `${cur}${cur.endsWith("\n") ? "" : "\n"}${text}`,
    );
  }

  /** Replaces exactly one occurrence of `find` (or all, if `all`). */
  replace(input: string, find: string, replacement: string, all = false): Promise<NoteInfo> {
    if (find === "") throw new VaultError("find must not be empty");
    return this.modify(input, "replace", (cur) => {
      const count = cur.split(find).length - 1;
      if (count === 0) throw new VaultError("text to replace was not found");
      if (count > 1 && !all) {
        throw new VaultError(`text to replace appears ${count} times; add surrounding text or set all=true`);
      }
      return all ? cur.split(find).join(replacement) : cur.replace(find, () => replacement);
    });
  }

  async move(fromInput: string, toInput: string): Promise<NoteInfo> {
    const from = visiblePath(fromInput);
    const to = visiblePath(toInput);
    if (from === to) throw new VaultError("source and destination are the same");
    const src = await this.bucket.get(from);
    if (!src) throw new VaultError(`'${from}' not found`);
    if (await this.bucket.head(to)) throw new VaultError(`'${to}' already exists`);
    const body = await src.arrayBuffer();
    const put = await this.bucket.put(to, body, {
      httpMetadata: src.httpMetadata,
      customMetadata: this.meta(src.customMetadata?.ctime),
    });
    await this.backup(src, body, "move");
    await this.bucket.delete(from);
    return info(put!);
  }

  async delete(input: string, version?: string): Promise<void> {
    const path = visiblePath(input);
    const current = await this.bucket.get(path);
    if (!current) throw new VaultError(`'${path}' not found`);
    if (version && version !== current.etag) {
      throw new VaultError(`'${path}' changed since version ${version}. Read it again.`);
    }
    await this.backup(current, await current.arrayBuffer(), "delete");
    await this.bucket.delete(path);
  }

  /** Earlier versions saved before each server-side change, newest first. */
  async versions(input: string): Promise<{ id: string; saved: string; size: number; reason?: string }[]> {
    const path = visiblePath(input);
    const prefix = `${HISTORY_PREFIX}${path}/`;
    const res = await this.bucket.list({ prefix, include: ["customMetadata"], limit: 1000 });
    return res.objects
      .map((o) => ({
        id: o.key.slice(prefix.length),
        saved: o.uploaded.toISOString(),
        size: o.size,
        reason: o.customMetadata?.reason,
      }))
      .sort((a, b) => b.id.localeCompare(a.id));
  }

  async readVersion(input: string, id: string): Promise<string> {
    const path = visiblePath(input);
    if (id.includes("/")) throw new VaultError("invalid version id");
    const o = await this.bucket.get(`${HISTORY_PREFIX}${path}/${id}`);
    if (!o) throw new VaultError(`version '${id}' of '${path}' not found`);
    return o.text();
  }

  /** Restores an earlier version (the current file is backed up first). */
  async restore(input: string, id: string): Promise<NoteInfo> {
    const path = visiblePath(input);
    const old = await this.readVersion(path, id);
    const current = await this.bucket.get(path);
    if (current) await this.backup(current, await current.arrayBuffer(), "restore");
    const put = await this.bucket.put(path, old, {
      httpMetadata: { contentType: contentType(path) },
      customMetadata: this.meta(current?.customMetadata?.ctime),
    });
    return info(put!);
  }

  /**
   * Simple search: file names, then note contents, case-insensitive.
   * Reads at most `maxScan` notes, newest first, to stay inside Workers' limits.
   * (A proper full-text index is plan step 3.)
   */
  async search(query: string, folder?: string, limit = 20, maxScan = 200) {
    const q = query.trim().toLowerCase();
    if (!q) throw new VaultError("query is empty");
    const { files } = await this.list(folder, true);
    const results: { path: string; match: "name" | "content"; snippet?: string }[] = [];
    for (const f of files) {
      if (f.path.toLowerCase().includes(q)) results.push({ path: f.path, match: "name" });
    }
    const notes = files
      .filter((f) => f.path.endsWith(".md"))
      .sort((a, b) => b.modified.localeCompare(a.modified))
      .slice(0, maxScan);
    for (let i = 0; i < notes.length && results.length < limit; i += 25) {
      const batch = await Promise.all(
        notes.slice(i, i + 25).map(async (f) => {
          const o = await this.bucket.get(f.path);
          return { path: f.path, text: o ? await o.text() : "" };
        }),
      );
      for (const { path, text } of batch) {
        const at = text.toLowerCase().indexOf(q);
        if (at < 0 || results.some((r) => r.path === path)) continue;
        const start = Math.max(0, at - 80);
        const snippet = text.slice(start, at + q.length + 80).replace(/\s+/g, " ").trim();
        results.push({ path, match: "content", snippet });
      }
    }
    return {
      results: results.slice(0, limit),
      scanned: notes.length,
      total_notes: files.filter((f) => f.path.endsWith(".md")).length,
    };
  }
}
