// The editor page. Talks only to /api/* on this origin (see src/index.js).
//
// Saving never overwrites a change made elsewhere: every write sends the etag
// the editor last loaded (If-Match). If a device or Claude changed the note
// meanwhile, the server answers 412; the page fetches the newer text, merges
// it with the edits made here using the same 3-way line merge as the
// ObsidianVaultSync plugin (src/client/merge.js), and saves the result.
// Unsaved edits are also kept in localStorage until saved, so a closed tab or
// a lost connection doesn't lose them.
import { autocompletion } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { EditorState } from "@codemirror/state";
import { EditorView, drawSelection, keymap, placeholder } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import DOMPurify from "dompurify";
import { escapeHtml, makeResolver, renderMarkdown, toggleTask } from "./markdown.js";
import { merge2, merge3 } from "./merge.js";
import { renderCanvas } from "./canvas.js";
import { buildRows, evaluateBase, renderBaseView } from "./bases.js";

const $ = (id) => document.getElementById(id);
const TEXT = /\.(md|txt|canvas|json|css|csv|js|ts|ya?ml|html?|xml|svg|base)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const MEDIA = /\.(mp3|m4a|wav|ogg|flac|mp4|webm|mov)$/i;
const SAVE_DELAY_MS = 1200;
const POLL_MS = 30_000;
const LABELS = { local: "web", remote: "server" };
const narrow = matchMedia("(max-width: 800px)");

// ---------------------------------------------------------------- state

const state = {
  files: [], // [{ path, etag, size, mtime }]
  byPath: new Map(),
  resolve: () => null,
  open: null, // { path, etag, base, kind } — base: the text last loaded or saved
  dirty: false,
  saving: null, // Promise of the save in progress
  saveTimer: null,
  mode: localStorage.getItem("mode") || (narrow.matches ? "preview" : "split"),
  collapsed: new Set(JSON.parse(localStorage.getItem("collapsed") || "[]")),
  signedOut: false,
  attachmentFolder: "/", // from /api/config (ATTACHMENT_FOLDER), Obsidian's setting
  notesMeta: null, // { at, notes, error } from /api/notes-meta, for Bases views
  baseView: new Map(), // .base path -> index of the view shown
  canvasZoom: null, // null: fit to width
  maxUploadBytes: 50_000_000,
};

// ---------------------------------------------------------------- API

class ApiError extends Error {
  constructor(status, body) {
    super(body?.error || `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

async function api(method, path, { params, body, headers = {}, raw = false } = {}) {
  const url = new URL(path, location.origin);
  for (const [k, v] of Object.entries(params ?? {})) if (v != null) url.searchParams.set(k, v);
  let res;
  try {
    res = await fetch(url, {
      method,
      body,
      headers: { "X-Requested-With": "vault-web", ...headers },
      redirect: "manual",
      cache: "no-store",
    });
  } catch (e) {
    throw new ApiError(0, { error: `Network error: ${e.message}` });
  }
  // Access sends an expired session to its login page: a redirect we can't follow from fetch.
  if (res.type === "opaqueredirect" || res.status === 401) {
    signedOut();
    throw new ApiError(401, { error: "Signed out" });
  }
  if (raw && res.ok) return res;
  const type = res.headers.get("Content-Type") || "";
  const data = type.includes("json") ? await res.json() : await res.text();
  if (!res.ok) throw new ApiError(res.status, typeof data === "string" ? { error: data.trim() } : data);
  return data;
}

const fileUrl = (path) => `/api/file?path=${encodeURIComponent(path)}`;

async function getFile(path) {
  const res = await api("GET", "/api/file", { params: { path }, raw: true });
  const etag = (res.headers.get("ETag") || "").replace(/^W\//, "").replace(/"/g, "");
  return { etag, text: await res.text() };
}

/**
 * Conditional write of text or a Blob: etag null means "create, must not exist".
 * Returns the new etag. A new name some devices can't create (":" and the like)
 * is saved by the server under a safe name: `onRenamed` gets that path.
 */
async function putFile(path, text, etag, onRenamed = null) {
  const headers = { "Content-Type": "application/octet-stream", "X-Mtime": String(Date.now() / 1000) };
  if (etag) headers["If-Match"] = `"${etag}"`;
  else headers["If-None-Match"] = "*";
  const out = await api("PUT", "/api/file", { params: { path }, body: text, headers });
  upsertFile({ path: out.path ?? path, etag: out.etag, size: out.size, mtime: out.mtime });
  if (out.renamed_from && out.path) onRenamed?.(out.path);
  return out.etag;
}

// ---------------------------------------------------------------- UI helpers

let toastTimer;
function toast(msg, ms = 3500) {
  const el = $("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

function banner(html) {
  const el = $("banner");
  el.innerHTML = html ?? "";
  el.hidden = !html;
}

function status(text) {
  $("status").textContent = text;
}

function signedOut() {
  if (state.signedOut) return;
  state.signedOut = true;
  banner(`Your sign-in expired. Unsaved edits are kept in this browser. <a href="${location.pathname}${location.hash}" id="reload">Sign in again</a>`);
  status("Signed out");
}

function showError(e, what) {
  if (e?.status === 401) return;
  console.error(e);
  toast(`${what}: ${e.message}`, 6000);
}

const basename = (p) => p.split("/").pop();
const dirname = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const noteTitle = (p) => basename(p).replace(/\.md$/i, "");
const encodePath = (p) => p.split("/").map(encodeURIComponent).join("/");

function routePath() {
  const h = location.hash.replace(/^#\/?/, "");
  if (!h) return { path: null, heading: null };
  const i = h.indexOf("#");
  const decode = (s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  return i < 0 ? { path: decode(h), heading: null } : { path: decode(h.slice(0, i)), heading: h.slice(i + 1) };
}
const linkHref = (path, heading) => `#/${encodePath(path)}${heading ? `#${heading}` : ""}`;

// ---------------------------------------------------------------- file list

function setFiles(files) {
  state.files = files.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: "base", numeric: true }));
  state.byPath = new Map(files.map((f) => [f.path, f]));
  state.resolve = makeResolver(files.map((f) => f.path));
  renderTree();
}

function upsertFile(f) {
  const existing = state.byPath.get(f.path);
  if (existing) Object.assign(existing, f);
  else setFiles([...state.files, f]);
}

function removeFile(path) {
  setFiles(state.files.filter((f) => f.path !== path));
}

async function loadManifest() {
  const { files } = await api("GET", "/api/manifest");
  setFiles(files);
  return files;
}

function renderTree() {
  const filter = $("filter").value.trim().toLowerCase();
  const tree = $("tree");
  const current = state.open?.path;
  if (filter) {
    const hits = state.files.filter((f) => f.path.toLowerCase().includes(filter)).slice(0, 300);
    tree.innerHTML = hits.length
      ? hits.map((f) => fileRow(f.path, 0, current, true)).join("")
      : `<p class="muted small pad">No file name contains “${escapeHtml(filter)}”.</p>`;
    return;
  }
  // Nested folders, folders first.
  const root = { folders: new Map(), files: [] };
  for (const f of state.files) {
    const parts = f.path.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts.slice(0, i + 1).join("/");
      if (!node.folders.has(key)) node.folders.set(key, { name: parts[i], folders: new Map(), files: [] });
      node = node.folders.get(key);
    }
    node.files.push(f.path);
  }
  const open = new Set();
  if (current) {
    const parts = current.split("/");
    for (let i = 1; i < parts.length; i++) open.add(parts.slice(0, i).join("/"));
  }
  const html = [];
  const walk = (node, depth) => {
    for (const [key, folder] of [...node.folders].sort((a, b) => a[1].name.localeCompare(b[1].name, undefined, { sensitivity: "base", numeric: true }))) {
      const collapsed = state.collapsed.has(key) && !open.has(key);
      html.push(
        `<button class="row folder${collapsed ? " collapsed" : ""}" data-folder="${escapeHtml(key)}" style="--depth:${depth}">` +
        `<span class="caret">▾</span>${escapeHtml(folder.name)}</button>`,
      );
      if (!collapsed) walk(folder, depth + 1);
    }
    for (const p of node.files) html.push(fileRow(p, depth, current, false));
  };
  walk(root, 0);
  tree.innerHTML = html.join("") || `<p class="muted small pad">The vault is empty.</p>`;
}

function fileRow(path, depth, current, full) {
  const label = full ? path : basename(path).replace(/\.md$/i, "");
  const ext = /\.md$/i.test(path) ? "" : `<span class="ext">${escapeHtml(path.split(".").pop())}</span>`;
  return `<a class="row file${path === current ? " active" : ""}" href="${escapeHtml(linkHref(path))}" data-path="${escapeHtml(path)}" style="--depth:${depth}">${escapeHtml(label)}${ext}</a>`;
}

// ---------------------------------------------------------------- editor

const highlight = HighlightStyle.define([
  { tag: t.heading1, fontSize: "1.45em", fontWeight: "700" },
  { tag: t.heading2, fontSize: "1.3em", fontWeight: "700" },
  { tag: t.heading3, fontSize: "1.15em", fontWeight: "700" },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: "700" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--accent)" },
  { tag: t.monospace, fontFamily: "var(--mono)", color: "var(--code)" },
  { tag: [t.processingInstruction, t.meta, t.contentSeparator], color: "var(--muted)" },
  { tag: t.quote, color: "var(--muted)", fontStyle: "italic" },
]);

/** YAML front matter at the top of a note: shown dimmed, not parsed as Markdown. */
const frontMatter = {
  defineNodes: [{ name: "FrontMatter", block: true, style: t.meta }],
  parseBlock: [
    {
      name: "FrontMatter",
      before: "HorizontalRule",
      parse(cx, line) {
        if (cx.lineStart !== 0 || line.text.trimEnd() !== "---") return false;
        const start = cx.lineStart;
        let closed = false;
        while (cx.nextLine()) {
          if (/^(---|\.\.\.)\s*$/.test(line.text)) {
            closed = true;
            break;
          }
        }
        if (!closed) return false;
        cx.nextLine();
        cx.addElement(cx.elt("FrontMatter", start, cx.prevLineEnd()));
        return true;
      },
    },
  ],
};

/** [[ completion: note names (without .md) and other files (with extension). */
function wikilinkCompletions(ctx) {
  const m = ctx.matchBefore(/\[\[[^\]|#\n]*$/);
  if (!m) return null;
  const q = m.text.slice(2).toLowerCase();
  const options = [];
  for (const f of state.files) {
    const label = /\.md$/i.test(f.path) ? noteTitle(f.path) : basename(f.path);
    if (q && !f.path.toLowerCase().includes(q)) continue;
    options.push({ label, detail: dirname(f.path), apply: `${label}]]`, boost: label.toLowerCase().startsWith(q) ? 1 : 0 });
    if (options.length >= 200) break;
  }
  return { from: m.from + 2, options, validFor: /^[^\]|#\n]*$/ };
}

let applyingRemote = false;
const editorExtensions = [
      history(),
      drawSelection(),
      EditorView.lineWrapping,
      markdown({ base: markdownLanguage, extensions: [frontMatter] }),
      syntaxHighlighting(highlight),
      highlightSelectionMatches(),
      autocompletion({ override: [wikilinkCompletions], icons: false }),
      placeholder("Start writing…"),
      keymap.of([
        { key: "Mod-s", preventDefault: true, run: () => (saveNow(), true) },
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
        indentWithTab,
      ]),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && !applyingRemote) onEdit();
      }),
      EditorView.contentAttributes.of({ spellcheck: "true", autocapitalize: "sentences" }),
];
const view = new EditorView({ parent: $("editor"), state: EditorState.create({ doc: "", extensions: editorExtensions }) });

const docText = () => view.state.doc.toString();

/** Replaces the editor text without counting it as an edit; keeps the cursor near where it was. */
function setDoc(text, { keepCursor = true } = {}) {
  applyingRemote = true;
  try {
    const head = Math.min(keepCursor ? view.state.selection.main.head : 0, text.length);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: head } });
  } finally {
    applyingRemote = false;
  }
}

// ---------------------------------------------------------------- drafts (unsaved edits survive a reload)

const draftKey = (path) => `draft:${path}`;
function saveDraft() {
  const o = state.open;
  if (!o || o.kind !== "text") return;
  try {
    localStorage.setItem(draftKey(o.path), JSON.stringify({ etag: o.etag, base: o.base, text: docText(), at: Date.now() }));
  } catch {
    /* storage full: the save itself still runs */
  }
}
const clearDraft = (path) => localStorage.removeItem(draftKey(path));
function readDraft(path) {
  try {
    return JSON.parse(localStorage.getItem(draftKey(path)) || "null");
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- saving

function onEdit() {
  if (!state.open || state.open.kind !== "text") return;
  state.dirty = true;
  status("Edited");
  saveDraft();
  schedulePreview();
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(saveNow, SAVE_DELAY_MS);
}

function saveNow() {
  clearTimeout(state.saveTimer);
  // One save at a time; edits made during a save trigger another one after it.
  state.saving = (state.saving ?? Promise.resolve()).then(saveOnce).finally(() => {
    if (state.dirty && !state.signedOut) state.saveTimer = setTimeout(saveNow, SAVE_DELAY_MS);
  });
  return state.saving;
}

async function saveOnce() {
  const o = state.open;
  if (!o || o.kind !== "text" || !state.dirty || state.signedOut) return;
  status("Saving…");
  let text = docText();
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const etag = await putFile(o.path, text, o.etag);
      if (state.open !== o) return;
      o.etag = etag;
      o.base = text;
      state.dirty = docText() !== text;
      if (!state.dirty) clearDraft(o.path);
      else saveDraft();
      status(state.dirty ? "Edited" : "Saved");
      return;
    } catch (e) {
      if (e.status !== 412) {
        status("Not saved");
        showError(e, "Couldn't save");
        return;
      }
      // Changed elsewhere since we loaded it: merge and try again.
      let remote;
      try {
        remote = await getFile(o.path);
      } catch (err) {
        if (err.status === 404) {
          // Deleted elsewhere: saving puts it back.
          o.etag = null;
          toast("This note was deleted on another device. Saving it again.");
          continue;
        }
        throw err;
      }
      if (state.open !== o) return;
      const local = docText();
      const m = o.base != null ? merge3(local, o.base, remote.text, LABELS) : merge2(local, remote.text, LABELS);
      o.etag = remote.etag;
      o.base = remote.text;
      if (m.text !== local) setDoc(m.text);
      text = m.text;
      schedulePreview(0);
      toast(m.conflicts ? `Merged with a newer version: ${m.conflicts} conflict${m.conflicts > 1 ? "s" : ""} marked in the note.` : "Merged with a newer version from another device.", 5000);
    }
  }
  status("Not saved");
  toast("Couldn't save: the note keeps changing elsewhere. Try again in a moment.", 6000);
}

/** Before leaving a note: save, and wait for it. */
async function flush() {
  if (state.dirty) await saveNow();
  else if (state.saving) await state.saving;
}

// ---------------------------------------------------------------- opening notes

let previewTimer;
function schedulePreview(ms = 250) {
  clearTimeout(previewTimer);
  if (state.mode === "edit") return;
  previewTimer = setTimeout(renderPreview, ms);
}

const SANITIZE = { ADD_ATTR: ["target", "data-path", "data-create", "data-heading", "data-tag", "data-task", "data-callout"], ADD_TAGS: ["iframe"] };
const markdownCtx = (path) => ({ resolve: state.resolve, fileUrl, linkHref, currentPath: path });

function renderPreview() {
  const o = state.open;
  if (!o || o.kind !== "text") return;
  if (/\.canvas$/i.test(o.path)) return renderCanvasPreview(o);
  if (/\.base$/i.test(o.path)) return renderBasePreview(o);
  if (!/\.md$/i.test(o.path)) {
    $("preview").innerHTML = `<pre class="plain">${escapeHtml(docText())}</pre>`;
    return;
  }
  const scroll = $("preview").scrollTop;
  const { html } = renderMarkdown(docText(), markdownCtx(o.path));
  $("preview").innerHTML = `<h1 class="note-title">${escapeHtml(noteTitle(o.path))}</h1>` + DOMPurify.sanitize(html, SANITIZE);
  $("preview").scrollTop = scroll;
}

// A canvas: cards and connections, read-only; the JSON is edited in Edit view.
function renderCanvasPreview(o) {
  const html = renderCanvas(docText(), {
    escapeHtml,
    resolve: state.resolve,
    fileUrl,
    linkHref,
    // Text cards are Markdown; their checkboxes aren't tied to lines of this file, so they can't be ticked.
    renderText: (md) => renderMarkdown(md, markdownCtx(o.path)).html.replace(/ data-task="\d+"/g, " disabled"),
  });
  const scroll = [$("preview").scrollTop, $("preview").querySelector(".canvas-scroll")?.scrollLeft ?? 0, $("preview").querySelector(".canvas-scroll")?.scrollTop ?? 0];
  $("preview").innerHTML = `<h1 class="note-title">${escapeHtml(basename(o.path).replace(/\.canvas$/i, ""))}</h1>` + DOMPurify.sanitize(html, SANITIZE);
  applyCanvasZoom();
  const sc = $("preview").querySelector(".canvas-scroll");
  $("preview").scrollTop = scroll[0];
  if (sc) [sc.scrollLeft, sc.scrollTop] = [scroll[1], scroll[2]];
}

function applyCanvasZoom() {
  const board = $("preview").querySelector(".canvas-board");
  const sc = $("preview").querySelector(".canvas-scroll");
  if (!board || !sc) return;
  const fit = Math.min(1, (sc.clientWidth - 2) / Number(board.dataset.w || 1));
  board.style.zoom = String(state.canvasZoom ?? Math.max(fit, 0.1));
}

function zoomCanvas(step) {
  const board = $("preview").querySelector(".canvas-board");
  if (!board) return;
  const now = Number(board.style.zoom || 1);
  state.canvasZoom = step === 0 ? null : Math.min(3, Math.max(0.1, now * (step > 0 ? 1.25 : 0.8)));
  applyCanvasZoom();
}

// A base: its views over every file in the vault. Notes' properties, tags and
// links come from /api/notes-meta (read from the search index), fetched when a
// base opens and cached for a minute.
let baseLoading = null;
async function loadNotesMeta(force = false) {
  if (!force && state.notesMeta && Date.now() - state.notesMeta.at < 60_000) return state.notesMeta;
  if (baseLoading) return baseLoading;
  baseLoading = (async () => {
    const notes = [];
    let after = 0;
    try {
      do {
        const page = await api("GET", "/api/notes-meta", { params: { after } });
        notes.push(...page.notes);
        after = page.next;
      } while (after != null);
      state.notesMeta = { at: Date.now(), notes, error: null };
    } catch (e) {
      state.notesMeta = { at: Date.now(), notes: [], error: e.message };
    }
    baseLoading = null;
    return state.notesMeta;
  })();
  return baseLoading;
}

function renderBasePreview(o) {
  const title = `<h1 class="note-title">${escapeHtml(basename(o.path).replace(/\.base$/i, ""))}</h1>`;
  if (!state.notesMeta || Date.now() - state.notesMeta.at >= 60_000) {
    if (!state.notesMeta) $("preview").innerHTML = `${title}<p class="muted">Loading the vault's notes…</p>`;
    loadNotesMeta().then(() => state.open === o && renderBasePreview(o));
    if (!state.notesMeta) return;
  }
  const meta = state.notesMeta;
  const scroll = $("preview").scrollTop;
  const rows = buildRows(state.files, meta.notes);
  let html;
  try {
    const result = evaluateBase(docText(), rows, { basePath: o.path, resolve: state.resolve });
    if (meta.error) result.errors.unshift(`Note properties couldn't be loaded, so only file properties work: ${meta.error}`);
    html = renderBaseView(result, state.baseView.get(o.path) ?? 0, { escapeHtml, resolve: state.resolve, linkHref, fileUrl });
  } catch (e) {
    html = `<p class="muted">This base can't be shown: ${escapeHtml(e.message)}</p>`;
  }
  $("preview").innerHTML = title + DOMPurify.sanitize(html, SANITIZE);
  $("preview").scrollTop = scroll;
}

function setMode(mode) {
  if (mode === "split" && narrow.matches) mode = "edit";
  state.mode = mode;
  localStorage.setItem("mode", mode);
  $("content").className = `content mode-${mode}`;
  for (const b of document.querySelectorAll(".modes button")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
  if (mode !== "edit") renderPreview();
  if (mode !== "preview") requestAnimationFrame(() => view.requestMeasure());
}

function showEmpty() {
  state.open = null;
  $("act-replace").hidden = true;
  state.dirty = false;
  $("content").className = `content mode-${state.mode} is-empty`;
  $("crumbs").innerHTML = "";
  status("");
  document.title = "Vault";
  renderTree();
}

async function openPath(path, heading = null) {
  if (state.open?.path === path) {
    if (heading) scrollToHeading(heading);
    return;
  }
  await flush();
  closeDrawer();
  if (!path) return showEmpty();
  $("content").classList.remove("is-empty");
  $("viewer").hidden = true;
  $("crumbs").innerHTML = crumbs(path);
  document.title = `${noteTitle(path)} · Vault`;
  const kind = TEXT.test(path) ? "text" : "binary";
  const o = { path, etag: null, base: null, kind };
  state.open = o;
  state.dirty = false;
  $("act-replace").hidden = kind !== "binary";
  renderTree();

  if (kind === "binary") {
    $("content").className = "content mode-viewer";
    const url = fileUrl(path);
    $("viewer").hidden = false;
    $("viewer").innerHTML = IMAGE.test(path)
      ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(basename(path))}">`
      : /\.pdf$/i.test(path)
        ? `<iframe src="${escapeHtml(url)}" title="${escapeHtml(basename(path))}"></iframe>`
        : MEDIA.test(path)
          ? (/\.(mp4|webm|mov)$/i.test(path) ? `<video controls src="${escapeHtml(url)}"></video>` : `<audio controls src="${escapeHtml(url)}"></audio>`)
          : `<p>This file can't be shown here.</p><p><a href="${escapeHtml(url)}" download="${escapeHtml(basename(path))}">Download ${escapeHtml(basename(path))}</a></p>`;
    status("");
    return;
  }

  setMode(state.mode);
  status("Loading…");
  try {
    let remote;
    try {
      remote = await getFile(path);
    } catch (e) {
      if (e.status !== 404) throw e;
      remote = null;
    }
    if (state.open !== o) return;
    const draft = readDraft(path);
    if (!remote && !draft) {
      toast(`“${path}” doesn't exist.`);
      location.hash = "";
      return;
    }
    o.etag = remote?.etag ?? null;
    o.base = remote?.text ?? null;
    let text = remote?.text ?? "";
    if (draft && draft.text !== text) {
      // Edits from an earlier visit that never reached the server: merge them in.
      const m = remote && draft.base != null ? merge3(draft.text, draft.base, remote.text, LABELS) : remote ? merge2(draft.text, remote.text, LABELS) : { text: draft.text, conflicts: 0 };
      text = m.text;
      toast(`Restored unsaved edits from ${new Date(draft.at).toLocaleString()}${m.conflicts ? `, with ${m.conflicts} conflict(s) marked` : ""}.`, 6000);
    } else if (draft) clearDraft(path);
    // A fresh undo history per note: undo must not jump back into another note.
    view.setState(EditorState.create({ doc: text, extensions: editorExtensions }));
    if (remote && text !== remote.text) onEdit();
    else status("");
    renderPreview();
    if (heading) scrollToHeading(heading);
    if (state.mode === "edit" && !narrow.matches) view.focus();
  } catch (e) {
    status("");
    showError(e, "Couldn't open the note");
  }
}

function scrollToHeading(id) {
  requestAnimationFrame(() => {
    const el = $("preview").querySelector(`#${CSS.escape(id)}`);
    el?.scrollIntoView({ block: "start" });
  });
}

function crumbs(path) {
  const parts = path.split("/");
  return parts
    .map((p, i) => (i === parts.length - 1 ? `<span class="crumb-last">${escapeHtml(p.replace(/\.md$/i, ""))}</span>` : `<span class="crumb">${escapeHtml(p)}</span>`))
    .join('<span class="sep">/</span>');
}

/** Picks up changes made elsewhere: the file list, and the open note if it has no unsaved edits. */
async function refresh({ quiet = true } = {}) {
  if (state.signedOut) return;
  try {
    await loadManifest();
    // With unsaved edits, nothing here: the next save merges the newer version.
    const o = state.open;
    if (o && o.kind === "text" && !state.dirty) {
      const f = state.byPath.get(o.path);
      if (f && o.etag && f.etag !== o.etag) {
        const remote = await getFile(o.path);
        if (state.open === o && !state.dirty) {
          o.etag = remote.etag;
          o.base = remote.text;
          setDoc(remote.text);
          renderPreview();
          if (!quiet) toast("Updated with changes from another device.");
        }
      } else if (!f && o.etag) {
        toast("This note was deleted on another device.", 6000);
      }
    }
    if (!quiet) toast("Up to date.");
  } catch (e) {
    if (!quiet) showError(e, "Couldn't refresh");
  }
}

// ---------------------------------------------------------------- actions

function cleanPath(input) {
  return input.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

async function newNote(suggested) {
  const folder = state.open ? dirname(state.open.path) : "";
  const input = prompt("New note name (use / for folders):", suggested ?? (folder ? `${folder}/` : ""));
  if (input == null) return;
  let path = cleanPath(input);
  if (!path) return;
  if (!/\.[a-z0-9]+$/i.test(path)) path += ".md";
  if (path.split("/").some((p) => p.startsWith("."))) return toast("Names starting with a dot aren't synced.");
  if (state.byPath.has(path)) {
    location.hash = linkHref(path);
    return;
  }
  try {
    await flush();
    await putFile(path, "", null, (to) => {
      toast(`Saved as “${to}”: names can't contain \\ : * ? " < > | on every device.`, 6000);
      path = to;
    });
    location.hash = linkHref(path);
    setMode(narrow.matches ? "edit" : state.mode === "preview" ? "split" : state.mode);
  } catch (e) {
    showError(e, "Couldn't create the note");
  }
}

async function renameOpen() {
  const o = state.open;
  if (!o) return;
  const input = prompt("Rename or move to (path in the vault):", o.path);
  if (input == null) return;
  let to = cleanPath(input);
  if (!to || to === o.path) return;
  if (/\.md$/i.test(o.path) && !/\.[a-z0-9]+$/i.test(to)) to += ".md";
  try {
    await flush();
    const r = await api("POST", "/api/move", { body: JSON.stringify({ from: o.path, to }), headers: { "Content-Type": "application/json" } });
    clearDraft(o.path);
    state.open = null;
    await loadManifest();
    const at = r?.path ?? to;
    location.hash = linkHref(at);
    const n = r?.links_updated?.filter((u) => u.path !== at).length ?? 0;
    const failed = r?.links_failed?.length ?? 0;
    const unchecked = r?.links_not_checked?.length ?? 0;
    toast(
      (r?.renamed_from ? `Moved to “${at}” (names can't contain \\ : * ? " < > | on every device)` : "Moved") +
        `${n ? `, and updated links in ${n} file${n === 1 ? "" : "s"}` : ""}.` +
        (failed ? ` Couldn't update ${failed} file(s): ${r.links_failed.map((f) => f.path).join(", ")}.` : "") +
        (unchecked ? ` ${unchecked} more file(s) weren't checked; rename again to finish.` : "") +
        (r?.links_note ? ` ${r.links_note}.` : ""),
      n || failed || unchecked || r?.renamed_from ? 6000 : 3500,
    );
  } catch (e) {
    showError(e, "Couldn't move");
  }
}

async function deleteOpen() {
  const o = state.open;
  if (!o) return;
  if (!confirm(`Delete “${o.path}”? A copy is kept in version history.`)) return;
  try {
    await flush();
    const etag = state.byPath.get(o.path)?.etag ?? o.etag;
    await api("DELETE", "/api/file", { params: { path: o.path }, headers: { "If-Match": `"${etag}"` } });
    clearDraft(o.path);
    removeFile(o.path);
    state.open = null;
    location.hash = "";
    toast("Deleted.");
  } catch (e) {
    if (e.status === 412) toast("It changed on another device first. Look at the newer version before deleting.", 6000), refresh();
    else showError(e, "Couldn't delete");
  }
}

let chosenVersion = null;
let historyPath = null;
/** Version history of `path` (the open note by default); `pick` selects one version. */
async function showHistory(path = state.open?.path, pick = null) {
  if (!path) return;
  historyPath = path;
  chosenVersion = null;
  $("history-title").textContent = `Version history · ${basename(path)}`;
  $("version-text").textContent = "Pick a version to see it.";
  $("version-restore").disabled = true;
  $("versions").innerHTML = `<li class="muted small">Loading…</li>`;
  if (!$("history").open) $("history").showModal();
  try {
    const { versions } = await api("GET", "/api/versions", { params: { path } });
    if (historyPath !== path) return;
    $("versions").innerHTML = versions.length
      ? versions
          .map((v) => `<li><button data-id="${escapeHtml(v.id)}">${escapeHtml(new Date(v.saved).toLocaleString())}<span class="muted small">${escapeHtml(v.reason ?? "")} · ${v.size} B</span></button></li>`)
          .join("")
      : `<li class="muted small">No earlier versions. One is kept each time the note changes through the server.</li>`;
    if (pick && versions.some((v) => v.id === pick)) pickVersion(pick);
  } catch (e) {
    $("versions").innerHTML = `<li class="muted small">${escapeHtml(e.message)}</li>`;
  }
}

async function pickVersion(id) {
  const path = historyPath;
  for (const b of $("versions").querySelectorAll("button")) b.classList.toggle("active", b.dataset.id === id);
  $("version-text").textContent = "Loading…";
  try {
    const v = await api("GET", "/api/version", { params: { path, id } });
    if (historyPath !== path) return;
    chosenVersion = v;
    $("version-text").textContent = v.content;
    $("version-restore").disabled = !TEXT.test(path);
  } catch (e) {
    $("version-text").textContent = e.message;
  }
}

async function restoreVersion() {
  const path = historyPath;
  if (!chosenVersion || chosenVersion.path !== path || !TEXT.test(path)) return;
  const o = state.open;
  if (o?.path !== path) {
    if (state.byPath.has(path)) return toast("Open the note first, then restore from its version history.");
    // A deleted note: bring it back as a new file.
    $("history").close();
    try {
      await putFile(path, chosenVersion.content, null);
    } catch (e) {
      return showError(e, "Couldn't bring it back");
    }
    toast("Brought back.");
    location.hash = linkHref(path);
    return;
  }
  if (o.kind !== "text" || (o.etag && o.base == null)) return toast("The note is still opening. Try again in a moment.");
  $("history").close();
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: chosenVersion.content } });
  renderPreview();
  saveNow();
  toast("Restored. Undo (Ctrl/Cmd+Z) brings back the text you replaced.");
}

// ---------------------------------------------------------------- change log page

const CHANGES_HASH = "#:changes"; // ":" can't be in a vault path, so no note has this address
const SOURCE_LABELS = {
  mcp: "Claude (MCP)",
  plugin: "Vault Merge Sync",
  web: "Web editor",
  upload: "Upload link",
  cron: "Hourly name fix",
  external: "Outside the server",
  companion: "Companion notes",
};
const OP_LABELS = { create: "Created", update: "Updated", delete: "Deleted", move: "Moved" };
// Why it changed, where that says more than the kind of change; other reasons aren't shown.
const REASON_LABELS = {
  append: "added to",
  replace: "text replaced",
  links: "links updated after a move",
  restore: "earlier version restored",
  "safe-name": "renamed so every device can save it",
  upload: "uploaded",
  companion: "companion note",
};
const changesState = { next: null, day: null, loading: 0 };

function formatSize(n) {
  if (n == null) return "";
  if (n < 1000) return `${n} B`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)} KB`;
  return `${(n / 1_000_000).toFixed(1)} MB`;
}

async function showChanges() {
  await flush();
  closeDrawer();
  state.open = null;
  state.dirty = false;
  $("act-replace").hidden = true;
  $("app").classList.add("on-changes");
  $("content").classList.remove("is-empty");
  $("content").className = "content mode-changes";
  $("crumbs").innerHTML = `<span class="crumb-last">Change log</span>`;
  document.title = "Change log · Vault";
  status("");
  renderTree();
  loadChanges();
}

/** The filters as /api/changes params: a known file is a path, anything else a folder. */
function changesParams() {
  const where = cleanPath($("changes-where").value);
  const params = { source: $("changes-source").value || null, op: $("changes-op").value || null, limit: 100 };
  if (where) params[state.byPath.has(where) ? "path" : "folder"] = where;
  return params;
}

async function loadChanges(more = false) {
  const token = ++changesState.loading;
  const params = changesParams();
  if (more) params.before = changesState.next;
  else {
    changesState.day = null;
    $("changes-list").innerHTML = `<li class="muted small">Loading…</li>`;
  }
  $("changes-more").hidden = true;
  $("changes-note").textContent = "";
  try {
    const r = await api("GET", "/api/changes", { params });
    if (token !== changesState.loading) return;
    if (!more) $("changes-list").innerHTML = "";
    $("changes-list").insertAdjacentHTML("beforeend", r.changes.map(changeRow).join(""));
    changesState.next = r.next ?? null;
    $("changes-more").hidden = !r.more;
    if (!r.more) {
      $("changes-note").textContent = $("changes-list").children.length
        ? "That's everything logged. Changes are kept for 90 days."
        : "No changes match. Changes are kept for 90 days.";
    }
  } catch (e) {
    if (token !== changesState.loading) return;
    if (!more) $("changes-list").innerHTML = "";
    $("changes-note").textContent = e.body?.error?.startsWith("NO_CHANGE_LOG")
      ? "The change log needs the search database (the SEARCH D1 binding), which this server doesn't have."
      : `Couldn't load the change log: ${e.message}`;
  }
}

function changePath(p) {
  const name = escapeHtml(p);
  return state.byPath.has(p) ? `<a href="${escapeHtml(linkHref(p))}">${name}</a>` : `<span class="gone" title="Not in the vault now">${name}</span>`;
}

function changeRow(c) {
  const at = new Date(c.at);
  const day = at.toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  let head = "";
  if (day !== changesState.day) {
    changesState.day = day;
    head = `<li class="change-day">${escapeHtml(day)}</li>`;
  }
  const where = c.op === "move" ? `${changePath(c.path)} <span class="muted">→</span> ${changePath(c.new_path)}` : changePath(c.path);
  const details = [
    at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
    SOURCE_LABELS[c.source] ?? c.source,
    formatSize(c.size),
    REASON_LABELS[c.reason] ?? "",
  ].filter(Boolean);
  // A move's copy is the same file as the one at its new path, so it isn't offered.
  const versions = c.history && c.op !== "move"
    ? `<button data-history="${escapeHtml(c.history)}" data-path="${escapeHtml(c.path)}" title="See the copy kept before this change">Before</button>`
    : "";
  return `${head}<li class="change"><span class="op op-${escapeHtml(c.op)}">${escapeHtml(OP_LABELS[c.op] ?? c.op)}</span>` +
    `<div class="change-body"><div class="change-path">${where}</div><div class="muted small">${details.map(escapeHtml).join(" · ")}</div></div>${versions}</li>`;
}

function routeTo() {
  if (location.hash === CHANGES_HASH) return showChanges();
  $("app").classList.remove("on-changes");
  const { path, heading } = routePath();
  return openPath(path, heading);
}

async function runSearch(q) {
  $("results").innerHTML = "";
  if (!q.trim()) return ($("search-info").textContent = "");
  $("search-info").textContent = "Searching…";
  try {
    const r = await api("GET", "/api/search", { params: { q, limit: 50 } });
    $("search-info").textContent = `${r.results.length} result${r.results.length === 1 ? "" : "s"}${r.source === "scan" ? ` (scanned ${r.notes_searched} recent notes; the index is still building)` : ""}`;
    $("results").innerHTML = r.results
      .map((x) => `<li><a href="${escapeHtml(linkHref(x.path))}" data-path="${escapeHtml(x.path)}"><strong>${escapeHtml(noteTitle(x.path))}</strong><span class="muted small">${escapeHtml(dirname(x.path))}</span>${x.snippet ? `<span class="snippet">${highlightTerms(x.snippet, q)}</span>` : ""}</a></li>`)
      .join("");
  } catch (e) {
    $("search-info").textContent = e.message;
  }
}

function highlightTerms(snippet, q) {
  let html = escapeHtml(snippet);
  for (const term of q.match(/"[^"]+"|\S+/g) ?? []) {
    const t = escapeHtml(term.replace(/"/g, ""));
    if (t.length < 2) continue;
    html = html.replace(new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), (m) => `<mark>${m}</mark>`);
  }
  return html;
}

/** Rebuilds the search index one batch (200 files) per request until done. */
let reindexing = false;
async function reindex() {
  if (reindexing) return;
  reindexing = true;
  let total = 0;
  try {
    for (let i = 0; i < 1000; i++) {
      const r = await api("POST", "/api/reindex");
      total += r.indexed + r.removed;
      toast(r.done ? `Search index is up to date (${total} file${total === 1 ? "" : "s"} updated).` : `Rebuilding search index… ${r.pending} left`, r.done ? 5000 : 60_000);
      if (r.done) return;
    }
  } catch (e) {
    showError(e, "Couldn't rebuild the search index");
  } finally {
    reindexing = false;
  }
}

function showTab(which) {
  const search = which === "search";
  $("pane-files").hidden = search;
  $("pane-search").hidden = !search;
  $("tab-files").setAttribute("aria-selected", String(!search));
  $("tab-search").setAttribute("aria-selected", String(search));
  (search ? $("search") : $("filter")).focus();
}

function openDrawer() {
  $("app").classList.add("drawer-open");
  $("scrim").hidden = false;
}
function closeDrawer() {
  $("app").classList.remove("drawer-open");
  $("scrim").hidden = true;
}

// ---------------------------------------------------------------- uploads
//
// Files go through the same PUT /api/file as note saves (the sync API): a new
// file is sent with If-None-Match: *, so an upload never replaces a file it
// hasn't seen; if the name is taken, "name 1.ext", "name 2.ext"… is tried, as
// Obsidian does. Replace file sends the open file's etag (If-Match), and the
// old bytes go to version history.

const splitExt = (name) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
};
const joinPath = (folder, name) => (folder ? `${folder}/${name}` : name);
const pad2 = (n) => String(n).padStart(2, "0");

/** "Pasted image 20261216014500.png", as Obsidian names pasted images. */
function pastedName(file) {
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  const ext = (file.type.split("/")[1] || "png").replace("jpeg", "jpg").replace(/\+.*$/, "");
  return `Pasted image ${stamp}.${ext}`;
}

/** Folder for attachments of a note, from Obsidian's "Default location for new attachments" values. */
function attachmentFolder(notePath) {
  const setting = (state.attachmentFolder || "/").trim();
  const here = notePath ? dirname(notePath) : "";
  if (setting === "/" || setting === "") return "";
  if (setting === "." || setting === "./") return here;
  if (setting.startsWith("./")) return joinPath(here, cleanPath(setting.slice(2)));
  return cleanPath(setting);
}

/** A file name that is safe in every device's file system. */
function safeName(name) {
  const cleaned = name.replace(/[\\/:*?"<>|#^[\]]/g, "-").replace(/^\.+/, "").trim();
  return cleaned || "file";
}

/** Uploads one file into `folder` under a free name. Returns its vault path. */
async function uploadFile(file, folder, name = file.name) {
  if (file.size > state.maxUploadBytes) throw new Error(`“${name}” is over ${Math.round(state.maxUploadBytes / 1_000_000)} MB`);
  const [stem, ext] = splitExt(safeName(name));
  for (let n = 0; n < 100; n++) {
    const path = joinPath(folder, `${stem}${n ? ` ${n}` : ""}${ext}`);
    if (state.byPath.has(path)) continue;
    try {
      let saved = path;
      await putFile(path, file, null, (to) => (saved = to));
      return saved;
    } catch (e) {
      if (e.status !== 412) throw e; // 412: the name was taken meanwhile; try the next one
    }
  }
  throw new Error(`no free name for “${name}” in ${folder || "the vault root"}`);
}

/** Uploads several files into one folder; returns the paths that made it. */
async function uploadAll(files, folder, { names } = {}) {
  const list = [...files];
  if (!list.length) return [];
  if (folder.split("/").some((p) => p.startsWith("."))) {
    toast("Folders starting with a dot aren't synced.");
    return [];
  }
  const done = [];
  for (const [i, file] of list.entries()) {
    status(list.length > 1 ? `Uploading ${i + 1} of ${list.length}…` : `Uploading ${file.name || "file"}…`);
    try {
      done.push(await uploadFile(file, folder, names?.[i] ?? file.name));
    } catch (e) {
      showError(e, "Couldn't upload");
    }
  }
  status("");
  if (done.length) toast(done.length === 1 ? `Uploaded ${done[0]}.` : `Uploaded ${done.length} files to ${folder || "the vault root"}.`);
  return done;
}

/** How a note links to a vault file: its name when that is unique, else its path. */
function embedFor(path) {
  const name = basename(path);
  const unique = state.files.filter((f) => basename(f.path) === name).length <= 1;
  const target = unique ? name : path;
  return `![[${/\.md$/i.test(target) ? target.slice(0, -3) : target}]]`;
}

/** Uploads files next to the open note (per the attachment setting) and embeds them at `pos`. */
async function attachToNote(files, pos, { pasted = false } = {}) {
  const o = state.open;
  if (!o || o.kind !== "text") return;
  const list = [...files];
  const names = list.map((f) => (pasted || !f.name || f.name === "image.png" ? pastedName(f) : f.name));
  const paths = await uploadAll(list, attachmentFolder(o.path), { names });
  if (!paths.length || state.open !== o) return;
  const at = Math.min(pos ?? view.state.selection.main.head, view.state.doc.length);
  // Each embed on its own line, so it never lands inside a heading or a word.
  const doc = view.state.doc;
  const before = at > 0 && doc.sliceString(at - 1, at) !== "\n" ? "\n" : "";
  const after = at < doc.length && doc.sliceString(at, at + 1) !== "\n" ? "\n" : "";
  const insert = before + paths.map(embedFor).join("\n") + after;
  view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length } });
  renderPreview();
}

function pickFiles(input) {
  return new Promise((resolve) => {
    input.value = "";
    input.onchange = () => resolve([...input.files]);
    input.click();
  });
}

async function uploadPicked() {
  const folder = state.open ? dirname(state.open.path) : "";
  const files = await pickFiles($("upload-input"));
  if (!files.length) return;
  const input = prompt(`Upload ${files.length === 1 ? `“${files[0].name}”` : `${files.length} files`} to folder (empty for the vault root):`, folder);
  if (input == null) return;
  const paths = await uploadAll(files, cleanPath(input));
  if (paths.length === 1) location.hash = linkHref(paths[0]);
}

async function replaceOpen() {
  const o = state.open;
  if (!o || o.kind !== "binary") return;
  const [file] = await pickFiles($("replace-input"));
  if (!file) return;
  if (file.size > state.maxUploadBytes) return toast(`“${file.name}” is over ${Math.round(state.maxUploadBytes / 1_000_000)} MB.`);
  const etag = state.byPath.get(o.path)?.etag;
  if (!confirm(`Replace “${o.path}” with “${file.name}”? The current file is kept in version history.`)) return;
  try {
    status("Uploading…");
    await putFile(o.path, file, etag);
    status("");
    toast("Replaced.");
    state.open = null;
    openPath(o.path);
  } catch (e) {
    status("");
    if (e.status === 412) toast("It changed on another device first. Refresh and try again.", 6000), refresh();
    else showError(e, "Couldn't replace");
  }
}

const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");

/** Folder that a drop on the file tree goes to: the folder row, a file's folder, or the root. */
function dropFolder(target) {
  const folder = target.closest("[data-folder]");
  if (folder) return { el: folder, path: folder.dataset.folder };
  const file = target.closest("[data-path]");
  if (file) return { el: file, path: dirname(file.dataset.path) };
  return { el: $("tree"), path: "" };
}

let dropEl = null;
function markDrop(el) {
  if (dropEl === el) return;
  dropEl?.classList.remove("drop-target");
  dropEl = el;
  el?.classList.add("drop-target");
}

$("tree").addEventListener("dragover", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
  markDrop(dropFolder(e.target).el);
});
$("tree").addEventListener("dragleave", (e) => {
  if (!$("tree").contains(e.relatedTarget)) markDrop(null);
});
$("tree").addEventListener("drop", async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  const { path } = dropFolder(e.target);
  markDrop(null);
  const paths = await uploadAll(e.dataTransfer.files, path);
  if (paths.length === 1 && !state.open) location.hash = linkHref(paths[0]);
});

// Into an open note: upload as attachments and embed them where they land.
$("content").addEventListener("dragover", (e) => {
  if (!hasFiles(e) || state.open?.kind !== "text") return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
  markDrop($("content"));
});
$("content").addEventListener("dragleave", (e) => {
  if (!$("content").contains(e.relatedTarget)) markDrop(null);
});
$("content").addEventListener("drop", (e) => {
  if (!hasFiles(e) || state.open?.kind !== "text") return;
  e.preventDefault();
  e.stopPropagation();
  markDrop(null);
  const pos = $("editor").contains(e.target) ? view.posAtCoords({ x: e.clientX, y: e.clientY }) : null;
  attachToNote(e.dataTransfer.files, pos);
}, true);
// Dropping a file anywhere else must not navigate away from the editor.
window.addEventListener("dragover", (e) => hasFiles(e) && e.preventDefault());
window.addEventListener("drop", (e) => hasFiles(e) && (e.preventDefault(), markDrop(null)));

$("editor").addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  if (!files.length || state.open?.kind !== "text") return;
  e.preventDefault();
  e.stopPropagation();
  attachToNote(files, null, { pasted: true });
}, true);

// ---------------------------------------------------------------- events

$("tree").addEventListener("click", (e) => {
  const folder = e.target.closest("[data-folder]");
  if (!folder) return;
  const key = folder.dataset.folder;
  if (state.collapsed.has(key)) state.collapsed.delete(key);
  else state.collapsed.add(key);
  localStorage.setItem("collapsed", JSON.stringify([...state.collapsed]));
  renderTree();
});
$("filter").addEventListener("input", renderTree);
$("filter").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    const first = $("tree").querySelector("a.file");
    if (first) location.hash = first.getAttribute("href");
  }
});
$("search-form").addEventListener("submit", (e) => {
  e.preventDefault();
  runSearch($("search").value);
});
$("results").addEventListener("click", () => closeDrawer());
$("tab-files").addEventListener("click", () => showTab("files"));
$("tab-search").addEventListener("click", () => showTab("search"));
$("new-note").addEventListener("click", () => newNote());
$("upload").addEventListener("click", () => uploadPicked());
$("refresh").addEventListener("click", () => {
  refresh({ quiet: false });
  if (location.hash === CHANGES_HASH) loadChanges();
});
$("menu").addEventListener("click", openDrawer);
$("scrim").addEventListener("click", closeDrawer);
for (const b of document.querySelectorAll(".modes button")) b.addEventListener("click", () => setMode(b.dataset.mode));

const closeMore = () => $("more").removeAttribute("open");
$("act-rename").addEventListener("click", () => (closeMore(), renameOpen()));
$("act-delete").addEventListener("click", () => (closeMore(), deleteOpen()));
$("act-history").addEventListener("click", () => (closeMore(), showHistory()));
$("act-reindex").addEventListener("click", () => (closeMore(), reindex()));
$("act-changes").addEventListener("click", () => {
  closeMore();
  if (location.hash === CHANGES_HASH) loadChanges();
  else location.hash = CHANGES_HASH;
});
$("changes-filters").addEventListener("submit", (e) => (e.preventDefault(), loadChanges()));
$("changes-source").addEventListener("change", () => loadChanges());
$("changes-op").addEventListener("change", () => loadChanges());
let changesTimer;
$("changes-where").addEventListener("input", () => {
  clearTimeout(changesTimer);
  changesTimer = setTimeout(() => loadChanges(), 400);
});
$("changes-more").addEventListener("click", () => loadChanges(true));
$("changes-list").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-history]");
  if (!b) return;
  const path = b.dataset.path;
  // An existing note opens underneath, so "Restore" can put the old text back into it.
  if (state.byPath.has(path)) location.hash = linkHref(path);
  showHistory(path, b.dataset.history);
});
$("act-upload").addEventListener("click", () => (closeMore(), uploadPicked()));
$("act-replace").addEventListener("click", () => (closeMore(), replaceOpen()));
$("act-download").addEventListener("click", () => {
  closeMore();
  if (!state.open) return;
  const a = Object.assign(document.createElement("a"), { href: fileUrl(state.open.path), download: basename(state.open.path) });
  a.click();
});
document.addEventListener("click", (e) => {
  if (!$("more").contains(e.target)) closeMore();
});
$("versions").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-id]");
  if (b) pickVersion(b.dataset.id);
});
$("version-restore").addEventListener("click", restoreVersion);

// Links, tags and checkboxes in the preview.
$("preview").addEventListener("click", (e) => {
  const zoom = e.target.closest("[data-zoom]");
  if (zoom) return zoomCanvas(Number(zoom.dataset.zoom));
  const tab = e.target.closest("[data-base-view]");
  if (tab && state.open) {
    state.baseView.set(state.open.path, Number(tab.dataset.baseView));
    return renderPreview();
  }
  const box = e.target.closest("input[data-task]");
  if (box && /\.md$/i.test(state.open?.path ?? "")) {
    const next = toggleTask(docText(), Number(box.dataset.task));
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } });
    renderPreview();
    return;
  }
  const a = e.target.closest("a");
  if (!a) return;
  if (a.dataset.create) {
    e.preventDefault();
    newNote(a.dataset.create);
  } else if (a.dataset.tag) {
    e.preventDefault();
    showTab("search");
    $("search").value = `#${a.dataset.tag}`;
    runSearch($("search").value);
    if (narrow.matches) openDrawer();
  } else if (a.dataset.path && a.dataset.path === state.open?.path && a.dataset.heading) {
    e.preventDefault();
    scrollToHeading(a.dataset.heading);
  }
});

window.addEventListener("hashchange", () => routeTo());
window.addEventListener("beforeunload", (e) => {
  if (state.dirty) {
    saveDraft();
    saveNow();
    e.preventDefault();
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    if (state.dirty) saveNow();
  } else refresh();
});
document.addEventListener("keydown", (e) => {
  if (e.altKey && e.key.toLowerCase() === "n") {
    e.preventDefault();
    newNote();
  } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "f") {
    e.preventDefault();
    showTab("search");
  } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "o") {
    e.preventDefault();
    showTab("files");
    if (narrow.matches) openDrawer();
  } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "e") {
    e.preventDefault();
    setMode(state.mode === "preview" ? "edit" : "preview");
  }
});
narrow.addEventListener("change", () => setMode(state.mode));
setInterval(() => document.visibilityState === "visible" && refresh(), POLL_MS);

// ---------------------------------------------------------------- start

(async () => {
  setMode(state.mode);
  try {
    const config = await api("GET", "/api/config");
    if (config.attachmentFolder) state.attachmentFolder = config.attachmentFolder;
    if (config.maxUploadBytes) state.maxUploadBytes = config.maxUploadBytes;
    if (config.vault) {
      $("vault-name").textContent = config.vault;
      document.title = config.vault;
    }
  } catch {
    /* the name is cosmetic */
  }
  try {
    await loadManifest();
  } catch (e) {
    showError(e, "Couldn't load the vault");
    return;
  }
  if (location.hash === CHANGES_HASH) return routeTo();
  const { path, heading } = routePath();
  if (path) openPath(path, heading);
  else showEmpty();
})();
