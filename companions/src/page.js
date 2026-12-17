// The companion Worker's log page (GET /), behind Access like /mcp. One
// HTML page with its script inline; it reads GET /api/logs, which takes the
// same filters as the list_companion_logs tool (op, path, failed, since,
// until, before, limit).
import { OPS, RETENTION_DAYS } from "./log.js";

export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Companion log</title>
<style>
  :root { color-scheme: light dark; --muted: #6b7280; --line: #e5e7eb; --bad: #b91c1c; --chip: #f3f4f6; }
  @media (prefers-color-scheme: dark) { :root { --muted: #9ca3af; --line: #374151; --bad: #f87171; --chip: #1f2937; } }
  body { font: 15px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0 auto; max-width: 980px; padding: 16px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  p.sub { color: var(--muted); margin: 0 0 16px; }
  form { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
  input, select, button { font: inherit; padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; background: transparent; color: inherit; }
  input[type=search] { flex: 1 1 200px; }
  label.check { display: flex; gap: 4px; align-items: center; }
  ul { list-style: none; padding: 0; margin: 0; }
  li { border-top: 1px solid var(--line); padding: 10px 0; }
  .top { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
  .op { font-size: 12px; padding: 1px 8px; border-radius: 10px; background: var(--chip); }
  .when { color: var(--muted); font-size: 13px; margin-left: auto; }
  .path { word-break: break-all; }
  .detail { color: var(--muted); font-size: 14px; }
  .error { color: var(--bad); font-size: 14px; }
  li.failed .op { color: var(--bad); }
  #more { margin: 12px 0; }
  #status { color: var(--muted); }
</style>
</head>
<body>
<h1>Companion log</h1>
<p class="sub">What the companion Worker did, newest first. Kept ${RETENTION_DAYS} days.</p>
<form id="filters">
  <select name="op"><option value="">All operations</option>${OPS.map((o) => `<option>${o}</option>`).join("")}</select>
  <input type="search" name="path" placeholder="File or note contains…">
  <label class="check"><input type="checkbox" name="failed" value="1"> Failed only</label>
  <button>Show</button>
</form>
<ul id="rows"></ul>
<p id="status"></p>
<button id="more" hidden>Show older</button>
<script>
const rows = document.getElementById("rows");
const status = document.getElementById("status");
const more = document.getElementById("more");
const form = document.getElementById("filters");
let next = null;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function render(l) {
  const li = el("li", l.error ? "failed" : "");
  const top = el("div", "top");
  top.append(el("span", "op", l.op));
  const where = l.note ?? l.file;
  if (where) top.append(el("span", "path", where + (l.to ? " → " + l.to : "")));
  top.append(el("span", "when", new Date(l.at).toLocaleString()));
  li.append(top);
  if (l.file && l.note && l.op !== "move") li.append(el("div", "detail", "for " + l.file));
  if (l.detail) li.append(el("div", "detail", l.detail));
  if (l.error) li.append(el("div", "error", l.error));
  return li;
}

async function load(reset) {
  const q = new URLSearchParams();
  for (const [k, v] of new FormData(form)) if (v) q.set(k, v);
  if (!reset && next) q.set("before", next);
  status.textContent = "Loading…";
  more.hidden = true;
  try {
    const res = await fetch("/api/logs?" + q);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || res.statusText);
    if (reset) rows.replaceChildren();
    for (const l of body.logs) rows.append(render(l));
    next = body.more ? body.next : null;
    more.hidden = !next;
    status.textContent = rows.children.length ? "" : "Nothing logged yet.";
  } catch (e) {
    status.textContent = "Couldn't load the log: " + e.message;
  }
}

form.addEventListener("submit", (e) => { e.preventDefault(); load(true); });
more.addEventListener("click", () => load(false));
load(true);
</script>
</body>
</html>
`;
