// Links between vault files, as Obsidian writes them, and rewriting them
// when a file is renamed or moved (move_note, the web editor's Rename).
//
// Link forms handled, anywhere in a note (front matter included) except in
// code blocks and `inline code`:
//   [[Name]]  [[Folder/Name]]  [[Name#Heading|alias]]  ![[image.png|300]]
//   [text](Folder/Name.md)  [text](../Name.md#heading)  [text](<Name with spaces.md>)
// and, in .canvas files, file cards ({"type": "file", "file": path}) plus the
// Markdown of text cards.
//
// The resolver is shared with the web editor's preview (web/src/client/markdown.js),
// so a link is updated exactly when the editor shows it pointing at the moved file.

/** Resolves a relative link ("../x.md", "./x") against the current note's folder; others unchanged. */
export function relative(currentPath, target) {
  if (!target || !/^\.\.?\//.test(target) || !currentPath) return target;
  const parts = currentPath.split("/").slice(0, -1);
  for (const p of target.split("/")) {
    if (p === "..") parts.pop();
    else if (p !== ".") parts.push(p);
  }
  return parts.join("/");
}

/**
 * Obsidian-style link resolution over the vault's file list: an exact path
 * (with or without .md) wins, else the shortest path whose name matches.
 */
export function makeResolver(paths) {
  const exact = new Map();
  const byName = new Map();
  for (const p of paths) {
    const lower = p.toLowerCase();
    exact.set(lower, p);
    if (lower.endsWith(".md")) exact.set(lower.slice(0, -3), exact.get(lower.slice(0, -3)) ?? p);
    const name = lower.split("/").pop();
    for (const key of name.endsWith(".md") ? [name, name.slice(0, -3)] : [name]) {
      const list = byName.get(key) ?? [];
      list.push(p);
      byName.set(key, list);
    }
  }
  for (const list of byName.values()) list.sort((a, b) => a.split("/").length - b.split("/").length || a.length - b.length);
  const resolve = (target) => {
    const t = target.trim().replace(/^\/+/, "").toLowerCase();
    if (!t) return null;
    if (exact.has(t)) return exact.get(t);
    if (t.includes("/")) {
      // A partial path: match the end of a full path.
      const hit = [...exact.keys()].find((k) => k.endsWith(`/${t}`) || k.endsWith(`/${t}.md`));
      return hit ? exact.get(hit) : null;
    }
    return byName.get(t)?.[0] ?? null;
  };
  /** How many files have this name (a link by name alone is clear only when it is 1). */
  resolve.named = (name) => byName.get(name.trim().toLowerCase())?.length ?? 0;
  return resolve;
}

function decodeSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const EXTERNAL = /^([a-z][a-z0-9+.-]*:|#|\/\/)/i;
const basename = (p) => p.split("/").pop();
const dropMd = (p) => p.replace(/\.md$/i, "");

/** A path from the folder of `fromFile` to `to`: "x.md", "../a/x.md". */
function relativePath(fromFile, to) {
  const from = fromFile.split("/").slice(0, -1);
  const target = to.split("/");
  let i = 0;
  while (i < from.length && i < target.length - 1 && from[i] === target[i]) i++;
  return [...from.slice(i).map(() => ".."), ...target.slice(i)].join("/");
}

/** Markdown link destinations: spaces and brackets percent-encoded, as Obsidian writes them. */
const encodeHref = (p) => encodeURI(p).replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29")).replace(/%25([0-9A-F]{2})/gi, "%$1");

/**
 * Applies `fn` to the parts of Markdown that can hold links: everything but
 * fenced code blocks and `inline code`.
 */
function outsideCode(text, fn) {
  const out = [];
  let fence = null;
  let buf = [];
  const flush = () => {
    if (!buf.length) return;
    const chunk = buf.join("");
    // Split out inline code spans (`x` or ``x``) and leave them alone.
    out.push(chunk.split(/(`+[^`\n]*?`+)/).map((part, i) => (i % 2 ? part : fn(part))).join(""));
    buf = [];
  };
  for (const line of text.split(/(?<=\n)/)) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      out.push(line);
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !line.slice(m[0].length).trim()) fence = null;
    } else if (m) {
      flush();
      fence = m[1];
      out.push(line);
    } else buf.push(line);
  }
  flush();
  return out.join("");
}

/**
 * Rewrites the links in one note's text after `from` moved to `to`.
 *   notePath   where the note is now (for relative links)
 *   oldPath    where the note was when its relative links were written (the
 *              moved note itself: `from`; any other note: its own path)
 *   before     resolver over the vault before the move
 *   after      resolver over the vault after the move
 * Returns { text, count }.
 */
export function rewriteLinks(text, { notePath, oldPath = notePath, from, to, before, after }) {
  let count = 0;
  const isSelf = oldPath !== notePath;
  const toStem = /\.md$/i.test(to) ? dropMd(to) : to;

  // The link text for `to`, in the same style as the old link.
  const wikiTarget = (old) => {
    const withExt = !/\.md$/i.test(to) || /\.md$/i.test(old);
    const full = withExt ? to : toStem;
    if (!old.includes("/")) {
      const short = withExt ? basename(to) : basename(toStem);
      if (after(short) === to && after.named(short) === 1) return short;
    }
    return full;
  };

  const rewrite = (chunk) =>
    chunk
      .replace(/(!?)\[\[([^\]\n|#^]*)([#^][^\]\n|]*)?(\|[^\]\n]*)?\]\]/g, (all, bang, name, sub = "", alias = "") => {
        if (!name.trim() || isSelf) return all;
        if (before(relative(oldPath, name.trim())) !== from) return all;
        count++;
        return `${bang}[[${wikiTarget(name.trim())}${sub}${alias}]]`;
      })
      .replace(/(!?\[[^\]\n]*\]\()(<[^>\n]+>|[^)\s]+)((?:\s+"[^"\n]*")?\))/g, (all, head, dest, tail) => {
        const angled = dest.startsWith("<");
        const raw = angled ? dest.slice(1, -1) : dest;
        if (EXTERNAL.test(raw)) return all;
        const hash = raw.indexOf("#");
        const target = decodeSafe(hash < 0 ? raw : raw.slice(0, hash));
        const sub = hash < 0 ? "" : raw.slice(hash);
        if (!target) return all;
        const isRelative = /^\.\.?\//.test(target);
        const resolved = before(relative(oldPath, target));
        let next;
        if (resolved === from) {
          const withExt = !/\.md$/i.test(to) || /\.md$/i.test(target);
          const dest2 = withExt ? to : toStem;
          if (isRelative) {
            const rel = relativePath(notePath, dest2);
            next = target.startsWith("./") && !rel.startsWith("../") ? `./${rel}` : rel;
          } else if (!target.includes("/") && after(basename(dest2)) === to && after.named(basename(dest2)) === 1) next = basename(dest2);
          else next = dest2;
        } else if (isSelf && isRelative && resolved) {
          // The moved note's own relative link to another file: re-aim it from the new folder.
          const rel = relativePath(notePath, /\.md$/i.test(target) ? resolved : dropMd(resolved));
          next = target.startsWith("./") && !rel.startsWith("../") ? `./${rel}` : rel;
          if (next === target) return all;
        } else return all;
        count++;
        return `${head}${angled ? `<${next}${sub}>` : `${encodeHref(next)}${sub}`}${tail}`;
      });

  const out = outsideCode(text, rewrite);
  return { text: out, count };
}

/**
 * Rewrites a .canvas file (JSON): file cards that point at `from`, and links
 * in the Markdown of text cards. Text that isn't valid JSON is left alone.
 */
export function rewriteCanvas(text, opts) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { text, count: 0 };
  }
  let count = 0;
  for (const node of Array.isArray(data?.nodes) ? data.nodes : []) {
    if (node?.type === "file" && typeof node.file === "string" && node.file === opts.from) {
      node.file = opts.to;
      count++;
    } else if (node?.type === "text" && typeof node.text === "string") {
      const r = rewriteLinks(node.text, opts);
      if (r.count) {
        node.text = r.text;
        count += r.count;
      }
    }
  }
  if (!count) return { text, count: 0 };
  // Obsidian writes canvas files with tabs.
  return { text: JSON.stringify(data, null, "\t"), count };
}

/** Rewrites links in any linkable file by its type; others come back unchanged. */
export function rewriteFile(path, text, opts) {
  if (/\.md$/i.test(path)) return rewriteLinks(text, opts);
  if (/\.canvas$/i.test(path)) return rewriteCanvas(text, opts);
  return { text, count: 0 };
}

export const LINKING_FILE = /\.(md|canvas)$/i;

/**
 * Words that any link to `path` must contain, for finding candidate notes in
 * the search index: the file name without .md, as typed and as URL-encoded.
 */
export function linkTerms(path) {
  const name = basename(path);
  const stem = /\.md$/i.test(name) ? dropMd(name) : name;
  return [...new Set([stem, encodeHref(stem)])];
}
