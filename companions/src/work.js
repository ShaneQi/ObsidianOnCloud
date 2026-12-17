// Companion notes: every vault file whose text the search index doesn't hold
// (PDF, image, audio, anything but .md/.txt/.canvas, see content-types.js
// isTextFile) gets a note next to it named after the file's full name
// plus ".comp.md" ("Scans/Report.pdf" -> "Scans/Report.pdf.comp.md"). The note
// holds the file's text or a description of it, so search and agents can use it.
//
// This file works out what needs doing, from a listing of the vault and the
// front matter of the companion notes. A companion is marked in its front
// matter:
//
//   companion: true
//   source: "[[Scans/Report.pdf]]"   the file it describes (full vault path)
//   source_etag: 0123abcd...         that file's etag when the note was written
//   orphan: false                    true once the file is gone (the note stays)
//   text: extracted                  extracted, described or none
//
// Only this Worker (obsidian-vault-companions) knows about companions; the
// core Workers treat them as ordinary notes.

import { isTextFile } from "../../src/content-types.js";

const isNote = (path) => /\.md$/i.test(path);
/** Whether a file gets a companion note: only files the search index holds by name alone. */
export const needsCompanion = (path) => !isTextFile(path);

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
    source: linkTarget(fm.source) || sourceByName(path),
    source_etag: (fm.source_etag ?? "").trim(),
    orphan: truthy(fm.orphan),
  };
}

export const SUFFIX = ".comp.md";
export const companionPath = (file) => `${file}${SUFFIX}`;

const hasExtension = (path) => /\.[^./]+$/.test(path);

/** "Scan.pdf.comp.md" -> "Scan.pdf"; for an older name, the note's name without ".md". */
const sourceByName = (path) => (path.endsWith(SUFFIX) ? path.slice(0, -SUFFIX.length) : path.slice(0, -3));

/** Whether a path has a companion's name: "<file>.comp.md", where <file> would need a companion. */
export const isCompanionName = (path) => {
  if (!path.endsWith(SUFFIX)) return false;
  const file = path.slice(0, -SUFFIX.length);
  const name = file.slice(file.lastIndexOf("/") + 1);
  return hasExtension(name) && !name.startsWith(".") && needsCompanion(file);
};

/**
 * Notes that might be companions, from a listing of the vault, so only those
 * are ever read. A companion has one name, "<file>.comp.md". A note named any
 * other way is not a companion, even with `companion: true`.
 *
 * Until the old companions are renamed, two older names are read too, only so
 * they can be moved to "<file>.comp.md": "<file>.md" ("Scan.pdf.md") and
 * "Scan.md" next to "Scan.pdf". `legacy: false` leaves them out. Once a run has
 * moved them all, LEGACY_NAMES can be turned off.
 */
export const LEGACY_NAMES = true;

export function candidateNotes(paths, { legacy = LEGACY_NAMES } = {}) {
  const strict = paths.filter(isCompanionName);
  if (!legacy) return strict;
  const stems = new Set();
  for (const p of paths) {
    if (!needsCompanion(p) || !hasExtension(p)) continue;
    const slash = p.lastIndexOf("/");
    const dot = p.lastIndexOf(".");
    if (dot > slash + 1) stems.add(p.slice(0, dot));
  }
  return paths.filter((p) => {
    if (isCompanionName(p)) return true;
    if (!isNote(p) || p.endsWith(SUFFIX)) return false;
    const stem = p.slice(0, -3);
    return (hasExtension(stem) && needsCompanion(stem)) || stems.has(stem);
  });
}

const ORDER = ["move", "name_taken", "stale", "new", "orphan"];

/**
 * The companion work. `files`: [{ path, etag }] (every
 * visible file); `companions`: [{ path, source, source_etag, orphan }].
 * Item types, in the order an agent should do them:
 * - move: a companion is at the wrong path (its file was renamed or moved, or
 *   it has an older name: "<file>.md" or "Scan.md"). Move the note to `to`.
 * - name_taken: a regular (non-companion) note holds the companion's name.
 * - stale: the file changed since the note was written (or came back after
 *   being marked orphan).
 * - new: a file with no companion.
 * - orphan: a companion whose file is gone and that isn't marked yet.
 */
export function findWork(files, rows) {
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
  const items = [];
  const claimed = new Set(); // files whose companion is being moved into place
  const orphans = [];

  for (const c of companions) {
    if (!etags.has(c.path)) continue; // row outlived its note; the next reconcile drops it
    const src = c.source;
    const want = companionPath(src);
    if (etags.has(src) && !needsCompanion(src)) continue; // an older companion of a text file: not wanted, left alone
    if (etags.has(src)) {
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
    if (!needsCompanion(path) || claimed.has(path)) continue;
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
