// A log of every search index event, kept as a vault note so it syncs to every
// device and can be read anywhere: "Agents/Index logs.md" (INDEX_LOG_PATH).
// One line per event, oldest first:
//
//   - 2026-12-16 07:05:12 UTC · sync · indexed Health/Scan.pdf
//   - 2026-12-16 08:00:03 UTC · cron · run: 45 files, 2 indexed, 0 removed, 0 pending (812 ms)
//
// Rules that keep it from causing trouble:
// - It is written straight to R2, not through Vault.write: no .history/ copy
//   and no index update, so writing the log never logs again.
// - The index skips this path everywhere (cron, sync, MCP, web), so a device
//   or an edit can't make it an index event either. search_notes won't find it.
// - Appends are conditional on the etag and retried, so two Workers logging at
//   once both land.
// - Past MAX_CHARS, the oldest lines are dropped (down to TRIM_TO), so the
//   note that every device downloads stays small.
// - Logging never fails or blocks the change it describes: errors are only
//   written to the console.

export const INDEX_LOG_PATH = "Agents/Index logs.md";
const HEADER =
  "# Index logs\n\nEvery search index event, written by the vault Workers (oldest first; old lines are dropped past about 200 KB). " +
  "Don't edit this note: the Workers rewrite it.\n\n";
export const MAX_CHARS = 200_000;
const TRIM_TO = 150_000;
const ATTEMPTS = 6;

const stamp = (d) => `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`;
const oneLine = (s) => String(s).replace(/\s+/g, " ").trim();

/** The note's text with `lines` appended, the oldest lines dropped past the cap. */
export function appendLines(current, lines) {
  let text = current && current.startsWith("# ") ? current : HEADER + (current ?? "");
  if (!text.endsWith("\n")) text += "\n";
  text += lines.map((l) => `${l}\n`).join("");
  if (text.length <= MAX_CHARS) return text;
  const body = text.slice(HEADER.length).split("\n").filter(Boolean);
  let size = HEADER.length;
  let keep = body.length;
  while (keep > 0 && size + body[keep - 1].length + 1 <= TRIM_TO) size += body[--keep].length + 1;
  return HEADER + body.slice(keep).map((l) => `${l}\n`).join("");
}

export class IndexLog {
  /** `source`: who is logging (mcp, sync, web, cron, ...). */
  constructor(bucket, source, { now = () => new Date(), path = INDEX_LOG_PATH, sleep } = {}) {
    this.bucket = bucket;
    this.source = source;
    this.now = now;
    this.path = path;
    this.sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Same log, another source label. */
  as(source) {
    return new IndexLog(this.bucket, source, { now: this.now, path: this.path, sleep: this.sleep });
  }

  /** Appends one line per message. Never throws. */
  async write(...messages) {
    if (!messages.length) return;
    const at = stamp(this.now());
    const lines = messages.map((m) => `- ${at} · ${this.source} · ${oneLine(m)}`);
    try {
      for (let i = 0; i < ATTEMPTS; i++) {
        const cur = await this.bucket.get(this.path);
        const text = appendLines(cur ? await cur.text() : null, lines);
        const secs = String(this.now().getTime() / 1000);
        const put = await this.bucket.put(this.path, text, {
          httpMetadata: { contentType: "text/markdown; charset=utf-8" },
          customMetadata: { mtime: secs, ctime: cur?.customMetadata?.ctime ?? secs },
          onlyIf: cur ? { etagMatches: cur.etag } : new Headers({ "If-None-Match": "*" }),
        });
        if (put) return;
        await this.sleep(20 + Math.random() * 80 * (i + 1)); // someone else appended: read again
      }
      console.warn(`index log: gave up after ${ATTEMPTS} tries (busy)`);
    } catch (e) {
      console.warn(`index log: ${e?.message ?? e}`);
    }
  }
}
