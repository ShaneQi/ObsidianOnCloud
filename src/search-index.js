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
//
// The index is also what the change log (change-log.js) compares R2 with: a
// file that changed or went away in R2 without the index hearing of it was
// changed outside the Workers, and a reconcile logs it as source "external".
import { Vault, isBucket } from "./vault.js";
import { ChangeLog } from "./change-log.js";
import { isTextFile } from "./content-types.js";
import { companionInfo, findWork } from "./companions.js";
import { INDEX_LOG_PATH, IndexLog } from "./index-log.js";

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, etag TEXT NOT NULL, size INTEGER NOT NULL, modified TEXT NOT NULL)",
  "CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(path, content, tokenize = 'trigram')",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  // Companion notes (companions.js): the front matter of every note marked `companion: true`.
  "CREATE TABLE IF NOT EXISTS companions (path TEXT PRIMARY KEY, source TEXT NOT NULL, source_etag TEXT NOT NULL, orphan INTEGER NOT NULL)",
];
const COMPANIONS_VERSION = "1"; // meta key companions_version: the table was filled from notes indexed before it existed

export const MAX_INDEXED_CHARS = 300_000; // longer notes are indexed up to here
const MAX_INDEXED_BYTES = 4_000_000; // bigger text files are indexed by name only
const CHUNK = 25; // files read from R2 in parallel, then written in one D1 batch

export { isTextFile };

/** `file`: { path, etag (or version), size, modified (ISO) }. */
const row = (f) => [f.path, f.etag ?? f.version, f.size, f.modified];

/**
 * The index for a Worker's env, or null without a SEARCH binding. Events are
 * logged to the vault note INDEX_LOG_PATH (index-log.js), labelled `source`,
 * unless the variable INDEX_LOG is "false" (unset or anything else: on).
 * Reconciles log external changes to the change log in the same database.
 */
export const indexLogOn = (env) => !/^(false|off|no|0)$/i.test(String(env.INDEX_LOG ?? "").trim());

export function searchIndexFromEnv(env, source) {
  if (!env.SEARCH || typeof env.SEARCH.prepare !== "function") return null;
  const log = indexLogOn(env) && isBucket(env.VAULT) ? new IndexLog(new Vault(env.VAULT), source) : null;
  return new SearchIndex(env.SEARCH, log, new ChangeLog(env.SEARCH, "external"));
}

const isLogNote = (path) => path === INDEX_LOG_PATH;

export class SearchIndex {
  /**
   * `log`: an optional IndexLog that gets one line per index event.
   * `changes`: an optional ChangeLog that reconciles log external changes to.
   */
  constructor(db, log = null, changes = null) {
    this.db = db;
    this.log = log;
    this.changes = changes;
  }

  async note(...messages) {
    if (this.log) await this.log.write(...messages);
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
      ...this.companionStatements(path, etag, isTextFile(path) && typeof text === "string" ? companionInfo(path, text) : null),
    ];
  }

  /** Replaces the note's companions row (or drops it), only if the files row holds this etag. */
  companionStatements(path, etag, c) {
    const db = this.db;
    const holds = "EXISTS (SELECT 1 FROM files WHERE path = ?1 AND etag = ?2)";
    const out = [db.prepare(`DELETE FROM companions WHERE path = ?1 AND ${holds}`).bind(path, etag)];
    if (c) {
      out.push(db.prepare(`INSERT INTO companions (path, source, source_etag, orphan) SELECT ?1, ?3, ?4, ?5 WHERE ${holds}`)
        .bind(path, etag, c.source, c.source_etag, c.orphan ? 1 : 0));
    }
    return out;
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
      db.prepare("DELETE FROM companions WHERE path = ?1 AND NOT EXISTS (SELECT 1 FROM files WHERE path = ?1)").bind(path),
    ];
  }

  /**
   * Once: fills `companions` from notes indexed before the table existed
   * (their etags haven't changed, so a reconcile would never re-read them).
   */
  async backfillCompanions() {
    const done = await this.db.prepare("SELECT value FROM meta WHERE key = 'companions_version'").first("value");
    if (done === COMPANIONS_VERSION) return;
    const { results } = await this.db.prepare(
      "SELECT f.path, f.etag, substr(t.content, 1, 4000) AS head FROM files f JOIN files_fts t ON t.rowid = f.id " +
      "WHERE f.path LIKE '%.md' AND substr(t.content, 1, 3) = '---' AND instr(substr(t.content, 1, 4000), 'companion:') > 0",
    ).all();
    const stmts = results.flatMap((r) => this.companionStatements(r.path, r.etag, companionInfo(r.path, r.head)));
    for (let i = 0; i < stmts.length; i += 100) await this.db.batch(stmts.slice(i, i + 100));
    await this.db.prepare("INSERT INTO meta (key, value) VALUES ('companions_version', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .bind(COMPANIONS_VERSION).run();
  }

  /**
   * The companion work list (companions.js findWork). The file side is a live
   * listing of `vault` (a Vault), so a file uploaded a second ago is in it
   * whether or not the index caught it; the note side is the `companions`
   * table (front matter only lives in the index). Without a vault, the
   * index's `files` table stands in for the listing.
   */
  async companionWork(vault) {
    await this.ensureSchema();
    await this.backfillCompanions();
    const [files, { results: companions }] = await Promise.all([
      vault
        ? vault.listAll().then((files) => files.map((f) => ({ path: f.path, etag: f.version })))
        : this.db.prepare("SELECT path, etag FROM files").all().then((r) => r.results),
      this.db.prepare("SELECT path, source, source_etag, orphan FROM companions").all(),
    ]);
    return findWork(files, companions.map((c) => ({ ...c, orphan: c.orphan === 1 })));
  }

  /**
   * Runs a write batch; if a table is missing (a Worker deployed with a new
   * table, before any cron run or tool call created it), creates the schema
   * and tries once more. Without this the whole batch rolls back silently.
   */
  async writeBatch(stmts) {
    try {
      await this.db.batch(stmts());
      return "";
    } catch (e) {
      if (!/no such table/i.test(e?.message ?? "")) throw e;
      await this.ensureSchema();
      await this.db.batch(stmts());
      return " (tables were missing: created them and retried)";
    }
  }

  /** Index one file after this server wrote it. `text` is its content (string) or null. */
  async upsert(file, text) {
    if (isLogNote(file.path)) return; // the log is never indexed, so writing it never logs
    await this.logged(`index ${file.path}`, `indexed ${file.path}`, () => this.writeBatch(() => this.upsertStatements(file, text)));
  }

  async remove(path) {
    if (isLogNote(path)) return;
    await this.logged(`remove ${path} from the index`, `removed ${path}`, () => this.writeBatch(() => this.removeStatements(path)));
  }

  async logged(what, done, fn) {
    let extra;
    try {
      extra = await fn();
    } catch (e) {
      await this.note(`FAILED to ${what}: ${e?.message ?? e}`);
      throw e;
    }
    await this.note(done + extra);
  }

  /**
   * Brings the index in line with the vault (a Vault). Reads at most `maxFiles`
   * changed files from R2 per run (the rest wait for the next run), so a run
   * stays inside the free plan's per-invocation limits.
   */
  async reconcile(vault, { maxFiles = 200, now = () => new Date(), label = "run" } = {}) {
    const started = Date.now();
    try {
      const { stats, lines } = await this.reconcileRun(vault, maxFiles, now);
      await this.note(...lines,
        `${label}: ${stats.files} files, ${stats.indexed} indexed, ${stats.removed} removed, ${stats.pending} pending (${Date.now() - started} ms)`);
      return stats;
    } catch (e) {
      await this.note(`${label} FAILED: ${e?.message ?? e}`);
      throw e;
    }
  }

  async reconcileRun(vault, maxFiles, now) {
    await this.ensureSchema();
    await this.backfillCompanions();
    // Until one run has covered the vault, every file looks new: log external changes only after that.
    const logExternal = Boolean(this.changes && (await this.status())?.built);
    // Snapshot the index before listing, so a file written meanwhile is never taken for deleted.
    const { results } = await this.db.prepare("SELECT path, etag, size FROM files").all();
    const known = new Map(results.map((r) => [r.path, r.etag]));
    const knownSize = new Map(results.map((r) => [r.path, r.size]));
    const listed = (await vault.listAll()).filter((f) => !isLogNote(f.path));

    const changed = listed.filter((f) => known.get(f.path) !== f.version);
    const present = new Set(listed.map((f) => f.path));
    const gone = [...known].filter(([path]) => !present.has(path));

    for (let i = 0; i < gone.length; i += 50) {
      await this.db.batch(gone.slice(i, i + 50).flatMap(([path, etag]) => this.removeStatements(path, etag)));
    }

    const lines = gone.map(([path]) => `removed ${path}`);
    const external = gone.map(([path, etag]) => ({ op: "delete", path, old_etag: etag, size: knownSize.get(path) }));
    const todo = changed.slice(0, maxFiles);
    let indexed = 0;
    for (let i = 0; i < todo.length; i += CHUNK) {
      const batch = (await Promise.all(todo.slice(i, i + CHUNK).map((f) => readForIndex(vault, f)))).filter(Boolean);
      const stmts = batch.flatMap(({ file, text }) => this.upsertStatements(file, text));
      if (stmts.length) await this.db.batch(stmts);
      indexed += batch.length;
      lines.push(...batch.map(({ file }) => `indexed ${file.path}`));
      for (const { file } of batch) {
        const old = known.get(file.path);
        external.push({ op: old === undefined ? "create" : "update", path: file.path, old_etag: old, new_etag: file.etag, size: file.size });
      }
    }
    if (logExternal) {
      const logged = await this.changes.recordExternal(external);
      if (logged) lines.push(`change log: ${logged} change(s) made outside the Workers`);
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
    return { stats, lines };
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

  /**
   * Paths of indexed .md and .canvas files whose text contains any of `terms`
   * (case-insensitive), for finding the notes that may link to a renamed file.
   */
  async pathsMentioning(terms) {
    const out = new Set();
    const kinds = "(f.path LIKE '%.md' OR f.path LIKE '%.canvas')";
    const long = terms.filter((t) => [...t].length >= 3);
    const short = terms.filter((t) => t && [...t].length < 3);
    if (long.length) {
      const match = `content : (${long.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ")})`;
      const { results } = await this.db
        .prepare(`SELECT f.path FROM files_fts JOIN files f ON f.id = files_fts.rowid WHERE files_fts MATCH ? AND ${kinds}`)
        .bind(match)
        .all();
      for (const r of results) out.add(r.path);
    }
    for (const t of short) {
      const like = `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const { results } = await this.db
        .prepare(`SELECT f.path FROM files_fts JOIN files f ON f.id = files_fts.rowid WHERE files_fts.content LIKE ? ESCAPE '\\' AND ${kinds}`)
        .bind(like)
        .all();
      for (const r of results) out.add(r.path);
    }
    return [...out];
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

/** A listed file (Vault.listAll) with its text when the index holds text for it. */
async function readForIndex(vault, listed) {
  const file = { path: listed.path, etag: listed.version, size: listed.size, modified: listed.modified };
  if (!isTextFile(listed.path) || listed.size > MAX_INDEXED_BYTES) return { file, text: null };
  const f = await vault.readKey(listed.path);
  if (!f) return null; // deleted since the listing; the next run drops it
  return { file: { path: f.path, etag: f.version, size: f.size, modified: f.modified }, text: f.content };
}
