// What this Worker remembers between calls, in its own D1 database
// (COMPANIONS binding, "obsidian-vault-companions"): the companion front
// matter of every candidate note (work.js candidateNotes), keyed by the
// note's etag, so a call only reads notes that changed since the last one.
// It is a cache: deleting the database only costs one slower call.
//
// The table creates itself on first use.

const SCHEMA = [
  // path: the note. etag: the version read. companion: 1 if its front matter says `companion: true`.
  // source, source_etag, orphan: its companion fields (companion rows only).
  "CREATE TABLE IF NOT EXISTS notes (path TEXT PRIMARY KEY, etag TEXT NOT NULL, companion INTEGER NOT NULL, " +
    "source TEXT, source_etag TEXT, orphan INTEGER)",
];

const missingTable = (e) => /no such table/i.test(e?.message ?? "");

export class NoteCache {
  constructor(db) {
    this.db = db;
  }

  async ensureSchema() {
    await this.db.batch(SCHEMA.map((sql) => this.db.prepare(sql)));
  }

  async #withSchema(fn) {
    try {
      return await fn();
    } catch (e) {
      if (!missingTable(e)) throw e;
      await this.ensureSchema();
      return fn();
    }
  }

  /** Every cached note: [{ path, etag, companion, source, source_etag, orphan }]. */
  async all() {
    return this.#withSchema(async () => {
      const { results } = await this.db.prepare("SELECT path, etag, companion, source, source_etag, orphan FROM notes").all();
      return results.map((r) => ({ ...r, companion: r.companion === 1, orphan: r.orphan === 1 }));
    });
  }

  /** Replaces the rows of `rows` ({ path, etag, info }: info is companionInfo or null) and drops `gone` paths. */
  async update(rows, gone = []) {
    const stmts = [
      ...rows.map(({ path, etag, info }) => this.db.prepare(
        "INSERT INTO notes (path, etag, companion, source, source_etag, orphan) VALUES (?1, ?2, ?3, ?4, ?5, ?6) " +
        "ON CONFLICT (path) DO UPDATE SET etag = excluded.etag, companion = excluded.companion, source = excluded.source, " +
        "source_etag = excluded.source_etag, orphan = excluded.orphan",
      ).bind(path, etag, info ? 1 : 0, info?.source ?? null, info?.source_etag ?? null, info ? (info.orphan ? 1 : 0) : null)),
      ...gone.map((path) => this.db.prepare("DELETE FROM notes WHERE path = ?1").bind(path)),
    ];
    if (!stmts.length) return;
    await this.#withSchema(async () => {
      for (let i = 0; i < stmts.length; i += 100) await this.db.batch(stmts.slice(i, i + 100));
    });
  }
}
