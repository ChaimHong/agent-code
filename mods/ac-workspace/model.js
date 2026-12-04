// What the workspace editor shows, apart from drawing it: where the tab works, the
// diff of a hunk, and how it reads side by side. Herdr opens no host call here.
import { spaces, panes, focused } from "herdr";

export const UNCOMMITTED = "*";

/** The folder and machine the active tab works in (its focused terminal's cwd), as
 *  ac-changes and ac-git-graph read them, so all three agree on the repository. */
export function location(folder = null) {
  if (folder) return { cwd: folder, on: null };
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
export const placeKey = (p) => JSON.stringify([p.on ?? null, p.cwd ?? null]);

/** A file tab whose text is cached but whose editor was released when we switched away
 *  needs its editor rebuilt on return. loadFile() only runs when text is null, so without
 *  this the tab sits at "Reading the file…" forever. Previews hold no editable text. */
export const needsEditor = (tab) => Boolean(tab && tab.kind === "file" && tab.text !== null && !tab.state && !tab.preview);

// Git's own words, without its hints (ac-git-graph's gitError).
export function gitError(result) {
  const lines = (result.stderr || result.stdout || "").split("\n").map((l) => l.trimEnd()).filter((l) => l && !l.startsWith("hint:"));
  return lines.slice(-6).join("\n") || `git exited with ${result.code}`;
}

const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

/** Columns a line takes, counting a wide glyph as two. */
export function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) if (glyph.length === 1) columns++;
  return columns;
}

// Text draws a tab as nothing: pad each to the next 4-column stop.
export const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

/** Numbers each diff line once (`-` the old side, `+` and context the new), so a frame
 *  only draws the rows on screen. */
export function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((raw) => {
    const line = raw.length > 4000 ? raw.slice(0, 4000) + "…" : raw;
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: untab(line.slice(1)) || " " };
    if (kind === "+") return { kind, number: next++, text: untab(line.slice(1)) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: untab(line.slice(1)) || " " }; }
    return { kind: "", text: line };
  });
}

/** A hunk's removed lines sit directly above the added ones, so pairing them in order
 *  reads as the edit: the first `-` faces the first `+`, and a run of either alone
 *  leaves the other side blank instead of shifting. */
export function sideBySide(rows) {
  const out = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    if (row.kind !== "-" && row.kind !== "+") {
      out.push(row.kind === " " ? { kind: "pair", left: row, right: row } : row);
      i++;
      continue;
    }
    const removed = [], added = [];
    while (i < rows.length && rows[i].kind === "-") removed.push(rows[i++]);
    while (i < rows.length && rows[i].kind === "+") added.push(rows[i++]);
    for (let n = 0; n < Math.max(removed.length, added.length); n++) out.push({ kind: "pair", left: removed[n] ?? null, right: added[n] ?? null });
  }
  return out;
}

/** A diff's text as the unified rows and the aligned ones, in one pass: the aligned
 *  rows are built once, not on every frame's list slice. */
export function readDiff(text) {
  const all = text.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
  const rows = first < 0 ? [] : diffRows(all.slice(first, first + 3000));
  return { rows, pairs: sideBySide(rows) };
}
