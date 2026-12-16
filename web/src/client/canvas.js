// Read view of an Obsidian canvas (.canvas, the JSON Canvas format): cards at
// their positions, groups behind them, and edges with arrows and labels.
// Editing stays in the text editor (Edit view), where the file is JSON.
//
// ctx: { renderText(markdown) -> html, resolve, fileUrl, linkHref, escapeHtml }
const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const PRESET = { 1: "#e93147", 2: "#ec7500", 3: "#e0ac00", 4: "#08b94e", 5: "#00bfbc", 6: "#a882ff" };
const color = (c) => (c == null ? null : PRESET[c] ?? (/^#[0-9a-f]{3,8}$/i.test(c) ? c : null));
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

export function parseCanvas(text) {
  const data = JSON.parse(text || "{}");
  const nodes = (Array.isArray(data.nodes) ? data.nodes : []).filter((n) => n && typeof n === "object" && n.id != null);
  const edges = (Array.isArray(data.edges) ? data.edges : []).filter((e) => e && e.fromNode != null && e.toNode != null);
  return { nodes, edges };
}

function anchor(n, side) {
  const x = num(n.x), y = num(n.y), w = num(n.width, 250), h = num(n.height, 60);
  switch (side) {
    case "top": return [x + w / 2, y];
    case "bottom": return [x + w / 2, y + h];
    case "left": return [x, y + h / 2];
    case "right": return [x + w, y + h / 2];
    default: return null;
  }
}

/** The side of `a` facing `b`, when an edge doesn't say. */
function facing(a, b) {
  const dx = num(b.x) + num(b.width) / 2 - (num(a.x) + num(a.width) / 2);
  const dy = num(b.y) + num(b.height) / 2 - (num(a.y) + num(a.height) / 2);
  return Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "bottom" : "top";
}

const OUT = { top: [0, -1], bottom: [0, 1], left: [-1, 0], right: [1, 0] };

export function renderCanvas(text, ctx) {
  const esc = ctx.escapeHtml;
  let canvas;
  try {
    canvas = parseCanvas(text);
  } catch (e) {
    return `<p class="muted">This canvas isn't valid JSON (${esc(e.message)}). Fix it in Edit view.</p>`;
  }
  const { nodes, edges } = canvas;
  if (!nodes.length) return `<p class="muted">This canvas is empty.</p>`;
  const PAD = 40;
  const minX = Math.min(...nodes.map((n) => num(n.x))) - PAD;
  const minY = Math.min(...nodes.map((n) => num(n.y))) - PAD;
  const maxX = Math.max(...nodes.map((n) => num(n.x) + num(n.width, 250))) + PAD;
  const maxY = Math.max(...nodes.map((n) => num(n.y) + num(n.height, 60))) + PAD;
  const W = maxX - minX;
  const H = maxY - minY;
  const byId = new Map(nodes.map((n) => [String(n.id), n]));

  const box = (n) =>
    `left:${num(n.x) - minX}px;top:${num(n.y) - minY}px;width:${num(n.width, 250)}px;height:${num(n.height, 60)}px;` +
    (color(n.color) ? `--card:${color(n.color)};` : "");

  const card = (n) => {
    const cls = `canvas-node canvas-${esc(String(n.type))}${color(n.color) ? " colored" : ""}`;
    if (n.type === "group") {
      return `<div class="${cls}" style="${box(n)}">${n.label ? `<div class="canvas-group-label">${esc(String(n.label))}</div>` : ""}</div>`;
    }
    let inner;
    if (n.type === "text") {
      inner = ctx.renderText(String(n.text ?? ""));
    } else if (n.type === "file") {
      const path = ctx.resolve(String(n.file ?? "")) ?? null;
      const name = String(n.file ?? "").split("/").pop().replace(/\.md$/i, "");
      if (path && IMAGE.test(path)) inner = `<img src="${esc(ctx.fileUrl(path))}" alt="${esc(name)}">`;
      else if (path) {
        const sub = n.subpath ? String(n.subpath) : "";
        inner = `<a class="internal canvas-file-title" href="${esc(ctx.linkHref(path, sub.replace(/^#/, "") || null))}" data-path="${esc(path)}">${esc(name)}${esc(sub)}</a><div class="muted small">${esc(path)}</div>`;
      } else inner = `<span class="internal unresolved">${esc(name)}</span><div class="muted small">missing file</div>`;
    } else if (n.type === "link") {
      const url = String(n.url ?? "");
      inner = /^https?:/i.test(url) ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>` : esc(url);
    } else inner = `<span class="muted">${esc(String(n.type))} card</span>`;
    return `<div class="${cls}" style="${box(n)}"><div class="canvas-card-body">${inner}</div></div>`;
  };

  const lines = [];
  const labels = [];
  const markers = new Map(); // stroke colour -> marker id (an arrowhead takes its edge's colour)
  const marker = (stroke) => {
    if (!markers.has(stroke)) markers.set(stroke, `canvas-arrow-${markers.size}`);
    return markers.get(stroke);
  };
  for (const e of edges) {
    const a = byId.get(String(e.fromNode));
    const b = byId.get(String(e.toNode));
    if (!a || !b) continue;
    const fs = OUT[e.fromSide] ? e.fromSide : facing(a, b);
    const ts = OUT[e.toSide] ? e.toSide : facing(b, a);
    const [x1, y1] = anchor(a, fs);
    const [x2, y2] = anchor(b, ts);
    const p1 = [x1 - minX, y1 - minY];
    const p2 = [x2 - minX, y2 - minY];
    const bend = Math.max(40, Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / 3);
    const c1 = [p1[0] + OUT[fs][0] * bend, p1[1] + OUT[fs][1] * bend];
    const c2 = [p2[0] + OUT[ts][0] * bend, p2[1] + OUT[ts][1] * bend];
    const stroke = color(e.color) ?? "var(--muted)";
    const end = (e.toEnd ?? "arrow") === "arrow" ? ` marker-end="url(#${marker(stroke)})"` : "";
    const start = e.fromEnd === "arrow" ? ` marker-start="url(#${marker(stroke)})"` : "";
    lines.push(`<path d="M${p1} C${c1} ${c2} ${p2}" fill="none" stroke="${esc(stroke)}" stroke-width="2"${start}${end}/>`);
    if (e.label) {
      const mx = (p1[0] + 3 * c1[0] + 3 * c2[0] + p2[0]) / 8;
      const my = (p1[1] + 3 * c1[1] + 3 * c2[1] + p2[1]) / 8;
      labels.push(`<div class="canvas-edge-label" style="left:${mx}px;top:${my}px">${esc(String(e.label))}</div>`);
    }
  }

  const groups = nodes.filter((n) => n.type === "group");
  const others = nodes.filter((n) => n.type !== "group");
  const svg =
    `<svg class="canvas-edges" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
    `<defs>${[...markers]
      .map(
        ([stroke, id]) =>
          `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">` +
          `<path d="M0,0 L10,5 L0,10 z" fill="${esc(stroke)}"/></marker>`,
      )
      .join("")}</defs>${lines.join("")}</svg>`;
  return (
    `<div class="canvas-toolbar"><button type="button" data-zoom="-1" title="Zoom out">−</button>` +
    `<button type="button" data-zoom="0" title="Fit">Fit</button><button type="button" data-zoom="1" title="Zoom in">+</button>` +
    `<span class="muted small">${nodes.length} cards, ${edges.length} connections · edit the JSON in Edit view</span></div>` +
    `<div class="canvas-scroll"><div class="canvas-board" data-w="${W}" data-h="${H}" style="width:${W}px;height:${H}px">` +
    groups.map(card).join("") + svg + others.map(card).join("") + labels.join("") +
    `</div></div>`
  );
}
