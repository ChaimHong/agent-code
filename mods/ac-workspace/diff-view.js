import { div, image } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, v_virtual_list } from "gpui-base";
import { settings } from "herdr";
import { tokenize, familyOf, markdownRow, isMarkdownPath, diffMapBars } from "./model.js";
import * as search from "./search.js";

export const DIFF_ROW = 19;
export const DIFF_DEFAULT = 0.5;
export const DIFF_MIN = 0.18;
export const DIFF_MAX = 0.82;
export const DIFF_SPLIT_MIN_WIDTH = 760;
export const DIFF_MAP_WIDTH = 12;

const zoomOf = () => Number(settings()?.zoom) || 1;
const editorFontFamily = () => (settings().font_ligatures === false ? "Menlo" : (settings().font_family ?? "JetBrains Mono"));

// Detect light vs. dark theme background so syntax tokens use VS Code Light+ or Dark+ hex colors.
const isLightTheme = (t) => {
  const hex = String(t?.background ?? "").replace(/^#/, "");
  if (hex.length < 6) return false;
  const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
  return Number.isFinite(r + g + b) && (r * 299 + g * 587 + b * 114) / 1000 > 128;
};

// VS Code Dark+ / Light+ syntax palette mapped onto gpui-kit EditorState's supported semantic keys.
export const vscodeSyntaxPalette = (t) => (isLightTheme(t) ? {
  keyword: "#af00db", string: "#a31515", comment: "#008000", function: "#795e26",
  type: "#267f99", number: "#098658", constant: "#0070c1", boolean: "#0000ff",
  variable: "#001080", operator: "#000000", punctuation: "#3b3b3b", "string.escape": "#ee0000",
  heading: "#800000", strong: "#0000ff", emphasis: "#000000", code: "#800000",
  quote: "#008000", list: "#0451a5", link: "#006ab1",
} : {
  keyword: "#c586c0", string: "#ce9178", comment: "#6a9955", function: "#dcdcaa",
  type: "#4ec9b0", number: "#b5cea8", constant: "#4fc1ff", boolean: "#569cd6",
  variable: "#9cdcfe", operator: "#d4d4d4", punctuation: "#cccccc", "string.escape": "#d7ba7d",
  heading: "#569cd6", strong: "#569cd6", emphasis: "#d4d4d4", code: "#ce9178",
  quote: "#6a9955", list: "#6796e6", link: "#3794ff",
});

// Token colors for a diff row, resolved once per theme using the same VS Code-inspired palette
// as the file editor so diffs and files share a consistent visual language.
function syntaxColors(ws, t) {
  if (ws.syntaxCache?.theme === t) return ws.syntaxCache.colors;
  const colors = vscodeSyntaxPalette(t);
  ws.syntaxCache = { theme: t, colors };
  return colors;
}

// One line's code as spans on a single row. `tokenize` splits a line on its own, so a token
// never crosses rows and the spans joined are exactly the original text. Drawing the spans as
// children of one h_flex (not a v_flex, not a list of rows) keeps a token beside the next one:
// stacking them is what made every token land on its own line over the gutter.
export function codeSpans(ws, line, family, t, selRange = null, matchRanges = null) {
  const spans = line.tokens ??= tokenize(line.text, family);
  const colors = syntaxColors(ws, t);
  const hasMatches = Boolean(matchRanges?.length);
  if (!selRange && !hasMatches) {
    return h_flex().flex_none().children(spans.map((s) =>
      div().flex_none().when(Boolean(colors[s.kind] ?? null), (e) => e.text_color(colors[s.kind])).child(s.text)));
  }
  const selBg = t.accent + "45";
  const matchBg = t.accent + "26";
  const children = [];
  let pos = 0;
  for (const s of spans) {
    const end = pos + s.text.length;
    const color = colors[s.kind] ?? null;
    const pts = [pos, end];
    if (selRange) {
      if (selRange.from > pos && selRange.from < end) pts.push(selRange.from);
      if (selRange.to > pos && selRange.to < end) pts.push(selRange.to);
    }
    if (hasMatches) {
      for (const m of matchRanges) {
        if (m.end <= pos || m.start >= end) continue;
        if (m.start > pos && m.start < end) pts.push(m.start);
        if (m.end > pos && m.end < end) pts.push(m.end);
      }
    }
    pts.sort((a, b) => a - b);
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      if (a >= b) continue;
      const text = s.text.slice(a - pos, b - pos);
      if (!text) continue;
      const isSel = Boolean(selRange && a >= selRange.from && b <= selRange.to);
      const isMatch = !isSel && hasMatches && matchRanges.some((m) => a >= m.start && b <= m.end);
      children.push(div().flex_none()
        .when(Boolean(color), (e) => e.text_color(color))
        .when(isSel, (e) => e.bg(selBg))
        .when(isMatch, (e) => e.bg(matchBg))
        .child(text));
    }
    pos = end;
  }
  if (!children.length && selRange && selRange.from <= 0 && selRange.to >= 0) {
    children.push(div().flex_none().w(6).h(DIFF_ROW).bg(selBg));
  }
  return h_flex().flex_none().children(children);
}

/** Whether side-by-side split diff is active for the given tab. */
export function diffSplitEnabled(ws, tab = ws.tab()) {
  if ((ws.editorWidth ?? 600) < DIFF_SPLIT_MIN_WIDTH) return false;
  // Brand-new files ("A") have nothing on the left, so default them to unified unless toggled.
  const want = tab?.status === "A" ? (tab.split ?? false) : ws.split;
  return Boolean(want);
}

function diffLineAt(ws, tab, rowIdx, side) {
  if (diffSplitEnabled(ws, tab)) {
    const r = tab.pairs?.[rowIdx];
    return !r || r.kind === "@" ? null : (side === "left" ? r.left : r.right) ?? null;
  }
  const r = tab.rows?.[rowIdx];
  return !r || r.kind === "@" ? null : r;
}

function colAtX(text, localX, codeOffsetX, shift, charW, size = charW / 0.6) {
  const x = Math.max(0, localX - codeOffsetX + shift);
  let acc = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i), step = cp > 0xffff ? 2 : 1;
    const wide = (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf)
      || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xfe10 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6);
    const w = wide ? size : charW;
    if (x < acc + w * 0.5) return i;
    acc += w;
    i += step;
  }
  return text.length;
}

function wordBounds(text, col) {
  const isWord = (ch) => /[\w\p{L}\p{N}]/u.test(ch);
  let a = Math.min(col, text.length), b = a;
  if (a > 0 && (a === text.length || !isWord(text[a])) && isWord(text[a - 1])) a--;
  if (!isWord(text[a] ?? "")) return [col, col];
  b = a + 1;
  while (a > 0 && isWord(text[a - 1])) a--;
  while (b < text.length && isWord(text[b])) b++;
  return [a, b];
}

function normalizeSel(sel) {
  const { anchor, focus } = sel;
  const forward = anchor.row < focus.row || (anchor.row === focus.row && anchor.col <= focus.col);
  return { side: sel.side, start: forward ? anchor : focus, end: forward ? focus : anchor };
}

function selRangeForRow(tab, rowIdx, side, textLen) {
  const sel = tab.sel;
  if (!sel || sel.side !== side) return null;
  const { start, end } = normalizeSel(sel);
  if (start.row === end.row && start.col === end.col) return null;
  if (rowIdx < start.row || rowIdx > end.row) return null;
  const from = rowIdx === start.row ? Math.min(start.col, textLen) : 0;
  const to = rowIdx === end.row ? Math.min(end.col, textLen) : textLen;
  return from <= to ? { from, to } : null;
}

function selectedDiffQuery(ws, tab) {
  if (!tab?.sel) return null;
  const { side, start, end } = normalizeSel(tab.sel);
  if (start.row !== end.row || start.col >= end.col) return null;
  const line = diffLineAt(ws, tab, start.row, side);
  if (!line) return null;
  const text = (line.text ?? "").slice(start.col, end.col);
  return text.trim() ? text : null;
}

function diffHit(ws, tab, e, splitX, gw, hxL, hxR, charW, size, panel, forcedSide = null) {
  const local = e.local_position ?? (e.bounds
    ? { x: e.position.x - e.bounds.x, y: e.position.y - e.bounds.y } : null);
  if (!local) return null;
  const split = diffSplitEnabled(ws, tab);
  const list = split ? tab.pairs : tab.rows;
  if (!list?.length) return null;
  const lx = (e.bounds?.width > 0 && panel > 0) ? (local.x / e.bounds.width) * panel : (local.x / zoomOf());
  let ly = local.y / zoomOf(), scrollY = 0;
  try {
    const offY = Math.abs(ws.diffScroll.offset()?.y ?? 0);
    const contentH = ws.diffScroll.content_size()?.height ?? 0;
    const viewH = ws.diffScroll.viewport_size()?.height ?? 0;
    const scale = contentH > 0 ? (list.length * DIFF_ROW) / contentH : (1 / zoomOf());
    scrollY = offY * scale;
    if (e.bounds?.height > 0 && viewH > 0) ly = (local.y / e.bounds.height) * (viewH * scale);
  } catch {}
  const rowIdx = Math.max(0, Math.min(list.length - 1, Math.floor((ly + scrollY) / DIFF_ROW)));
  const side = forcedSide ?? (split ? (lx >= splitX ? "right" : "left") : "unified");
  const line = diffLineAt(ws, tab, rowIdx, side);
  const text = line?.text ?? "";
  const cellX = side === "right" ? lx - splitX : lx;
  const codeOffsetX = split ? (4 + gw + 8) : (gw + 8);
  const shift = side === "right" ? hxR : hxL;
  const col = colAtX(text, cellX, codeOffsetX, shift, charW, size);
  return { rowIdx, side, text, col };
}

/** Copy the active diff tab's text selection to the clipboard, returning whether any text was copied. */
export function copyDiffSelection(ws, cx) {
  const tab = ws.tab();
  if (!tab || tab.kind !== "diff" || !tab.sel) return false;
  const { side, start, end } = normalizeSel(tab.sel);
  if (start.row === end.row && start.col === end.col) return false;
  const lines = [];
  for (let r = start.row; r <= end.row; r++) {
    const line = diffLineAt(ws, tab, r, side);
    if (!line) continue;
    const text = line.text ?? "";
    const from = r === start.row ? Math.min(start.col, text.length) : 0;
    const to = r === end.row ? Math.min(end.col, text.length) : text.length;
    lines.push(text.slice(from, to));
  }
  if (!lines.length) return false;
  cx.write_to_clipboard(lines.join("\n"));
  return true;
}

/** Select all lines on the active side of the current diff tab. */
export function selectAllDiff(ws, cx) {
  const tab = ws.tab();
  if (!tab || tab.kind !== "diff") return false;
  const split = diffSplitEnabled(ws, tab);
  const list = split ? tab.pairs : tab.rows;
  if (!list?.length) return false;
  const side = split ? (tab.sel?.side === "left" ? "left" : "right") : "unified";
  let first = -1, last = -1, lastLen = 0;
  for (let i = 0; i < list.length; i++) {
    const line = diffLineAt(ws, tab, i, side);
    if (!line) continue;
    if (first < 0) first = i;
    last = i;
    lastLen = (line.text ?? "").length;
  }
  if (first < 0) return false;
  tab.sel = { side, anchor: { row: first, col: 0 }, focus: { row: last, col: lastLen } };
  cx.notify();
  return true;
}

// How wide a line-number column is, in pixels: digits of this font size, and the gap after
// them. The count is characters, so it is multiplied here rather than handed to w().
const gutterWidth = (gutter, size) => Math.ceil(gutter * size * 0.62) + 3;

// A code row clips to its column and slides by `shift`: the gutter stays put while a long
// line is reached sideways. Spans are one h_flex (see codeSpans), so a token never stacks.
function diffRow(ws, tab, rowIdx, row, t, size, gutter, family, shift, clipW, matchLine = null) {
  const { kind, number, text } = row;
  if (kind === "@") return div().w(clipW).px(10).h(DIFF_ROW).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
  const gw = gutterWidth(gutter, size);
  const sel = selRangeForRow(tab, rowIdx, "unified", (text ?? "").length);
  const matches = matchLine && text ? matchLine(text) : null;
  return h_flex().w(clipW).h(DIFF_ROW).flex_none().gap(8).overflow_hidden()
    .when(kind === "+", (e) => e.bg(t.ansi2 + "45")).when(kind === "-", (e) => e.bg(t.ansi1 + "45"))
    .child(div().w(gw).flex_none().text_right().text_color(t.dim).child(number === undefined ? "" : String(number)))
    .child(div().flex_none().ml(-shift).child(codeSpans(ws, row, family, t, sel, matches)));
}

// One side of a pair: its line number, or blank where that side has no line. The gutter stays
// fixed; the code slides by its own `shift` inside a clipped cell, like VS Code's split diff.
function sideCell(ws, tab, rowIdx, side, line, t, width, family, shift, matchLine = null) {
  const sel = line ? selRangeForRow(tab, rowIdx, side, (line.text ?? "").length) : null;
  const matches = matchLine && line?.text ? matchLine(line.text) : null;
  return h_flex().w_full().h(DIFF_ROW).gap(8).overflow_hidden()
    .child(div().w(width).flex_none().text_right().text_color(t.dim).child(line ? String(line.number) : ""))
    .child(div().flex_none().ml(-shift).child(line ? codeSpans(ws, line, family, t, sel, matches) : div()));
}

// A row of the aligned view: the old side and the new one, each its own share of the panel.
// Each side scrolls sideways on its own; one virtual list keeps the rows aligned vertically.
function pairRow(ws, tab, rowIdx, row, t, size, gutter, family, leftW, rightW, leftShift, rightShift, matchLine = null) {
  if (row.kind === "@") return div().w(leftW + rightW).px(10).h(DIFF_ROW).flex_none().truncate().bg(t.raised).text_color(t.dim).child(row.text);
  const removed = row.left?.kind === "-", added = row.right?.kind === "+", width = gutterWidth(gutter, size);
  return h_flex().w(leftW + rightW).h(DIFF_ROW).flex_none()
    .child(div().w(leftW).flex_none().h_full().px(4).when(removed, (e) => e.bg(t.ansi1 + "45")).child(sideCell(ws, tab, rowIdx, "left", row.left, t, width, family, leftShift, matchLine)))
    .child(div().w(rightW).flex_none().h_full().px(4)
      .when(added, (e) => e.bg(t.ansi2 + "45")).child(sideCell(ws, tab, rowIdx, "right", row.right, t, width, family, rightShift, matchLine)));
}

function onHBar(ws, progress, cx) {
  const tab = ws.tab();
  if (!tab?.hx) return;
  tab.hx.progress = progress;
  cx.notify();
}

// A horizontal scrollbar for one side. Both sides share one progress (0..1), so a wheel
// gesture or a drag on either bar slides both at once — each by its own pixel distance,
// because the sides can have different line widths. The thumb width is the visible share.
function hbar(ws, id, x, w, contentW, viewW, progress, t) {
  if (contentW <= viewW + 1) return div();
  const thumbW = Math.max(18, Math.round(w * viewW / contentW));
  const at = x + Math.round((w - thumbW) * Math.min(1, Math.max(0, progress)));
  return div().absolute().left(at).bottom(2).w(thumbW).h(4).rounded(3).bg(t.dim).cursor_pointer()
    .id(id).on_mouse_down("left", (e, cx) => {
      cx.stop_propagation();
      ws.hbarDrag = { id, from: e.position.x, base: progress, w };
      cx.notify();
    })
    .on_window_mouse_move((e, cx) => {
      const d = ws.hbarDrag;
      if (!d || d.id !== id || e.pressed_button !== "left") return;
      onHBar(ws, Math.max(0, Math.min(1, d.base + (e.position.x - d.from) / d.w)), cx);
    })
    .on_window_mouse_up("left", (_e, cx) => { if (ws.hbarDrag?.id === id) { ws.hbarDrag = null; cx.notify(); } });
}

function diffMap(ws, tab, list, t) {
  const height = Math.max(1, ws.diffViewportHeight ?? 1);
  const totalRows = Math.max(list.length, height / DIFF_ROW);
  // One continuous bar per edit block: an edit spanning blank lines is one block, not a
  // stripe per row. The pure builder in model.js keeps the ruler testable.
  const bars = diffMapBars(list, height, { rowHeight: DIFF_ROW });
  const half = Math.floor(DIFF_MAP_WIDTH / 2);
  const marks = bars.flatMap(({ top, height: barHeight, mask }) => {
    const color = mask === 3 ? null : mask === 1 ? t.ansi1 : t.ansi2;
    if (color) return [div().absolute().top(top).left(0).w_full().h(barHeight).rounded(2).bg(color)];
    return [
      div().absolute().top(top).left(0).w(half).h(barHeight).rounded(2).bg(t.ansi1),
      div().absolute().top(top).left(half).w(DIFF_MAP_WIDTH - half).h(barHeight).rounded(2).bg(t.ansi2),
    ];
  });
  const jump = (e, cx) => {
    const local = e.local_position ?? (e.bounds
      ? { x: e.position.x - e.bounds.x, y: e.position.y - e.bounds.y } : null);
    if (!local || !list.length) return;
    const row = Math.max(0, Math.min(list.length - 1, Math.floor((local.y / zoomOf()) / height * totalRows)));
    ws.diffScroll.scroll_to_item(row, "center");
    cx.notify();
  };
  return div().id(`ws-diff-map-${tab.key}`).absolute().top(0).bottom(0).right(0).w(DIFF_MAP_WIDTH)
    .bg(t.chrome).border_l(1).border_color(t.border).cursor_pointer()
    .tooltip("Changes in this file · click to jump")
    .on_mouse_down("left", (e, cx) => { jump(e, cx); cx.stop_propagation(); })
    .on_mouse_move((e, cx) => { if (e.pressed_button === "left") { jump(e, cx); cx.stop_propagation(); } })
    .children(marks);
}

function imageDiffCard(label, badgeColor, side, emptyText, t) {
  return v_flex().flex_1().min_w(0).min_h(0).rounded(6).border_1().border_color(t.border).bg(t.surface).overflow_hidden()
    .child(h_flex().h(26).px(10).flex_none().items_center().justify_between().border_b_1().border_color(t.border).bg(t.chrome)
      .child(div().text_size(11).text_color(badgeColor).child(label)))
    .child(v_flex().flex_1().min_h(0).p(12).items_center().justify_center()
      .child(side?.path
        ? image(side.path).max_w_full().max_h_full()
        : div().text_size(11.5).text_color(side?.error ? t.ansi1 : t.dim).child(side?.error ?? emptyText)));
}

function imageDiffBody(ws, tab, t, size) {
  const { before, after } = tab.imageDiff;
  if (!before && !after) {
    return div().p(14).text_size(12).text_color(t.dim).child("No image preview available for this diff.");
  }
  const both = Boolean(before && after);
  const split = both && size.width >= 480 && diffSplitEnabled(ws, tab);
  const box = (split ? h_flex() : v_flex()).flex_1().min_h(0).p(12).gap(12);
  if (before) box.child(imageDiffCard(after ? "Before" : "Before (Deleted)", t.ansi1, before, "Not in previous version", t));
  if (after) box.child(imageDiffCard(before ? "After" : "After (Added)", t.ansi2, after, "Deleted", t));
  return box;
}

/** Render the diff viewer body (unified or split) with minimap and horizontal scrollbars. */
export function diffBody(ws, tab, t, size, _mono, _cx) {
  if (tab.error) return div().p(14).text_size(12).text_color(t.ansi1).child(tab.error);
  if (tab.rows === null && !tab.imageDiff) return div().p(14).text_size(12).text_color(t.dim).child("Reading the diff…");
  if (tab.imageDiff && tab.diffMode !== "text") return imageDiffBody(ws, tab, t, size);
  if (tab.rows === null) return div().p(14).text_size(12).text_color(t.dim).child("Reading the diff…");
  const rows = tab.rows, gutter = tab.gutter ?? 4, family = familyOf(tab.path);
  // A Markdown diff reads row by row only for its fences: which rows are inside a ``` block
  // depends on the rows above them, so the whole page is read once and each row keeps its
  // spans. Every other language tokenizes a row on its own (see codeSpans).
  if (isMarkdownPath(tab.path) && !tab.mdScanned) {
    let fence = null;
    for (const r of rows) {
      if (!r.text && r.text !== "") { r.tokens = [{ kind: null, text: "" }]; continue; }
      const read = markdownRow(r.text, fence);
      r.tokens = read.spans;
      fence = read.inFence;
    }
    tab.mdScanned = true;
  }
  const split = diffSplitEnabled(ws, tab);
  const list = split ? tab.pairs : rows;
  // A whole-file diff buries the first edit deep in the file. The same pattern the tab strip
  // uses: call scroll_to_item from render and again from the list's size signal with a notify,
  // because the handle only binds to the list after the first layout. Mark the tab only after
  // that second call so a later git poll never yanks the scroll back. The mark is runtime
  // only — a saved tab.jumped would stick every reopened diff at the top on the next launch.
  const firstChange = () => list.findIndex((r) => r.kind === "-" || r.kind === "+"
    || (r.kind === "pair" && (r.left?.kind === "-" || r.right?.kind === "+")));
  if (ws.active === tab.key && !ws.jumpedTabs.has(tab.key)) {
    const at = firstChange();
    if (at >= 0) {
      ws.diffScroll.scroll_to_item(at, "center");
      // Mark it here, not only in the size signal: render() runs on every notify, and an
      // unmarked tab would re-center on this row after the person scrolled away to read.
      ws.jumpedTabs.add(tab.key);
    }
  }
  // Fallback for the first layout, where the handle can still be unbound during render.
  const armJump = (_size, cx) => {
    if (ws.jumpedTabs.has(tab.key)) return;
    const at = firstChange();
    if (at >= 0) { ws.diffScroll.scroll_to_item(at, "center"); cx.notify(); }
    ws.jumpedTabs.add(tab.key);
  };
  // Columns keep the panel's width: a long line must not push the other side out of view.
  // Both sides share one scroll progress (0..1): one gesture moves them together, but each
  // converts that progress to its own pixel shift, so the wider side travels further.
  const charW = size * 0.62, gw = gutterWidth(gutter, size), panel = ws.editorWidth ?? 600;
  const splitX = Math.round(panel * ws.diffSplit);
  const leftW = split ? splitX : panel, rightW = split ? panel - splitX : 0;
  const leftContent = Math.max(0, gw + 8 + (tab.leftWidest ?? tab.width ?? 0) * charW + 8);
  const rightContent = Math.max(0, gw + 8 + (tab.rightWidest ?? tab.width ?? 0) * charW + 8);
  const unifiedContent = Math.max(0, gw + 8 + (tab.longest ?? tab.width ?? 0) * charW + 8);
  const leftMax = Math.max(0, (split ? leftContent : unifiedContent) - leftW);
  const rightMax = Math.max(0, rightContent - rightW);
  tab.hx ??= { progress: 0, left: 0, right: 0 };
  tab.hx.progress = Math.max(0, Math.min(1, tab.hx.progress ?? 0));
  tab.hx.left = tab.hx.progress * leftMax;
  tab.hx.right = tab.hx.progress * rightMax;
  const wheel = (e, cx) => {
    // A horizontal wheel/trackpad swipe slides the code with no modifier — just hover the
    // diff, like vertical scrolling. A vertical wheel still scrolls the rows; Shift turns
    // it sideways too. The same pattern the shipped tab strips use for either wheel axis.
    const dx = e.delta?.x ?? 0, dy = e.delta?.y ?? 0;
    const horizontal = Math.abs(dx) > Math.abs(dy);
    if (!horizontal && !e.modifiers.shift) return;
    const x = (e.local_position?.x ?? e.position.x) / zoomOf();
    const side = split && x >= splitX ? "right" : "left";
    // Scale by the hovered side's range; if that side has no overflow, use the other's.
    const scale = (side === "right" ? rightMax : leftMax) || (side === "right" ? leftMax : rightMax);
    if (scale <= 0) return;
    cx.stop_propagation();
    // macOS reports a left swipe as a positive X delta under natural scrolling, but the
    // person expects to see what is to the right: negate it, as the shipped tab strips do.
    const d = (horizontal ? dx : dy) / zoomOf();
    const next = Math.max(0, Math.min(1, tab.hx.progress - d / scale));
    if (next !== tab.hx.progress) { tab.hx.progress = next; cx.notify(); }
  };
  const hxL = tab.hx.left, hxR = tab.hx.right, progress = tab.hx.progress, selCharW = size * 0.6;
  const selQuery = selectedDiffQuery(ws, tab);
  const findQuery = ws.findOpen ? ws.findInput.value() : "";
  const matchLine = findQuery
    ? search.compileMatcher(findQuery, { ...ws.findOpts })
    : selQuery ? search.compileMatcher(selQuery, { case: true }) : null;
  return div().flex_1().min_w(0).min_h(0).overflow_hidden().relative().font_family(editorFontFamily()).text_size(size).cursor_text().on_scroll_wheel(wheel)
    .on_size_change((box, cx) => {
      const h = box.height / zoomOf();
      if (Math.abs((ws.diffViewportHeight ?? 0) - h) > 1) {
        ws.diffViewportHeight = h;
        cx.notify();
      }
    })
    .on_mouse_down("left", (e, cx) => {
      if (!ws.findOpen) ws.handle.focus();
      const hit = diffHit(ws, tab, e, splitX, gw, hxL, hxR, selCharW, size, panel);
      if (!hit) return;
      const { rowIdx, side, text, col } = hit;
      if (e.click_count >= 3) {
        tab.sel = { side, anchor: { row: rowIdx, col: 0 }, focus: { row: rowIdx, col: text.length } };
        ws.diffDrag = null;
      } else if (e.click_count === 2) {
        const [a, b] = wordBounds(text, col);
        tab.sel = { side, anchor: { row: rowIdx, col: a }, focus: { row: rowIdx, col: b } };
        ws.diffDrag = null;
      } else if (e.modifiers?.shift && tab.sel && tab.sel.side === side) {
        tab.sel = { side, anchor: tab.sel.anchor, focus: { row: rowIdx, col } };
        ws.diffDrag = { tabKey: tab.key, side };
      } else {
        tab.sel = { side, anchor: { row: rowIdx, col }, focus: { row: rowIdx, col } };
        ws.diffDrag = { tabKey: tab.key, side };
      }
      cx.notify();
    })
    .on_mouse_move((e, cx) => {
      if (!ws.diffDrag || ws.diffDrag.tabKey !== tab.key) return;
      if (e.pressed_button !== "left") { ws.diffDrag = null; return; }
      const hit = diffHit(ws, tab, e, splitX, gw, hxL, hxR, selCharW, size, panel, ws.diffDrag.side);
      if (!hit) return;
      tab.sel = { side: hit.side, anchor: tab.sel?.anchor ?? { row: hit.rowIdx, col: hit.col }, focus: { row: hit.rowIdx, col: hit.col } };
      cx.notify();
    })
    .child(v_virtual_list(`ws-diff-${tab.key}`, list.length, DIFF_ROW, (i) => String(i),
      (range) => list.slice(range.start, range.end)
        .map((r, offset) => split ? pairRow(ws, tab, range.start + offset, r, t, size, gutter, family, leftW, rightW, hxL, hxR, matchLine)
          : diffRow(ws, tab, range.start + offset, r, t, size, gutter, family, hxL, leftW, matchLine)))
      .size_full().track_scroll(ws.diffScroll).on_size_change(armJump))
    .when(list.length > 0, (e) => e.child(diffMap(ws, tab, list, t)))
    .child(Scrollbar.vertical(`ws-diff-${tab.key}`).viewport_from_layout().absolute().inset_0())
    // The divider and both bars are drawn over the list, so they stay put while code slides.
    .when(split, (e) => e.child(ws.divider("ws-split-diff", "x", (dx, cx) => {
      const ratio = Math.round(Math.max(panel * DIFF_MIN, Math.min(panel * DIFF_MAX, (ws.drag?.base ?? splitX) + dx)) / panel * 1000) / 1000;
      if (ratio !== ws.diffSplit) { ws.diffSplit = ratio; cx.notify(); }
    }, t, { at: splitX, base: splitX, reset: (cx) => { ws.diffSplit = DIFF_DEFAULT; cx.notify(); } })))
    .child(hbar(ws, "left", 0, leftW, split ? leftContent : unifiedContent, leftW, progress, t))
    .when(split, (e) => e.child(hbar(ws, "right", splitX, rightW, rightContent, rightW, progress, t)));
}
