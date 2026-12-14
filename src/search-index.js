// Full-text index of the vault in D1 (SQLite FTS5, trigram tokenizer), so
// search covers every note without reading them all from R2 per request.
//
// Kept in step with the bucket two ways:
// - Writes made through this server update the index right after the R2 put.
// - A cron run (`reconcile`) lists the bucket, compares each file's etag with
//   the index and re-reads only what changed, which catches edits that
//   Remotely Save uploads from devices, and deletions.
//
// Tables: `files` (one row per visible vault file) and `files_fts` (path and
// text, rowid = files.id). `meta` holds the last reconcile's numbers.
// A row is only replaced by an equal or newer R2 upload time, so a slow cron
// run never overwrites what a later server write indexed.
import { isHidden } from "./vault.js";

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, etag TEXT NOT NULL, size INTEGER NOT NULL, modified TEXT NOT NULL)",
  "CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(path, content, tokenize = 'trigram')",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
];

const TEXT_EXTENSIONS = /\.(md|txt|canvas)$/i;
export const MAX_INDEXED_CHARS = 300_000; // longer notes are indexed up to here
const MAX_INDEXED_BYTES = 4_000_000; // bigger text files are indexed by name only
const CHUNK = 25; // files read from R2 in parallel, then written in one D1 batch

export const isTextFile = (path) => TEXT_EXTENSIONS.test(path);

/** `file`: { path, etag (or version), size, modified (ISO) }. */
const row = (f) => [f.path, f.etag ?? f.version, f.size, f.modified];

export class SearchIndex {
  constructor(db) {
    this.db = db;
  }

  async ensureSchema() {
    await this.db.batch(SCHEMA.map((sql) => this.db.prepare(sql)));
  }

  upsertStatements(file, text) {
    const [path, etag, size, modified] = row(file);
    const content = isTextFile(path) && typeof text === "string" ? text.slice(0, MAX_INDEXED_CHARS) : "";
    const db = this.db;
    return [
      db.prepare(
        "INSERT INTO files (path, etag, size, modified) VALUES (?1, ?2, ?3, ?4) " +
        "ON CONFLICT (path) DO UPDATE SET etag = excluded.etag, size = excluded.size, modified = excluded.modified " +
        "WHERE excluded.modified >= files.modified",
      ).bind(path, etag, size, modified),
      // The next two only act if the row now holds this etag (the upsert won).
      db.prepare("DELETE FROM files_fts WHERE rowid = (SELECT id FROM files WHERE path = ?1 AND etag = ?2)").bind(path, etag),
      db.prepare("INSERT INTO files_fts (rowid, path, content) SELECT id, path, ?3 FROM files WHERE path = ?1 AND etag = ?2")
        .bind(path, etag, content),
    ];
  }

  removeStatements(path, etag) {
    const db = this.db;
    if (etag === undefined) {
      return [
        db.prepare("DELETE FROM files_fts WHERE rowid = (SELECT id FROM files WHERE path = ?1)").bind(path),
        db.prepare("DELETE FROM files WHERE path = ?1").bind(path),
      ];
    }
    return [
      db.prepare("DELETE FROM files_fts WHERE rowid = (SELECT id FROM files WHERE path = ?1 AND etag = ?2)").bind(path, etag),
      db.prepare("DELETE FROM files WHERE path = ?1 AND etag = ?2").bind(path, etag),
    ];
  }

  /** Index one file after this server wrote it. `text` is its content (string) or null. */
  async upsert(file, text) {
    await this.db.batch(this.upsertStatements(file, text));
  }

  async remove(path) {
    await this.db.batch(this.removeStatements(path));
  }

  /**
   * Brings the index in line with the bucket. Reads at most `maxFiles`
   * changed files from R2 per run (the rest wait for the next run), so a run
   * stays inside the free plan's per-invocation limits.
   */
  async reconcile(bucket, { maxFiles = 200, now = () => new Date() } = {}) {
    await this.ensureSchema();
    // Snapshot the index before listing, so a file written meanwhile is never taken for deleted.
    const { results } = await this.db.prepare("SELECT path, etag FROM files").all();
    const known = new Map(results.map((r) => [r.path, r.etag]));
    const listed = await listVisible(bucket);

    const changed = listed.filter((o) => known.get(o.key) !== o.etag);
    const present = new Set(listed.map((o) => o.key));
    const gone = [...known].filter(([path]) => !present.has(path));

    for (let i = 0; i < gone.length; i += 50) {
      await this.db.batch(gone.slice(i, i + 50).flatMap(([path, etag]) => this.removeStatements(path, etag)));
    }

    const todo = changed.slice(0, maxFiles);
    let indexed = 0;
    for (let i = 0; i < todo.length; i += CHUNK) {
      const batch = await Promise.all(todo.slice(i, i + CHUNK).map((o) => readForIndex(bucket, o)));
      const stmts = batch.filter(Boolean).flatMap(({ file, text }) => this.upsertStatements(file, text));
      if (stmts.length) await this.db.batch(stmts);
      indexed += batch.filter(Boolean).length;
    }

    const pending = changed.length - todo.length;
    const before = await this.status();
    const stats = {
      files: listed.length,
      indexed,
      removed: gone.length,
      pending,
      synced: now().toISOString(),
      // Search switches to the index once one run has covered every file.
      built: before?.built || pending === 0 ? 1 : 0,
    };
    await this.db.batch(
      Object.entries(stats).map(([k, v]) =>
        this.db.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .bind(k, String(v))),
    );
    return stats;
  }

  /** Numbers from the last reconcile, or null if it never ran. `built`: a run has covered every file. */
  async status() {
    let rows;
    try {
      ({ results: rows } = await this.db.prepare("SELECT key, value FROM meta").all());
    } catch (e) {
      if (/no such table/i.test(e?.message ?? "")) return null;
      throw e;
    }
    const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    if (!m.synced) return null;
    return { files: Number(m.files), pending: Number(m.pending), synced: m.synced, built: m.built === "1" };
  }

  /**
   * Every term (whitespace-separated, or a "quoted phrase") must appear in
   * the path or the text, case-insensitively, anywhere (substring match).
   * Terms of 3+ characters use the FTS index and rank by bm25 (a path match
   * weighs more); shorter terms are checked with LIKE.
   */
  async search(query, prefix, limit) {
    const terms = parseQuery(query);
    const long = terms.filter((t) => [...t].length >= 3);
    const short = terms.filter((t) => [...t].length < 3);
    const where = [];
    const args = [];
    if (long.length) {
      where.push("files_fts MATCH ?");
      args.push(long.map((t) => `"${t.replace(/"/g, '""')}"`).join(" AND "));
    }
    for (const t of short) {
      const like = `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push("(files_fts.path LIKE ? ESCAPE '\\' OR files_fts.content LIKE ? ESCAPE '\\')");
      args.push(like, like);
    }
    if (prefix) {
      where.push("substr(f.path, 1, ?) = ?");
      args.push([...prefix].length, prefix);
    }
    const first = terms[0];
    const sql =
      "SELECT f.path, f.size, f.modified, " +
      "substr(files_fts.content, max(1, instr(lower(files_fts.content), lower(?)) - 80), 200) AS snippet, " +
      "instr(lower(files_fts.content), lower(?)) > 0 AS in_text " +
      "FROM files_fts JOIN files f ON f.id = files_fts.rowid " +
      `WHERE ${where.join(" AND ")} ` +
      `ORDER BY ${long.length ? "bm25(files_fts, 5.0, 1.0)" : "f.modified DESC"} LIMIT ?`;
    const { results } = await this.db.prepare(sql).bind(first, first, ...args, limit).all();
    const lowerTerms = terms.map((t) => t.toLowerCase());
    return results.map((r) => {
      const byName = lowerTerms.every((t) => r.path.toLowerCase().includes(t));
      const out = { path: r.path, match: byName ? "name" : "content", modified: r.modified };
      if (r.in_text && r.snippet) out.snippet = r.snippet.replace(/\s+/g, " ").trim();
      return out;
    });
  }
}

export function parseQuery(query) {
  const terms = [];
  for (const m of query.matchAll(/"([^"]*)"|(\S+)/g)) {
    const t = (m[1] ?? m[2]).trim();
    if (t) terms.push(t);
  }
  return terms;
}

/** Every visible file. Skips hidden top-level folders (.history/, .obsidian/) without listing them. */
async function listVisible(bucket) {
  const out = [];
  const walk = async (prefix, delimiter) => {
    let cursor;
    do {
      const res = await bucket.list({ prefix, delimiter, cursor, limit: 1000 });
      for (const o of res.objects) if (!o.key.endsWith("/") && !isHidden(o.key)) out.push(o);
      for (const p of res.delimitedPrefixes ?? []) if (!isHidden(p.slice(0, -1))) await walk(p, undefined);
      cursor = res.truncated ? res.cursor : undefined;
    } while (cursor);
  };
  await walk("", "/");
  return out;
}

async function readForIndex(bucket, listed) {
  const file = { path: listed.key, etag: listed.etag, size: listed.size, modified: listed.uploaded.toISOString() };
  if (!isTextFile(listed.key) || listed.size > MAX_INDEXED_BYTES) return { file, text: null };
  const o = await bucket.get(listed.key);
  if (!o) return null; // deleted since the listing; the next run drops it
  return {
    file: { path: o.key, etag: o.etag, size: o.size, modified: o.uploaded.toISOString() },
    text: await o.text(),
  };
}
