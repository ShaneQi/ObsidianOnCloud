// The vault: an R2 bucket that the Remotely Save plugin syncs to every device
// as plain files (no encryption). Compatibility rules, from the plugin's
// source (docs/step1-sync-test.md):
// - One object per file; the key is the vault path, no leading slash.
// - Devices see a server edit through LastModified + size, or through the
//   `mtime` custom metadata (seconds, as a string) when "Use Accurate MTime"
//   is on. Every write here sets `mtime` so edits order correctly in both.
// - Paths with a segment starting with "." are never synced. They are hidden
//   here, and `.history/` holds our copies of earlier versions.
// - `_remotely-save-metadata-on-remote.*` belongs to the plugin: hidden.
import { UserError } from "./errors.js";
import { contentType } from "./content-types.js";
import { isTextFile, listVisible } from "./search-index.js";
import { INDEX_LOG_PATH } from "./index-log.js";
import { isBadPath, safePath } from "./names.js";
import { LINKING_FILE, linkTerms, makeResolver, rewriteFile } from "./links.js";

export { contentType };

export const HISTORY_PREFIX = ".history/";
const PLUGIN_FILES = new Set(["_remotely-save-metadata-on-remote.json", "_remotely-save-metadata-on-remote.bin"]);
const MAX_PATH = 512;

export function normalizePath(input) {
  if (typeof input !== "string") throw new UserError("INVALID_ARGUMENTS: path must be a string");
  if (input.length > MAX_PATH) throw new UserError(`INVALID_ARGUMENTS: path is longer than ${MAX_PATH} characters`);
  if (/[\u0000-\u001f]/.test(input)) throw new UserError("INVALID_ARGUMENTS: path must not contain control characters");
  const parts = input.replace(/\\/g, "/").split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length) throw new UserError("INVALID_ARGUMENTS: path is empty");
  if (parts.includes("..")) throw new UserError("INVALID_ARGUMENTS: path must not contain '..'");
  return parts.join("/");
}

export const isHidden = (path) => PLUGIN_FILES.has(path) || path.split("/").some((p) => p.startsWith("."));

function visiblePath(input) {
  const path = normalizePath(input);
  if (isHidden(path)) {
    throw new UserError(`HIDDEN_PATH: '${path}' is not synced to devices (files and folders starting with '.' are skipped by Remotely Save)`);
  }
  return path;
}

/**
 * Where a new file at `path` goes: the path itself, or, if some device could
 * not create that name (":" and the like), the same name with "-" for each bad
 * character. `renamed_from` is set when the name changed.
 */
export function newFilePath(path) {
  return isBadPath(path) ? { path: safePath(path), renamed_from: path } : { path, renamed_from: undefined };
}

export const RENAMED_NOTE = 'Renamed: names must not contain \\ : * ? " < > | or end in a dot or space, because some devices can\'t create them.';

export const folderPrefix = (input) => (input == null || input.trim() === "" || input.trim() === "/" ? "" : `${visiblePath(input)}/`);

const info = (o) => ({ path: o.key, size: o.size, modified: o.uploaded.toISOString(), version: o.etag });

// Link updates after a move: notes rewritten per move at most (the rest are
// reported), and notes read from R2 to look for links when there is no index.
const MAX_LINK_UPDATES = 100; // each is ~6 subrequests (read, backup, write, index, index log); a Worker gets 1,000
const MAX_LINK_SCAN = 300;

const bytes = (s) => (typeof s === "string" ? new TextEncoder().encode(s).length : s.byteLength);

export class Vault {
  /** `index`: an optional SearchIndex, updated after every change made here. */
  constructor(bucket, now = () => new Date(), index = null) {
    this.bucket = bucket;
    this.now = now;
    this.index = index;
  }

  /**
   * Updates the search index after a change. Never fails the change itself:
   * the next cron reconcile fixes a missed update.
   */
  async reindex(fn) {
    if (!this.index) return;
    try {
      await fn(this.index);
    } catch (e) {
      console.warn(`search index update failed (the next reconcile fixes it): ${e?.message ?? e}`);
    }
  }

  meta(ctime) {
    const secs = (this.now().getTime() / 1000).toString();
    return { mtime: secs, ctime: ctime ?? secs };
  }

  /** Files (and immediate subfolders unless recursive) under a folder. */
  async list(folder, recursive = false) {
    const prefix = folderPrefix(folder);
    const files = [];
    const folders = new Set();
    let cursor;
    do {
      const res = await this.bucket.list({ prefix, cursor, delimiter: recursive ? undefined : "/", limit: 1000 });
      for (const o of res.objects) if (!isHidden(o.key) && !o.key.endsWith("/")) files.push(info(o));
      for (const p of res.delimitedPrefixes ?? []) if (!isHidden(p.slice(0, -1))) folders.add(p);
      cursor = res.truncated ? res.cursor : undefined;
    } while (cursor);
    return { files, folders: [...folders].sort() };
  }

  async read(input) {
    const path = visiblePath(input);
    const o = await this.bucket.get(path);
    if (!o) throw new UserError(`NOT_FOUND: '${path}' does not exist`);
    return { ...info(o), content: await o.text() };
  }

  /** Info about a file, or null if there is none. */
  async stat(input) {
    const o = await this.bucket.head(visiblePath(input));
    return o ? info(o) : null;
  }

  /** The raw bytes of any file, with its info and stored content type. */
  async readBytes(input) {
    const path = visiblePath(input);
    const o = await this.bucket.get(path);
    if (!o) throw new UserError(`NOT_FOUND: '${path}' does not exist`);
    return { ...info(o), mimeType: contentType(path), bytes: new Uint8Array(await o.arrayBuffer()) };
  }

  /** Copies the current object to .history/ before it changes. */
  async backup(o, body, reason) {
    const stamp = `${this.now().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 4)}`;
    await this.bucket.put(`${HISTORY_PREFIX}${o.key}/${stamp}`, body, {
      httpMetadata: o.httpMetadata,
      customMetadata: { ...o.customMetadata, reason, version: o.etag },
    });
  }

  /**
   * Creates or replaces a file. Replacing needs the `version` from a read, so
   * a change Claude has not seen is never overwritten. `content` is text or
   * bytes (Uint8Array, for write_file).
   */
  async write(input, content, version, dryRun = false) {
    let path = visiblePath(input);
    let current = await this.bucket.get(path);
    let renamed;
    if (!current && isBadPath(path)) {
      ({ path, renamed_from: renamed } = newFilePath(path));
      current = await this.bucket.get(path);
    }
    const named = renamed ? { renamed_from: renamed, note: RENAMED_NOTE } : {};
    if (current) {
      if (!version) throw new UserError(`EXISTS: '${path}' already exists. Read it first and pass its version to replace it.`);
      if (version !== current.etag) throw new UserError(`CHANGED: '${path}' changed since version ${version}. Read it again.`);
    } else if (version) {
      throw new UserError(`NOT_FOUND: '${path}' no longer exists`);
    }
    if (dryRun) {
      return { dry_run: true, path, action: current ? "replace" : "create", size_before: current?.size ?? null, size_after: bytes(content), ...named };
    }
    if (current) await this.backup(current, await current.arrayBuffer(), "write");
    const put = await this.bucket.put(path, content, {
      httpMetadata: { contentType: contentType(path) },
      customMetadata: this.meta(current?.customMetadata?.ctime),
      onlyIf: current ? { etagMatches: current.etag } : undefined,
    });
    if (!put) throw new UserError(`CHANGED: '${path}' changed while writing. Read it again.`);
    const text = typeof content === "string" ? content : isTextFile(path) ? new TextDecoder().decode(content) : null;
    await this.reindex((ix) => ix.upsert(info(put), text));
    return { ...info(put), action: current ? "replaced" : "created", ...named };
  }

  /** Read-modify-write with a conditional put, retried if the file changes meanwhile. */
  async modify(input, reason, fn, dryRun = false) {
    const path = visiblePath(input);
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.bucket.get(path);
      if (!current) throw new UserError(`NOT_FOUND: '${path}' does not exist`);
      const before = await current.text();
      const { text: after, detail } = fn(before);
      if (dryRun) return { dry_run: true, path, size_before: current.size, size_after: bytes(after), ...detail };
      if (after === before) return { ...info(current), unchanged: true, ...detail };
      await this.backup(current, before, reason);
      const put = await this.bucket.put(path, after, {
        httpMetadata: current.httpMetadata ?? { contentType: contentType(path) },
        customMetadata: this.meta(current.customMetadata?.ctime),
        onlyIf: { etagMatches: current.etag },
      });
      if (put) {
        await this.reindex((ix) => ix.upsert(info(put), after));
        return { ...info(put), ...detail };
      }
    }
    throw new UserError(`CHANGED: '${path}' kept changing while writing; try again`);
  }

  append(input, text) {
    return this.modify(input, "append", (cur) => ({
      text: cur === "" ? text : `${cur}${cur.endsWith("\n") ? "" : "\n"}${text}`,
    }));
  }

  /** Replaces the one occurrence of `find` (or every one, with `all`). */
  replace(input, find, replacement, all = false, dryRun = false) {
    if (find === "") throw new UserError("INVALID_ARGUMENTS: find must not be empty");
    return this.modify(
      input,
      "replace",
      (cur) => {
        const count = cur.split(find).length - 1;
        if (count === 0) throw new UserError("NO_MATCH: the text to replace was not found; read the note again");
        if (count > 1 && !all) {
          throw new UserError(`AMBIGUOUS: the text to replace appears ${count} times; include surrounding text or set all=true`);
        }
        return { text: all ? cur.split(find).join(replacement) : cur.replace(find, () => replacement), detail: { replaced: all ? count : 1 } };
      },
      dryRun,
    );
  }

  /**
   * Moves or renames a file. With `updateLinks` (the default), links to it in
   * other notes and canvases are rewritten to the new path, in the style they
   * were written in, as Obsidian does; and the moved note's own relative
   * Markdown links are re-aimed from its new folder.
   */
  async move(fromInput, toInput, dryRun = false, { updateLinks = true } = {}) {
    const from = visiblePath(fromInput);
    const { path: to, renamed_from: renamed } = newFilePath(visiblePath(toInput));
    const named = renamed ? { renamed_from: renamed, note: RENAMED_NOTE } : {};
    if (from === to) throw new UserError("INVALID_ARGUMENTS: from and to are the same");
    const src = await this.bucket.get(from);
    if (!src) throw new UserError(`NOT_FOUND: '${from}' does not exist`);
    if (await this.bucket.head(to)) throw new UserError(`EXISTS: '${to}' already exists`);
    const plan = updateLinks ? await this.linkPlan(from, to) : null;
    if (dryRun) {
      const out = { dry_run: true, from, to, size: src.size, ...named };
      if (plan) {
        const would = [];
        for (const p of plan.candidates) {
          const o = await this.bucket.get(p);
          const r = o ? rewriteFile(p, await o.text(), plan.opts(p)) : { count: 0 };
          if (r.count) would.push({ path: p, links: r.count });
        }
        out.links_to_update = would;
        Object.assign(out, plan.note);
      }
      return out;
    }
    const body = await src.arrayBuffer();
    const put = await this.bucket.put(to, body, { httpMetadata: src.httpMetadata, customMetadata: this.meta(src.customMetadata?.ctime) });
    await this.backup(src, body, "move");
    await this.bucket.delete(from);
    await this.reindex(async (ix) => {
      await ix.remove(from);
      await ix.upsert(info(put), isTextFile(to) ? new TextDecoder().decode(body) : null);
    });
    let result = { ...info(put), from, ...named };
    if (!plan) return result;

    const updated = [];
    const failed = [];
    const rewriteOne = async (p, opts) => {
      try {
        let links = 0;
        const r = await this.modify(p, "links", (text) => {
          const out = rewriteFile(p, text, opts);
          links = out.count;
          return { text: out.text };
        });
        if (!r.unchanged) {
          updated.push({ path: p, links });
          if (p === to) result = { ...result, size: r.size, modified: r.modified, version: r.version };
        }
      } catch (e) {
        failed.push({ path: p, error: e?.message ?? String(e) });
      }
    };
    if (LINKING_FILE.test(to)) await rewriteOne(to, plan.opts(to, from));
    const todo = plan.candidates.slice(0, MAX_LINK_UPDATES);
    for (let i = 0; i < todo.length; i += 5) await Promise.all(todo.slice(i, i + 5).map((p) => rewriteOne(p, plan.opts(p))));
    result.links_updated = updated;
    if (failed.length) result.links_failed = failed;
    if (plan.candidates.length > todo.length) result.links_not_checked = plan.candidates.slice(todo.length);
    return { ...result, ...plan.note };
  }

  /**
   * What a move needs for link updates: the notes that may link to `from`
   * (from the search index when it covers the vault, else the most recently
   * changed notes) and resolvers over the vault before and after.
   */
  async linkPlan(from, to) {
    const files = (await listVisible(this.bucket)).map(info);
    const paths = files.map((f) => f.path);
    const before = makeResolver(paths);
    const after = makeResolver([...paths.filter((p) => p !== from), to]);
    const opts = (notePath, oldPath = notePath) => ({ notePath, oldPath, from, to, before, after });
    let candidates;
    const note = {};
    const status = this.index ? await this.index.status().catch(() => null) : null;
    if (status?.built) {
      const known = new Set(paths);
      candidates = (await this.index.pathsMentioning(linkTerms(from))).filter((p) => p !== from && p !== INDEX_LOG_PATH && known.has(p));
    } else {
      const linking = files.filter((f) => LINKING_FILE.test(f.path) && f.path !== from && f.path !== INDEX_LOG_PATH);
      candidates = linking
        .sort((a, b) => b.modified.localeCompare(a.modified))
        .slice(0, MAX_LINK_SCAN)
        .map((f) => f.path);
      if (linking.length > MAX_LINK_SCAN) {
        note.links_note = `No search index yet: only the ${MAX_LINK_SCAN} most recently changed of ${linking.length} notes were checked for links`;
      }
    }
    return { candidates: candidates.sort(), opts, note };
  }

  async delete(input, version, dryRun = false) {
    const path = visiblePath(input);
    const current = await this.bucket.get(path);
    if (!current) throw new UserError(`NOT_FOUND: '${path}' does not exist`);
    if (version && version !== current.etag) throw new UserError(`CHANGED: '${path}' changed since version ${version}. Read it again.`);
    if (dryRun) return { dry_run: true, path, size: current.size };
    await this.backup(current, await current.arrayBuffer(), "delete");
    await this.bucket.delete(path);
    await this.reindex((ix) => ix.remove(path));
    return { path, deleted: true };
  }

  /** Earlier versions saved before each change made here, newest first. */
  async versions(input) {
    const path = visiblePath(input);
    const prefix = `${HISTORY_PREFIX}${path}/`;
    const out = [];
    let cursor;
    do {
      const res = await this.bucket.list({ prefix, cursor, include: ["customMetadata"], limit: 1000 });
      for (const o of res.objects) {
        out.push({ id: o.key.slice(prefix.length), saved: o.uploaded.toISOString(), size: o.size, reason: o.customMetadata?.reason ?? null });
      }
      cursor = res.truncated ? res.cursor : undefined;
    } while (cursor);
    // Ids made in the same millisecond tie on time; the upload time breaks the tie.
    return out.sort((a, b) => b.saved.localeCompare(a.saved) || b.id.localeCompare(a.id));
  }

  async versionObject(input, id) {
    const path = visiblePath(input);
    if (typeof id !== "string" || !/^[0-9TZ-]+-[0-9a-f]{4}$/.test(id)) throw new UserError("INVALID_ARGUMENTS: id must come from list_note_versions");
    const o = await this.bucket.get(`${HISTORY_PREFIX}${path}/${id}`);
    if (!o) throw new UserError(`NOT_FOUND: version '${id}' of '${path}' does not exist`);
    return { path, o };
  }

  async readVersion(input, id) {
    const { path, o } = await this.versionObject(input, id);
    return { path, id, content: await o.text() };
  }

  /**
   * Puts an earlier version back (the current file is saved first). Copies the
   * saved bytes unchanged, so images, PDFs and other binary files survive.
   */
  async restore(input, id, dryRun = false) {
    const { path, o } = await this.versionObject(input, id);
    const current = await this.bucket.get(path);
    if (dryRun) return { dry_run: true, path, id, size_before: current?.size ?? null, size_after: o.size };
    const body = await o.arrayBuffer();
    if (current) await this.backup(current, await current.arrayBuffer(), "restore");
    const put = await this.bucket.put(path, body, {
      httpMetadata: o.httpMetadata?.contentType ? o.httpMetadata : { contentType: contentType(path) },
      customMetadata: this.meta(current?.customMetadata?.ctime),
    });
    await this.reindex((ix) => ix.upsert(info(put), isTextFile(path) ? new TextDecoder().decode(body) : null));
    return { ...info(put), restored: id };
  }

  /**
   * Search, case-insensitive substring match on names and text. Uses the D1
   * index once it has covered the whole vault; until then (or without the
   * binding) scans the `maxScan` most recently changed notes in R2.
   */
  async search(query, folder, limit = 20, maxScan = 200) {
    if (!query.trim()) throw new UserError("INVALID_ARGUMENTS: query must not be empty");
    const prefix = folderPrefix(folder);
    const status = this.index ? await this.index.status() : null;
    if (status?.built) {
      const results = await this.index.search(query, prefix, limit);
      return {
        results,
        source: "index",
        index: { files: status.files, synced: status.synced, pending: status.pending },
      };
    }
    return this.scan(query, folder, limit, maxScan);
  }

  /** Search without the index: reads at most `maxScan` notes, newest first. */
  async scan(query, folder, limit = 20, maxScan = 200) {
    const q = query.trim().toLowerCase();
    const files = (await this.list(folder, true)).files.filter((f) => f.path !== INDEX_LOG_PATH); // the index log isn't searched
    const results = [];
    for (const f of files) if (f.path.toLowerCase().includes(q)) results.push({ path: f.path, match: "name" });
    const notes = files
      .filter((f) => f.path.endsWith(".md"))
      .sort((a, b) => b.modified.localeCompare(a.modified))
      .slice(0, maxScan);
    for (let i = 0; i < notes.length && results.length < limit; i += 25) {
      const batch = await Promise.all(
        notes.slice(i, i + 25).map(async (f) => ({ path: f.path, text: (await (await this.bucket.get(f.path))?.text()) ?? "" })),
      );
      for (const { path, text } of batch) {
        const at = text.toLowerCase().indexOf(q);
        if (at < 0 || results.some((r) => r.path === path)) continue;
        const snippet = text.slice(Math.max(0, at - 80), at + q.length + 80).replace(/\s+/g, " ").trim();
        results.push({ path, match: "content", snippet });
      }
    }
    const total = files.filter((f) => f.path.endsWith(".md")).length;
    return { results: results.slice(0, limit), source: "scan", notes_searched: notes.length, notes_total: total };
  }
}
