// Obsidian-flavoured Markdown to HTML for the preview. The output is NOT
// sanitized here: app.js runs it through DOMPurify before showing it.
//
// On top of marked's GFM: [[wikilinks]] (with #heading and |alias),
// ![[embeds]] (images, audio, video, PDF; notes become a link), #tags,
// ==highlights==, %%comments%%, > [!callouts], heading ids, clickable task
// checkboxes, YAML front matter shown as a properties table, and relative
// links/images resolved against the vault.
import { Marked } from "marked";

const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const AUDIO = /\.(mp3|m4a|wav|ogg|flac)$/i;
const VIDEO = /\.(mp4|webm|mov)$/i;

export const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** GitHub-style heading slug, used for ids and [[Note#Heading]] links. */
export const slug = (s) =>
  s.toLowerCase().trim().replace(/<[^>]+>/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s+/g, "-");

/** { front: "yaml text" | null, body } — front matter is the leading --- block. */
export function splitFrontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return m ? { front: m[1], body: text.slice(m[0].length) } : { front: null, body: text };
}

/**
 * Tiny YAML reader for the properties Obsidian writes: `key: value`, inline
 * lists `[a, b]` and block lists (`- a`). Anything else stays as text.
 */
export function parseProperties(yaml) {
  const props = [];
  let current = null;
  for (const line of yaml.split(/\r?\n/)) {
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && current) {
      if (!Array.isArray(current.value)) current.value = current.value === "" ? [] : [current.value];
      current.value.push(unquote(item[1]));
      continue;
    }
    const kv = /^([^\s:#][^:]*):\s*(.*)$/.exec(line);
    if (kv) {
      let value = kv[2].trim();
      if (/^\[.*\]$/.test(value)) value = value.slice(1, -1).split(",").map((v) => unquote(v.trim())).filter(Boolean);
      else value = unquote(value);
      current = { key: kv[1].trim(), value };
      props.push(current);
    } else if (current && line.trim() && !Array.isArray(current.value)) {
      current.value += ` ${line.trim()}`;
    }
  }
  return props;
}

const unquote = (s) => s.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");

/** Line numbers (0-based, in the full text) of task list items, outside fenced code. */
export function taskLines(text) {
  const out = [];
  let fence = null;
  const lines = text.split("\n");
  const { front } = splitFrontMatter(text);
  const start = front == null ? 0 : front.split("\n").length + 2;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const f = /^\s*(```+|~~~+)/.exec(line);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (!fence && /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]/.test(line)) out.push(i);
  }
  return out;
}

/** Flips the n-th task checkbox in the text; returns the new text. */
export function toggleTask(text, n) {
  const lines = text.split("\n");
  const i = taskLines(text)[n];
  if (i == null) return text;
  lines[i] = lines[i].replace(/\[([ xX])\]/, (_, c) => (c === " " ? "[x]" : "[ ]"));
  return lines.join("\n");
}

/**
 * ctx:
 *   resolve(target) -> vault path or null   (link text without #heading)
 *   fileUrl(path)   -> URL of the raw file
 *   linkHref(path, heading) -> href for an internal link
 *   currentPath     -> path of the note being shown (for relative links)
 */
export function renderMarkdown(text, ctx) {
  const { front, body } = splitFrontMatter(text);
  const marked = new Marked({ gfm: true, breaks: false });
  let taskIndex = 0;

  const internal = (target, label, embed) => {
    const [name, ...rest] = target.split("#");
    const heading = rest.join("#") || null;
    const path = name ? ctx.resolve(name.trim()) : ctx.currentPath;
    const shown = label ?? (name ? (heading ? `${name} > ${heading}` : name) : heading ?? "");
    if (embed && path) {
      const url = ctx.fileUrl(path);
      const size = /^(\d+)(?:x(\d+))?$/.exec(label ?? "");
      const dims = size ? ` width="${size[1]}"${size[2] ? ` height="${size[2]}"` : ""}` : "";
      if (IMAGE.test(path)) return `<img class="embed" src="${escapeHtml(url)}" alt="${escapeHtml(size ? name : shown)}"${dims}>`;
      if (AUDIO.test(path)) return `<audio class="embed" controls src="${escapeHtml(url)}"></audio>`;
      if (VIDEO.test(path)) return `<video class="embed" controls src="${escapeHtml(url)}"${dims}></video>`;
      if (/\.pdf$/i.test(path)) return `<iframe class="embed pdf" src="${escapeHtml(url)}" title="${escapeHtml(shown)}"></iframe>`;
    }
    const cls = path ? "internal" : "internal unresolved";
    const href = path ? ctx.linkHref(path, heading) : "#";
    const data = path ? ` data-path="${escapeHtml(path)}"` : ` data-create="${escapeHtml(name.trim())}"`;
    const headingAttr = heading ? ` data-heading="${escapeHtml(slug(heading))}"` : "";
    const icon = embed ? "↳ " : "";
    return `<a class="${cls}${embed ? " embed-link" : ""}" href="${escapeHtml(href)}"${data}${headingAttr}>${icon}${escapeHtml(shown)}</a>`;
  };

  marked.use({
    extensions: [
      {
        name: "wikilink",
        level: "inline",
        start: (src) => src.match(/!?\[\[/)?.index,
        tokenizer(src) {
          const m = /^(!?)\[\[([^\]\n|]*)(?:\|([^\]\n]*))?\]\]/.exec(src);
          if (m) return { type: "wikilink", raw: m[0], embed: m[1] === "!", target: m[2], label: m[3] ?? null };
        },
        renderer: (t) => internal(t.target, t.label, t.embed),
      },
      {
        name: "tag",
        level: "inline",
        start(src) {
          const m = /(^|[\s(])#[\p{L}\p{N}_/-]*[\p{L}_/-]/u.exec(src);
          return m ? m.index + m[1].length : undefined;
        },
        tokenizer(src) {
          const m = /^#([\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/u.exec(src);
          if (m) return { type: "tag", raw: m[0], tag: m[1] };
        },
        renderer: (t) => `<a class="tag" href="#" data-tag="${escapeHtml(t.tag)}">#${escapeHtml(t.tag)}</a>`,
      },
      {
        name: "highlight",
        level: "inline",
        start: (src) => src.match(/==/)?.index,
        tokenizer(src) {
          const m = /^==(?=\S)([\s\S]*?\S)==/.exec(src);
          if (m) return { type: "highlight", raw: m[0], tokens: this.lexer.inlineTokens(m[1]) };
        },
        renderer(t) {
          return `<mark>${this.parser.parseInline(t.tokens)}</mark>`;
        },
      },
      {
        name: "comment",
        level: "inline",
        start: (src) => src.match(/%%/)?.index,
        tokenizer(src) {
          const m = /^%%[\s\S]*?%%/.exec(src);
          if (m) return { type: "comment", raw: m[0] };
        },
        renderer: () => "",
      },
    ],
    renderer: {
      heading({ tokens, depth, text: raw }) {
        return `<h${depth} id="${escapeHtml(slug(raw))}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
      checkbox({ checked }) {
        return `<input type="checkbox" data-task="${taskIndex++}"${checked ? " checked" : ""}> `;
      },
      link({ href, title, tokens }) {
        const inner = this.parser.parseInline(tokens);
        if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#") || href.startsWith("//")) {
          const ext = /^https?:/i.test(href) ? ' target="_blank" rel="noopener noreferrer"' : "";
          return `<a href="${escapeHtml(href)}"${title ? ` title="${escapeHtml(title)}"` : ""}${ext}>${inner}</a>`;
        }
        const [target, heading] = decodeSafe(href).split("#");
        const path = ctx.resolve(relative(ctx.currentPath, target));
        if (!path) return `<a class="internal unresolved" href="#" data-create="${escapeHtml(target.replace(/\.md$/i, ""))}">${inner}</a>`;
        return `<a class="internal" href="${escapeHtml(ctx.linkHref(path, heading ?? null))}" data-path="${escapeHtml(path)}"${heading ? ` data-heading="${escapeHtml(slug(heading))}"` : ""}>${inner}</a>`;
      },
      image({ href, title, text: alt }) {
        let src = href;
        if (!/^(https?:|data:)/i.test(href)) {
          const path = ctx.resolve(relative(ctx.currentPath, decodeSafe(href)));
          src = path ? ctx.fileUrl(path) : href;
        }
        const size = /^(.*?)\|(\d+)(?:x(\d+))?$/.exec(alt);
        const dims = size ? ` width="${size[2]}"${size[3] ? ` height="${size[3]}"` : ""}` : "";
        return `<img src="${escapeHtml(src)}" alt="${escapeHtml(size ? size[1] : alt)}"${title ? ` title="${escapeHtml(title)}"` : ""}${dims}>`;
      },
    },
  });

  let html = marked.parse(body);
  // > [!note] Title   ->  a callout box (foldable markers +/- are ignored).
  html = html.replace(
    /<blockquote>\s*<p>\[!([\w-]+)\][+-]?[ \t]*([^\n<]*)(?:\n|<br>)?/g,
    (_, type, title) =>
      `<blockquote class="callout" data-callout="${escapeHtml(type.toLowerCase())}"><div class="callout-title">${title.trim() || escapeHtml(type[0].toUpperCase() + type.slice(1).toLowerCase())}</div><p>`,
  );
  html = html.replace(/<p>\s*<\/p>/g, "");
  return { html: propertiesTable(front) + html, front };
}

function propertiesTable(front) {
  if (front == null) return "";
  const props = parseProperties(front);
  if (!props.length) return "";
  const rows = props.map(({ key, value }) => {
    const v = Array.isArray(value)
      ? value.map((x) => `<span class="pill">${escapeHtml(x)}</span>`).join(" ")
      : escapeHtml(value);
    return `<tr><th>${escapeHtml(key)}</th><td>${v}</td></tr>`;
  });
  return `<table class="properties"><tbody>${rows.join("")}</tbody></table>\n`;
}

function decodeSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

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
  return (target) => {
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
}
