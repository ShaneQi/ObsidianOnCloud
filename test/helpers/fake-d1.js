// A D1Database stand-in backed by Node's built-in SQLite (node:sqlite, which
// includes FTS5): prepare().bind().all()/first()/run(), batch() as one
// transaction, exec(). Enough for src/search-index.js.
import { DatabaseSync } from "node:sqlite";

class Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    return new Statement(this.db, this.sql, params.map((p) => (p === undefined ? null : p)));
  }
  run_() {
    this.db.queries++;
    const st = this.db.sqlite.prepare(this.sql);
    // Plain ?, and ?N, both take positional arguments here.
    return st.columns().length ? { results: st.all(...this.params).map((r) => ({ ...r })) } : (st.run(...this.params), { results: [] });
  }
  async all() {
    return { success: true, meta: {}, ...this.run_() };
  }
  async first(col) {
    const r = this.run_().results[0] ?? null;
    return col && r ? r[col] : r;
  }
  async run() {
    return { success: true, meta: {}, ...this.run_() };
  }
}

export class FakeD1 {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
    this.queries = 0;
    this.fail = false; // set true to make every call throw
  }
  prepare(sql) {
    if (this.fail) throw new Error("D1 unavailable");
    return new Statement(this, sql);
  }
  async batch(statements) {
    if (this.fail) throw new Error("D1 unavailable");
    this.sqlite.exec("BEGIN");
    try {
      const out = statements.map((s) => ({ success: true, meta: {}, ...s.run_() }));
      this.sqlite.exec("COMMIT");
      return out;
    } catch (e) {
      this.sqlite.exec("ROLLBACK");
      throw e;
    }
  }
  async exec(sql) {
    this.sqlite.exec(sql);
  }
}
