// Companion notes: every vault file that isn't a Markdown note (PDF, image,
// audio, anything) gets a note next to it named after the file's full name
// plus ".md" ("Scans/Report.pdf" -> "Scans/Report.pdf.md"). The note holds the
// file's text or a description of it, so search and agents can use it.
//
// The server only finds the work; an agent (a scheduled Claude task) does it,
// following the rules note in the vault (DEFAULT_RULES_NOTE). A companion is
// marked in its front matter:
//
//   companion: true
//   source: "[[Scans/Report.pdf]]"   the file it describes (full vault path)
//   source_etag: 0123abcd...         that file's etag when the note was written
//   orphan: false                    true once the file is gone (the note stays)
//
// The search index (search-index.js) parses that front matter whenever it
// indexes a note, into the `companions` table. The work list compares a live
// listing of the bucket (the files, with their etags) against that table, so
// no file is read. The table is kept current by writes through the Workers at
// once and by the sync Worker's hourly cron for everything else.

import { isBadPath, safePath } from "./names.js";

export const DEFAULT_RULES_NOTE = "Agents/Companion rules.md";

const isNote = (path) => /\.md$/i.test(path);

/** Top-level `key: value` pairs of a note's YAML front matter, or null. Lists and nesting are skipped. */
export function parseFrontMatter(text) {
  if (typeof text !== "string" || !/^---\r?\n/.test(text)) return null;
  const lines = text.slice(0, 8192).split(/\r?\n/); // front matter is at the top; don't split a long note
  const out = {};
  for (let i = 1; i < lines.length && i < 200; i++) {
    const line = lines[i];
    if (line === "---" || line === "...") return out;
    const m = /^([A-Za-z0-9_-]+):[ \t]*(.*?)[ \t]*$/.exec(line);
    if (!m) continue;
    let v = m[2].replace(/[ \t]+#.*$/, "");
    if (/^"(.*)"$/.test(v)) v = v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    else if (/^'(.*)'$/.test(v)) v = v.slice(1, -1).replace(/''/g, "'");
    out[m[1]] = v;
  }
  return null; // never closed: not front matter
}

const truthy = (v) => typeof v === "string" && /^(true|yes)$/i.test(v.trim());

/** "[[Folder/File.pdf|alias]]", "Folder/File.pdf" -> "Folder/File.pdf". */
export function linkTarget(v) {
  if (typeof v !== "string") return "";
  let t = v.trim();
  const m = /^!?\[\[([^\]]*)\]\]$/.exec(t);
  if (m) t = m[1].split("|")[0].split("#")[0];
  return t.trim().replace(/^\/+/, "");
}

/** The companion fields of a note, or null if it isn't one. */
export function companionInfo(path, text) {
  if (!isNote(path)) return null;
  const fm = parseFrontMatter(text);
  if (!fm || !truthy(fm.companion)) return null;
  return {
    source: linkTarget(fm.source) || path.slice(0, -3),
    source_etag: (fm.source_etag ?? "").trim(),
    orphan: truthy(fm.orphan),
  };
}

export const companionPath = (file) => `${file}.md`;

const ORDER = ["rename_file", "move", "name_taken", "stale", "new", "orphan"];

/**
 * The companion work, from the index tables. `files`: [{ path, etag }] (every
 * visible file); `companions`: [{ path, source, source_etag, orphan }].
 * Item types, in the order an agent should do them:
 * - rename_file: a file or note whose name some devices can't create (":"
 *   from a Mac, for example). Move it to `to` first; its companion, if any,
 *   then shows up as a move on the next call.
 * - move: a companion is at the wrong path (its file was renamed or moved, or
 *   it was named before the "<file>.md" rule). Move the note to `to`.
 * - name_taken: a regular (non-companion) note holds the companion's name.
 * - stale: the file changed since the note was written (or came back after
 *   being marked orphan).
 * - new: a file with no companion.
 * - orphan: a companion whose file is gone and that isn't marked yet.
 */
export function findWork(allFiles, allRows) {
  const items = [];
  const taken = new Set(allFiles.map((f) => f.path));
  const companionNotes = new Set(allRows.map((c) => c.path));
  // A companion with a bad name isn't renamed itself: once its file has a good
  // name, the note shows up as a move to "<good name>.md" like any renamed file.
  const badFile = (path) => isBadPath(path) && !companionNotes.has(path);
  for (const f of allFiles) {
    if (!badFile(f.path)) continue;
    let to = safePath(f.path);
    if (taken.has(to)) {
      const dot = to.lastIndexOf(".");
      const [stem, ext] = dot > to.lastIndexOf("/") + 1 ? [to.slice(0, dot), to.slice(dot)] : [to, ""];
      let n = 2;
      while (taken.has(`${stem} ${n}${ext}`)) n++;
      to = `${stem} ${n}${ext}`;
    }
    taken.add(to);
    items.push({ type: "rename_file", file: f.path, to, etag: f.etag });
  }
  // Files with bad names, and companions of such files, wait until the names are fixed.
  const files = allFiles.filter((f) => !badFile(f.path));
  const badFiles = new Set(items.map((i) => i.file));
  const rows = allRows.filter((c) => {
    const src = c.source || c.path.slice(0, -3);
    const dir = c.path.includes("/") ? c.path.slice(0, c.path.lastIndexOf("/") + 1) : "";
    return !badFiles.has(src) && !badFiles.has(dir + src);
  });
  const etags = new Map(files.map((f) => [f.path, f.etag]));
  // Obsidian writes short links ("[[Scan.pdf]]"): a source that isn't a vault path is looked up next to the note.
  const companions = rows.map((c) => {
    const src = c.source || c.path.slice(0, -3);
    const dir = c.path.includes("/") ? c.path.slice(0, c.path.lastIndexOf("/") + 1) : "";
    const near = dir + src;
    const source = etags.has(src) ? src : etags.has(near) || !src.includes("/") ? near : src;
    return { ...c, source };
  });
  const byPath = new Map(companions.map((c) => [c.path, c]));
  const claimed = new Set(); // files whose companion is being moved into place
  const orphans = [];

  for (const c of companions) {
    if (!etags.has(c.path)) continue; // row outlived its note; the next reconcile drops it
    const src = c.source;
    const want = companionPath(src);
    if (etags.has(src) && !isNote(src)) {
      if (c.path === want) continue; // handled with its file below
      const holder = byPath.get(want);
      if (holder && holder.source === src) continue; // the right note exists too; this one is a duplicate, left alone
      claimed.add(src);
      items.push({ type: "move", note: c.path, to: want, file: src, etag: etags.get(src), stale: c.source_etag !== etags.get(src) });
    } else if (!c.orphan) {
      orphans.push(c);
    }
  }

  const fresh = [];
  for (const [path, etag] of etags) {
    if (isNote(path) || claimed.has(path)) continue;
    const note = companionPath(path);
    const c = byPath.get(note);
    if (c && c.source === path) {
      if (c.orphan) items.push({ type: "stale", file: path, etag, note, reason: "the file is back; clear orphan" });
      else if (c.source_etag !== etag) items.push({ type: "stale", file: path, etag, note, note_etag: c.source_etag || null });
    } else if (c) {
      fresh.push({ type: "new", file: path, etag, note }); // the name holds another file's companion, moved away first
    } else if (etags.has(note)) {
      items.push({ type: "name_taken", file: path, etag, note });
    } else {
      fresh.push({ type: "new", file: path, etag, note });
    }
  }

  // A renamed or moved file shows up as an orphan plus a new file with the same etag.
  for (const c of orphans) {
    const match = c.source_etag ? fresh.filter((n) => n.etag === c.source_etag) : [];
    if (match.length === 1 && !items.some((i) => i.type === "move" && i.file === match[0].file)) {
      const n = match[0];
      fresh.splice(fresh.indexOf(n), 1);
      items.push({ type: "move", note: c.path, to: n.note, file: n.file, etag: n.etag, from_file: c.source, stale: false });
    } else {
      items.push({ type: "orphan", note: c.path, file: c.source });
    }
  }
  items.push(...fresh);

  const rank = (i) => ORDER.indexOf(i.type);
  const key = (i) => i.note ?? i.file;
  return items.sort((a, b) => rank(a) - rank(b) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
