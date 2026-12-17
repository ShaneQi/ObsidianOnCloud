// Change log: one D1 row per create, update, delete or move of a vault file,
// in the `changes` table of the same database as the search index. Reads are
// not logged.
//
// Written in two places:
// - Vault (vault.js), right after every successful R2 put or delete, beside
//   the search index update. Each Worker passes in a ChangeLog labelled with
//   its entry point (`source`): "mcp" (MCP tools), "plugin" (the sync Worker's
//   /sync/*), "web" (the web editor's /api/*), "upload" (one-time upload links)
//   "cron" (the hourly name fix) and "companion" (the companion Worker,
//   companions/). The plugin and the web editor share
//   sync.js but run on different Workers, so each Worker names itself.
// - SearchIndex.reconcile (search-index.js), which compares R2 with the index:
//   whatever changed in R2 without going through a Worker (Remotely Save, an R2
//   upload, a missed index update) is logged with source "external".
//
// Logging never fails or blocks a write: a failed insert is only a warning.
// The hourly cron deletes rows older than RETENTION_DAYS.

import { UserError } from "./errors.js";

export const RETENTION_DAYS = 90;
export const SOURCES = ["mcp", "plugin", "web", "upload", "cron", "external", "companion"];
export const OPS = ["create", "update", "delete", "move"];

const SCHEMA = [
  // at: ISO time. path: the file (for a move, where it was); new_path: where a move put it.
  // old_etag/new_etag: the version before and after (null for a create/delete). size: bytes after
  // the change, or of the deleted file. history: the .history/ id of the copy kept, if any.
  "CREATE TABLE IF NOT EXISTS changes (id INTEGER PRIMARY KEY, at TEXT NOT NULL, source TEXT NOT NULL, op TEXT NOT NULL, " +
    "path TEXT NOT NULL, new_path TEXT, old_etag TEXT, new_etag TEXT, size INTEGER, reason TEXT, history TEXT)",
  "CREATE INDEX IF NOT EXISTS changes_at ON changes (at)",
  "CREATE INDEX IF NOT EXISTS changes_path ON changes (path)",
];

const COLUMNS = ["at", "source", "op", "path", "new_path", "old_etag", "new_etag", "size", "reason", "history"];
const INSERT = `INSERT INTO changes (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map((_, i) => `?${i + 1}`).join(", ")})`;

const missingTable = (e) => /no such table/i.test(e?.message ?? "");

/** The change log for a Worker's env (it lives in the SEARCH D1 database), or null without one. */
export function changeLogFromEnv(env, source) {
  if (!env.SEARCH || typeof env.SEARCH.prepare !== "function") return null;
  return new ChangeLog(env.SEARCH, source);
}

export class ChangeLog {
  constructor(db, source, now = () => new Date()) {
    this.db = db;
    this.source = source;
    this.now = now;
  }

  async ensureSchema() {
    await this.db.batch(SCHEMA.map((sql) => this.db.prepare(sql)));
  }

  /** Runs `fn`; if the table is missing (first use after a deploy), creates it and tries once more. */
  async #withSchema(fn) {
    try {
      return await fn();
    } catch (e) {
      if (!missingTable(e)) throw e;
      await this.ensureSchema();
      return fn();
    }
  }

  #insert(c) {
    const row = { at: this.now().toISOString(), source: this.source, ...c };
    return this.db.prepare(INSERT).bind(...COLUMNS.map((k) => row[k] ?? null));
  }

  /**
   * Logs one change: { op, path, new_path?, old_etag?, new_etag?, size?, reason?, history?, at? }.
   * Never throws, so a D1 problem can't fail the write it describes.
   */
  async record(change) {
    try {
      await this.#withSchema(() => this.#insert(change).run());
    } catch (e) {
      console.warn(`change log: could not log ${change.op} ${change.path}: ${e?.message ?? e}`);
    }
  }

  /**
   * Logs changes found by comparing R2 with the search index, skipping any a
   * Worker already logged (a write whose index update failed, or one that
   * landed while the comparison ran). Never throws. Returns how many were logged.
   */
  async recordExternal(changes) {
    if (!changes.length) return 0;
    try {
      return await this.#withSchema(async () => {
        const fresh = [];
        for (let i = 0; i < changes.length; i += 50) {
          const chunk = changes.slice(i, i + 50);
          const seen = await this.db.batch(chunk.map((c) => this.#knownStatement(c)));
          chunk.forEach((c, j) => {
            if (!seen[j].results.length) fresh.push(c);
          });
        }
        for (let i = 0; i < fresh.length; i += 50) await this.db.batch(fresh.slice(i, i + 50).map((c) => this.#insert(c)));
        return fresh.length;
      });
    } catch (e) {
      console.warn(`change log: could not log ${changes.length} external change(s): ${e?.message ?? e}`);
      return 0;
    }
  }

  /** A query that finds a row already logging change `c`. */
  #knownStatement(c) {
    if (c.op === "delete") {
      return this.db.prepare("SELECT 1 FROM changes WHERE path = ?1 AND old_etag = ?2 AND op IN ('delete', 'move') LIMIT 1")
        .bind(c.path, c.old_etag ?? null);
    }
    return this.db.prepare(
      "SELECT 1 FROM changes WHERE new_etag = ?2 AND ((op = 'move' AND new_path = ?1) OR (op <> 'move' AND path = ?1)) LIMIT 1",
    ).bind(c.path, c.new_etag ?? null);
  }

  /**
   * Logged changes, newest first. Filters: `path` (a file, before or after a
   * move), `folder` (a prefix such as "Projects/"), `source`, `op`, `since`
   * and `until` (ISO times, inclusive), `before` (the `next` of an earlier
   * page), `limit`. When older matching rows were left out, `more` is true
   * and `next` is the `before` that fetches them.
   */
  async list({ path, folder, source, op, since, until, before, limit = 50 } = {}) {
    const where = [];
    const args = [];
    if (path) {
      where.push("(path = ? OR new_path = ?)");
      args.push(path, path);
    }
    if (folder) {
      const n = [...folder].length;
      where.push("(substr(path, 1, ?) = ? OR substr(new_path, 1, ?) = ?)");
      args.push(n, folder, n, folder);
    }
    if (source) {
      where.push("source = ?");
      args.push(source);
    }
    if (op) {
      where.push("op = ?");
      args.push(op);
    }
    if (since) {
      where.push("at >= ?");
      args.push(since);
    }
    if (until) {
      where.push("at <= ?");
      args.push(until);
    }
    if (before) {
      const { at, id } = parseCursor(before);
      where.push("(at < ? OR (at = ? AND id < ?))");
      args.push(at, at, id);
    }
    const sql = `SELECT id, ${COLUMNS.join(", ")} FROM changes${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, id DESC LIMIT ?`;
    let results;
    try {
      ({ results } = await this.db.prepare(sql).bind(...args, limit + 1).all());
    } catch (e) {
      if (!missingTable(e)) throw e;
      results = []; // nothing logged yet
    }
    const changes = results.slice(0, limit).map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)));
    const more = results.length > limit;
    const last = changes.at(-1);
    return more ? { changes, more, next: `${last.at}~${last.id}` } : { changes, more };
  }

  /** Deletes rows older than `days`. Returns how many. */
  async prune(days = RETENTION_DAYS) {
    const cutoff = new Date(this.now().getTime() - days * 86_400_000).toISOString();
    try {
      const r = await this.db.prepare("DELETE FROM changes WHERE at < ?1").bind(cutoff).run();
      return r.meta?.changes ?? 0;
    } catch (e) {
      if (missingTable(e)) return 0;
      throw e;
    }
  }
}

const parseCursor = (cursor) => {
  const i = cursor.lastIndexOf("~");
  return { at: cursor.slice(0, i), id: Number(cursor.slice(i + 1)) };
};

/**
 * Checks the filters for ChangeLog.list that come from a request (the
 * list_changes tool, the web editor's change log page): `source` and `op`
 * from their lists, `since` and `until` as any date or time (made ISO),
 * `before` as a cursor, `limit` 1 to 500 (default 50). Throws UserError.
 * `path` and `folder` pass through: the caller normalizes them.
 */
export function changeFilters({ path, folder, source, op, since, until, before, limit } = {}) {
  const blank = (v) => v === undefined || v === null || v === "";
  const oneOf = (name, value, allowed) => {
    if (blank(value)) return undefined;
    if (!allowed.includes(value)) throw new UserError(`INVALID_ARGUMENTS: ${name} must be one of ${allowed.join(", ")}`);
    return value;
  };
  const time = (name, value) => {
    if (blank(value)) return undefined;
    const t = new Date(value);
    if (Number.isNaN(t.getTime())) throw new UserError(`INVALID_ARGUMENTS: ${name} must be a date or time, e.g. '2026-12-16' or '2026-12-16T08:00:00Z'`);
    return t.toISOString();
  };
  if (!blank(before) && !/^\d{4}-\d\d-\d\dT[\d:.]+Z~\d+$/.test(String(before))) {
    throw new UserError("INVALID_ARGUMENTS: before must be the `next` value of an earlier page");
  }
  const n = blank(limit) ? 50 : Number(limit);
  if (!Number.isInteger(n) || n < 1 || n > 500) throw new UserError("INVALID_ARGUMENTS: limit must be a whole number from 1 to 500");
  return {
    path: blank(path) ? undefined : path,
    folder: blank(folder) ? undefined : folder,
    source: oneOf("source", source, SOURCES),
    op: oneOf("op", op, OPS),
    since: time("since", since),
    until: time("until", until),
    before: blank(before) ? undefined : String(before),
    limit: n,
  };
}
