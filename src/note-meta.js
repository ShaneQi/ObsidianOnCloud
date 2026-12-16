// What the web editor's Bases view needs about every note, without the
// browser reading each note: its front matter (raw YAML, parsed in the
// browser), its #tags and the targets of its links. Read from the D1 search
// index in pages, so a view of the whole vault costs a few D1 queries.
//
//   GET /web/notes-meta[?after=ID]  { notes: [{ path, size, modified,
//                                     frontMatter, tags, links, embeds }], next }

const PAGE = 100;

/** The YAML between the leading --- lines, or null. */
const FRONT = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

export function frontMatterText(text) {
  return FRONT.exec(text)?.[1] ?? null;
}

const stripCode = (s) => s.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n {0,3}\1[^\n]*|$)/gm, "").replace(/`[^`\n]*`/g, "");

/** Tags written in the body (front matter tags are read from the YAML in the browser). */
export function bodyTags(body) {
  const out = new Set();
  for (const m of stripCode(body).matchAll(/(?:^|[\s(])#([\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/gu)) out.add(m[1]);
  return [...out];
}

/** Link targets (without #heading or |alias), split into links and embeds. Includes links in front matter. */
export function noteLinks(text) {
  const links = new Set();
  const embeds = new Set();
  const plain = stripCode(text);
  for (const m of plain.matchAll(/(!?)\[\[([^\]\n|#^]*)[^\]\n]*\]\]/g)) {
    const t = m[2].trim();
    if (t) (m[1] ? embeds : links).add(t);
  }
  for (const m of plain.matchAll(/(!?)\[[^\]\n]*\]\((<[^>\n]+>|[^)\s]+)/g)) {
    let t = m[2].replace(/^<|>$/g, "");
    if (/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(t)) continue;
    t = t.split("#")[0];
    try {
      t = decodeURIComponent(t);
    } catch {}
    if (t) (m[1] ? embeds : links).add(t);
  }
  return { links: [...links], embeds: [...embeds] };
}

export function noteMeta(path, text) {
  const fm = frontMatterText(text);
  return { frontMatter: fm, tags: bodyTags(text.replace(FRONT, "")), ...noteLinks(text) };
}

/** One page of note metadata from the index, after row id `after`. */
export async function notesMetaPage(index, after = 0) {
  if (!index) return { error: "The search index isn't set up, so Bases views can't list notes." };
  const status = await index.status();
  if (!status?.built) return { error: "The search index isn't built yet (Rebuild search index in the ⋯ menu)." };
  const { results } = await index.db
    .prepare(
      "SELECT f.id, f.path, f.size, f.modified, files_fts.content AS content FROM files f JOIN files_fts ON files_fts.rowid = f.id " +
        "WHERE f.path LIKE '%.md' AND f.id > ? ORDER BY f.id LIMIT ?",
    )
    .bind(after, PAGE)
    .all();
  const notes = results.map((r) => ({ path: r.path, size: r.size, modified: r.modified, ...noteMeta(r.path, r.content ?? "") }));
  return { notes, next: results.length === PAGE ? results[results.length - 1].id : null };
}
