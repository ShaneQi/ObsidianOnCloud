// Line-based merging of text notes, copied from the ObsidianVaultSync plugin
// (src/merge.ts, TypeScript types removed) so a web save merges exactly like a
// device sync. Keep the two in step.
//
// merge3: base, local and remote versions (the Git way, via node-diff3).
// - Lines changed on one side only are taken from that side.
// - The same change on both sides counts once.
// - Both sides inserting different lines at the same spot (two appends to the
//   end of a note, the common case with Claude) keeps both, local first, with
//   no markers: nothing was edited, only added.
// - Edits to neighbouring lines (diff3 sees them as one region) are merged
//   line by line when neither side added or removed lines there, so two
//   properties edited on two devices merge.
// - One side editing lines while the other only adds lines right before or
//   after them keeps the edit and the added lines.
// - Both sides changing the same lines differently is a conflict: both
//   versions stay in the note between labelled markers, and `conflicts`
//   counts them.
// merge2: no base (a first sync where both sides have a different file):
// common lines once. Where only one side has lines (the other has none, or
// only blank lines), they are kept with no markers: with no base we can't tell
// an addition from a deletion, and keeping them loses nothing. A run where
// both sides have different text is a conflict.
import { diff3Merge, diffComm } from "node-diff3";

const split = (s) => s.split("\n");

function conflictBlock(a, b, labels) {
  return [`<<<<<<< ${labels.local}`, ...a, "=======", ...b, `>>>>>>> ${labels.remote}`];
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

const startsWith = (x, p) => x.length >= p.length && p.every((v, i) => x[i] === v);
const endsWith = (x, p) => x.length >= p.length && p.every((v, i) => x[x.length - p.length + i] === v);

/**
 * One side only added lines before or after the region's original lines, and
 * the other edited them: keep the edit plus the added lines. (An edit to the
 * last line while Claude appends below it.)
 */
function editPlusAdd(a, o, b) {
  if (o.length === 0) return null;
  for (const [edit, add] of [[a, b], [b, a]]) {
    if (add.length > o.length && startsWith(add, o)) return [...edit, ...add.slice(o.length)];
    if (add.length > o.length && endsWith(add, o)) return [...add.slice(0, add.length - o.length), ...edit];
  }
  return null;
}

/** Line-for-line merge of a region where all three have the same line count; null if any line clashes. */
function lineByLine(a, o, b) {
  if (a.length !== o.length || b.length !== o.length) return null;
  const out = [];
  for (let i = 0; i < o.length; i++) {
    if (a[i] === b[i] || b[i] === o[i]) out.push(a[i]);
    else if (a[i] === o[i]) out.push(b[i]);
    else return null;
  }
  return out;
}

export function merge3(local, base, remote, labels) {
  if (local === remote) return { text: local, conflicts: 0 };
  if (local === base) return { text: remote, conflicts: 0 };
  if (remote === base) return { text: local, conflicts: 0 };
  const out = [];
  let conflicts = 0;
  for (const region of diff3Merge(split(local), split(base), split(remote), { excludeFalseConflicts: true })) {
    if (region.ok) {
      out.push(...region.ok);
      continue;
    }
    const { a, o, b } = region.conflict;
    if (same(a, b)) out.push(...a);
    else if (o.length === 0 || (o.length === 1 && o[0] === "")) {
      // Pure insertions at one spot (o = [""] is the empty last line after a trailing newline).
      const tail = o.length === 1 && a.at(-1) === "" && b.at(-1) === "";
      out.push(...(tail ? [...a.slice(0, -1), ...b] : [...a, ...b]));
    } else {
      const lines = lineByLine(a, o, b) ?? editPlusAdd(a, o, b);
      if (lines) out.push(...lines);
      else {
        out.push(...conflictBlock(a, b, labels));
        conflicts++;
      }
    }
  }
  return { text: out.join("\n"), conflicts };
}

export function merge2(local, remote, labels) {
  if (local === remote) return { text: local, conflicts: 0 };
  const out = [];
  let conflicts = 0;
  const blank = (xs) => xs.every((x) => x.trim() === "");
  for (const part of diffComm(split(local), split(remote))) {
    if (part.common) out.push(...part.common);
    else if (blank(part.buffer1)) out.push(...part.buffer2);
    else if (blank(part.buffer2)) out.push(...part.buffer1);
    else {
      out.push(...conflictBlock(part.buffer1, part.buffer2, labels));
      conflicts++;
    }
  }
  return { text: out.join("\n"), conflicts };
}
