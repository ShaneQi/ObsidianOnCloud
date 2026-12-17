// The companion Worker's log page (GET /), behind Access like /mcp. One
// HTML page with its script inline; it reads GET /api/logs, which takes the
// same filters as the list_companion_logs tool (op, path, failed, since,
// until, before, limit).
//
// Back-to-back rows with the same op (a run of reads, of writes, ...) show as
// one group, collapsed, that opens to list them. A run of one stays a plain
// row. Groups carry on across "Show older", and a filter on one op shows the
// rows flat, since every row would be in one group.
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
  li.failed > .top .op { color: var(--bad); }
  li.group { padding: 0; }
  details > summary { list-style: none; cursor: pointer; padding: 10px 0; }
  details > summary::-webkit-details-marker { display: none; }
  .caret { display: inline-block; width: 12px; color: var(--muted); font-size: 11px; }
  .caret::before { content: "▶"; }
  details[open] > summary .caret::before { content: "▼"; }
  .count { font-weight: 600; }
  .bad { color: var(--bad); font-size: 13px; }
  li.group.failed > details > summary .op { color: var(--bad); }
  details > ul { margin: 0 0 8px 20px; border-left: 2px solid var(--line); padding-left: 12px; }
  details > ul > li:first-child { border-top: none; }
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

// The plural for a group's count: "3 reads", "2 writes".
const PLURAL = { start: "starts", list: "work lists", move: "moves", rename: "renames", orphan: "orphans", read: "reads", write: "writes" };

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

// "Dec 17, 3:17 AM – 3:21 AM", oldest first; the date once when both share it.
function span(newest, oldest) {
  const a = new Date(oldest), b = new Date(newest);
  const time = (d) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const day = (d) => d.toLocaleDateString([], { month: "short", day: "numeric" });
  if (a.getTime() === b.getTime()) return a.toLocaleString();
  if (a.toDateString() === b.toDateString()) return day(a) + ", " + time(a) + " – " + time(b);
  return day(a) + ", " + time(a) + " – " + day(b) + ", " + time(b);
}

// A run of rows with one op: a plain row for one, a collapsed group for more.
function renderRun(run, open) {
  if (run.logs.length === 1) return render(run.logs[0]);
  const failed = run.logs.filter((l) => l.error).length;
  const li = el("li", "group" + (failed ? " failed" : ""));
  const details = el("details");
  details.open = open;
  const summary = el("summary", "top");
  summary.append(el("span", "caret"), el("span", "op", run.op));
  summary.append(el("span", "count", run.logs.length + " " + (PLURAL[run.op] ?? run.op)));
  if (failed) summary.append(el("span", "bad", failed + " failed"));
  summary.append(el("span", "when", span(run.logs[0].at, run.logs.at(-1).at)));
  const list = el("ul");
  for (const l of run.logs) list.append(render(l));
  details.append(summary, list);
  li.append(details);
  return li;
}

let runs = [];

// Adds rows (newest first) after those shown. A row with the same op as the
// last run joins it, unless one op is filtered, when every row stands alone.
function append(logs, grouped) {
  for (const l of logs) {
    const last = runs.at(-1);
    if (grouped && last && last.op === l.op) {
      last.logs.push(l);
      const open = last.node.querySelector("details")?.open ?? false;
      const node = renderRun(last, open);
      last.node.replaceWith(node);
      last.node = node;
    } else {
      const run = { op: l.op, logs: [l] };
      run.node = renderRun(run, false);
      rows.append(run.node);
      runs.push(run);
    }
  }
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
    if (reset) {
      rows.replaceChildren();
      runs = [];
    }
    append(body.logs, !q.get("op"));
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
