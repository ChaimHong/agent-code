import { div, svg } from "gpui-kit";
import { v_flex, h_flex, TextView } from "gpui-base";
import { exec, writeTextFile, settings } from "herdr";
import { parseConflicts, conflictResolutionEdit, resolveAllConflictsText, activeConflictIndex } from "./conflicts.js";
import { toggleMarkdownWrap, insertMarkdownLink, toggleTaskCheckbox, parseMarkdownLinkAt } from "./markdown.js";
import { isGoPath } from "./gopls.js";
import { nameOf, relativeTo } from "./tree.js";

const zoomOf = () => Number(settings()?.zoom) || 1;
const editorFontFamily = () => (settings().font_ligatures === false ? "Menlo" : (settings().font_family ?? "JetBrains Mono"));
const ICON = (name) => `mods/ac-workspace/icons/${name}.svg`;

/** Render the Markdown formatting and link-jump toolbar above the Markdown source editor. */
export function mdToolbar(ws, tab, t) {
  if (tab.readonly) return null;
  const item = (id, label, tip, fn) => div().id(id).px(6).py(1).rounded(4).text_size(10.5)
    .text_color(t.muted).cursor_pointer().tooltip(tip)
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => fn(cx))
    .child(label);
  const sel = tab?.state ? tab.state.selected_range() : null;
  const altHit = ws.mdAltHeld && tab?.state && sel ? parseMarkdownLinkAt(tab.state.value() ?? "", sel.start) : null;
  return h_flex().id("ws-md-bar").h(26).flex_none().px(8).gap(4).items_center()
    .bg(t.chrome).border_b(1).border_color(t.border)
    .child(item("ws-md-bold", "B", "Bold (**text**)", (cx) => ws.runMarkdownFormat((txt, r) => toggleMarkdownWrap(txt, r, "**"), cx)))
    .child(item("ws-md-italic", "I", "Italic (*text*)", (cx) => ws.runMarkdownFormat((txt, r) => toggleMarkdownWrap(txt, r, "*"), cx)))
    .child(item("ws-md-strike", "S", "Strikethrough (~~text~~)", (cx) => ws.runMarkdownFormat((txt, r) => toggleMarkdownWrap(txt, r, "~~"), cx)))
    .child(item("ws-md-code", "</>", "Inline Code (`code`)", (cx) => ws.runMarkdownFormat((txt, r) => toggleMarkdownWrap(txt, r, "`"), cx)))
    .child(item("ws-md-link", "Link", "Insert Link ([text](url))", (cx) => ws.runMarkdownFormat((txt, r) => insertMarkdownLink(txt, r), cx)))
    .child(item("ws-md-task", "☑ Task", "Toggle Task Checkbox (⌥C)", (cx) => ws.runMarkdownFormat((txt, r) => toggleTaskCheckbox(txt, r), cx)))
    .child(div().w(1).h(12).bg(t.border).mx(2))
    .child(item("ws-md-follow", "Follow Link", "Follow Link / Jump to File at Cursor (F12 / ⌥Click)", (cx) => ws.followLinkAtCursor(cx))
      .when(ws.mdAltHeld, (el) => el.bg(t.selected).text_color(t.accent)))
    .child(div().flex_1())
    .when(ws.mdAltHeld, (el) => el.child(div().px(6).py(1).rounded(4).bg(t.selected).text_size(10).text_color(t.accent).max_w(260).truncate()
      .child(altHit ? `⌥ Click → ${altHit.target}` : "⌥ Click link to jump")))
    .when(!ws.mdAltHeld, (el) => el.child(div().text_size(10).text_color(t.dim).child("Alt+Click: jump · Enter: auto-list · ⌘⇧V: preview")));
}

/** Render the Go language toolbar (Back, Go to Def, gopls status) above Go editors. */
export function goToolbar(ws, tab, t) {
  if (tab.on || !isGoPath(tab.path)) return null;
  const info = ws.goToolchains.get(tab.path);
  const hasBack = ws.goNavHistory.length > 0;
  const item = (id, label, tip, disabled, fn) => div().id(id).px(6).py(1).rounded(4).text_size(10.5)
    .text_color(disabled ? t.dim : t.muted)
    .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => fn(cx)))
    .tooltip(tip)
    .child(label);
  const verLabel = info?.status === "warming"
    ? "gopls warming…"
    : info?.status === "error"
      ? "gopls unavailable"
      : info?.goVersion
        ? `${info.goVersion} · gopls (${info.goplsSource === "fallback" ? "shared" : info.goplsSource})`
        : "gopls idle";
  return h_flex().id("ws-go-bar").h(26).flex_none().px(8).gap(4).items_center()
    .bg(t.chrome).border_b(1).border_color(t.border)
    .child(item("ws-go-back", "← Back", "Back to previous location (⌃⇧X)", !hasBack, (cx) => ws.goBackInHistory(cx)))
    .child(div().w(1).h(12).bg(t.border).mx(2))
    .child(item("ws-go-def", ws.goBusy ? "Jumping…" : "Go to Def", "Go to Definition at cursor (F12 / ⌘Click)", ws.goBusy || ws.goRefsBusy || ws.goImplBusy, (cx) => ws.goToDefinitionAtCursor(cx)))
    .child(item("ws-go-impl", ws.goImplBusy ? "Finding…" : "Go to Impl", "Go to Implementation at cursor (⌘F12)", ws.goImplBusy || ws.goBusy || ws.goRefsBusy, (cx) => ws.goToImplementationAtCursor(cx)))
    .child(item("ws-go-refs", ws.goRefsBusy ? "Finding…" : "Find Refs", "Find All References at cursor (⇧F12)", ws.goRefsBusy || ws.goBusy || ws.goImplBusy, (cx) => ws.findReferencesAtCursor(cx)))
    .child(div().flex_1())
    .child(div().text_size(10).text_color(info?.status === "error" ? t.ansi1 : t.dim).max_w(320).truncate().child(verLabel));
}

function isConflictedPath(ws, absPath) {
  if (!absPath || !ws.root || !Array.isArray(ws.changes)) return null;
  const rel = relativeTo(ws.root, absPath);
  return ws.changes.find((f) => (f.status === "U" || f.indexStatus === "U" || f.worktreeStatus === "U") && f.path === rel) ?? null;
}

function jumpToConflict(tab, conflict, cx) {
  if (!tab?.state || !conflict) return;
  tab.state.set_selected_range({ start: conflict.startOffset, end: conflict.endOffset });
  tab.state.focus();
  cx.notify();
}

function applyConflictChoice(tab, conflict, choice, cx) {
  if (!tab?.state || tab.readonly || !conflict) return;
  const text = tab.state.value() ?? "";
  const edit = conflictResolutionEdit(text, conflict, choice);
  if (!edit) return;
  tab.mdSuppressAuto = true;
  try {
    tab.state.set_selected_range({ start: edit.start, end: edit.end });
    tab.state.replace(edit.text);
    tab.state.set_selected_range({ start: edit.cursorStart, end: edit.cursorEnd });
    tab.mdLastText = tab.state.value();
    tab.dirty = tab.mdLastText !== tab.saved;
  } finally {
    tab.mdSuppressAuto = false;
  }
  tab.state.focus();
  cx.notify();
}

function applyAllConflicts(tab, choice, cx) {
  if (!tab?.state || tab.readonly) return;
  const text = tab.state.value() ?? "";
  const res = resolveAllConflictsText(text, choice);
  if (!res.count) return;
  tab.mdSuppressAuto = true;
  try {
    tab.state.set_selected_range({ start: 0, end: text.length });
    tab.state.replace(res.text);
    tab.state.set_selected_range({ start: 0, end: 0 });
    tab.mdLastText = tab.state.value();
    tab.dirty = tab.mdLastText !== tab.saved;
  } finally {
    tab.mdSuppressAuto = false;
  }
  tab.state.focus();
  cx.notify();
}

function saveAndStageConflict(ws, tab, cx) {
  const entry = isConflictedPath(ws, tab?.path);
  if (!tab || !entry || !ws.root || tab.readonly || !tab.state) return;
  const rel = entry.path;
  const on = ws.repoPlace().on ?? null;
  const root = ws.root;
  ws.busy = `Staging ${nameOf(tab.path)}…`;
  cx.spawn(async (cx) => {
    try {
      if (tab.dirty) {
        const text = tab.state.value();
        await writeTextFile(tab.path, text, tab.saved);
        tab.saved = text; tab.dirty = false; tab.error = null;
        if (tab.stale === "disk") tab.stale = null;
      }
      const r = await exec("git", ["add", "-A", "--", rel], { cwd: root, on });
      if (r.code !== 0) throw new Error(r.stderr || "git add failed");
      tab.isConflict = false;
      ws.note = null;
      ws.refreshAll(cx, { fetch: false });
    } catch (e) {
      ws.note = String(e?.message ?? e);
    } finally {
      ws.busy = "";
      cx.notify();
    }
  });
  cx.notify();
}

/** Render the merge-conflict resolution bar above an unmerged file editor. */
export function conflictBar(ws, tab, t, _cx) {
  if (!tab?.state || tab.readonly) return null;
  const text = tab.state.value() ?? "";
  const conflicts = parseConflicts(text);
  const entry = isConflictedPath(ws, tab.path);
  if (!conflicts.length) {
    if (!entry && !tab.isConflict) return null;
    if (!entry) return null;
    return h_flex().id("ws-conflict-resolved-bar").h(28).flex_none().px(8).gap(6).items_center()
      .bg(t.chrome).border_b(1).border_color(t.border)
      .child(div().text_size(10.5).font_semibold().text_color(t.ansi2).child("✓ All conflicts resolved"))
      .child(div().flex_1())
      .child(div().id("ws-conflict-stage").px(8).py(2).rounded(4).bg(t.solid).text_color(t.solid_foreground)
        .text_size(10.5).cursor_pointer()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => saveAndStageConflict(ws, tab, cx))
        .child(tab.dirty ? "Save & Stage" : "Stage Resolved"));
  }
  const sel = tab.state.selected_range();
  const idx = activeConflictIndex(conflicts, sel?.start ?? 0);
  const active = conflicts[idx];
  const btn = (id, label, tip, fn, accent = false) => div().id(id).px(6).py(1).rounded(4).border_1()
    .border_color(accent ? t.accent : t.border).text_size(10).cursor_pointer()
    .text_color(accent ? t.accent : t.foreground)
    .hover((s) => s.bg(t.hover)).tooltip(tip)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => fn(cx))
    .child(label);
  return h_flex().id("ws-conflict-bar").h(28).flex_none().px(8).gap(5).items_center()
    .bg(t.chrome).border_b(1).border_color(t.border)
    .child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).font_semibold().text_color(t.ansi1)
      .child(`⚠ ${conflicts.length} conflict${conflicts.length > 1 ? "s" : ""}`))
    .child(div().text_size(10).text_color(t.dim).child(`${idx + 1}/${conflicts.length}`))
    .when(conflicts.length > 1, (el) => el
      .child(btn("ws-conflict-prev", "↑", "Previous conflict", (cx) => jumpToConflict(tab, conflicts[(idx - 1 + conflicts.length) % conflicts.length], cx)))
      .child(btn("ws-conflict-next", "↓", "Next conflict", (cx) => jumpToConflict(tab, conflicts[(idx + 1) % conflicts.length], cx))))
    .when(conflicts.length === 1, (el) => el
      .child(btn("ws-conflict-jump", "Jump", "Jump to conflict", (cx) => jumpToConflict(tab, active, cx))))
    .child(div().w(1).h(12).bg(t.border).mx(1))
    .child(btn("ws-conflict-ours", "Current", `Accept Current (${active.oursLabel || "HEAD"})`, (cx) => applyConflictChoice(tab, active, "ours", cx), true))
    .child(btn("ws-conflict-theirs", "Incoming", `Accept Incoming (${active.theirsLabel || "incoming"})`, (cx) => applyConflictChoice(tab, active, "theirs", cx)))
    .child(btn("ws-conflict-both", "Both", "Accept Both Changes", (cx) => applyConflictChoice(tab, active, "both", cx)))
    .child(div().flex_1())
    .when(conflicts.length > 1, (el) => el
      .child(btn("ws-conflict-all-ours", "All Current", "Accept Current for all conflicts", (cx) => applyAllConflicts(tab, "ours", cx)))
      .child(btn("ws-conflict-all-theirs", "All Incoming", "Accept Incoming for all conflicts", (cx) => applyAllConflicts(tab, "theirs", cx))));
}

/** Render the floating gopls hover documentation card over the editor. */
export function goHoverCardView(ws, t, _cx) {
  const card = ws.goHoverCard;
  if (!card) return null;
  const z = zoomOf();
  const box = ws.mdEditorBox;
  const edW = box?.width ? box.width / z : 900;
  const edH = box?.height ? box.height / z : 600;
  const maxW = Math.min(440, Math.max(240, edW - 24));
  const cardMaxH = 190;
  const rawLines = String(card.markdown || "").replace(/```[a-z]*\n?/g, "").split("\n");
  const longest = rawLines.reduce((m, s) => Math.max(m, s.length), 16);
  const estW = Math.max(220, Math.min(maxW, Math.round(longest * 7.6 + 28)));
  let left = Math.max(12, edW - estW - 16);
  let top = 12;
  if (card.anchorPos && Number.isFinite(card.anchorPos.x) && Number.isFinite(card.anchorPos.y)) {
    const rx = card.anchorPos.x / z;
    const ry = card.anchorPos.y / z;
    left = Math.max(8, Math.min(rx - 16, edW - estW - 8));
    top = (ry + 14 + cardMaxH <= edH - 8) ? (ry + 14) : Math.max(8, ry - 90);
  }

  const parts = String(card.markdown || "").split(/\n+---\n+/).map((s) => s.trim()).filter(Boolean);
  const children = [];
  parts.forEach((part, idx) => {
    if (idx > 0) children.push(div().h(1).w_full().bg(t.border).my(4));
    const codeMatch = part.match(/^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n```$/);
    if (codeMatch) {
      children.push(div().font_family(editorFontFamily()).text_size(11.5).text_color(t.foreground).child(codeMatch[1]));
      return;
    }
    const linkMatch = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
    if (linkMatch) {
      const label = linkMatch[1].replace(/`/g, "");
      const url = linkMatch[2];
      children.push(div().id(`ws-go-hover-link-${idx}`).text_size(11).text_color(t.accent).cursor_pointer()
        .hover((s) => s.underline())
        .on_click((_e, cx) => {
          if (cx?.open_url) cx.open_url(url);
          else exec("open", [url]).catch(() => {});
        })
        .child(label));
      return;
    }
    children.push(TextView.markdown(`ws-go-hover-md-${idx}`, part).selectable(true).scrollable(false).text_size(11.5)
      .on_link_click((url, cx) => {
        if (cx?.open_url) cx.open_url(url);
        else exec("open", [url]).catch(() => {});
      }));
  });

  return v_flex().id("ws-go-hover-card")
    .absolute().top(Math.round(top)).left(Math.round(left)).min_w(200).max_w(Math.round(maxW)).max_h(cardMaxH)
    .rounded(6).bg(t.chrome).border_1().border_color(t.border).shadow_md()
    .on_hover((hovered) => {
      ws.goHoverHovered = hovered;
      ws.goHoverLeaveAt = hovered ? 0 : Date.now();
    })
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().px(10).py(6).children(children));
}

/** Render the bottom Find All References / Implementations panel inside the editor column. */
export function goRefsPanelView(ws, t, _cx) {
  const panel = ws.goRefsPanel;
  if (!panel) return null;
  const total = panel.locations?.length ?? 0;
  const fileCount = panel.groups?.length ?? 0;
  const isImpl = panel.kind === "implementations";
  const title = isImpl ? "Implementations" : "References";
  const unit = isImpl
    ? (total === 1 ? "implementation" : "implementations")
    : (total === 1 ? "reference" : "references");
  const summary = `${total} ${unit} in ${fileCount} ${fileCount === 1 ? "file" : "files"}`;
  const mono = editorFontFamily();

  const header = h_flex().id("ws-go-refs-head").h(26).flex_none().px(10).gap(6).items_center()
    .border_b(1).border_color(t.border)
    .child(div().text_size(11).font_medium().text_color(t.foreground).child(title))
    .when(Boolean(panel.source?.symbol), (el) => el.child(
      div().px(5).py(1).rounded(4).bg(t.raised).font_family(mono).text_size(10.5).text_color(t.accent).child(panel.source.symbol),
    ))
    .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(summary))
    .child(div().id("ws-go-refs-close").size(18).flex_none().flex().items_center().justify_center().rounded(4)
      .cursor_pointer().text_size(12).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(`Close ${title} (Esc)`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => ws.dismissGoRefs(cx))
      .child("×"));

  const hitRow = (hit) => {
    const active = panel.activeIndex === hit.index;
    const raw = String(hit.text ?? "");
    const lead = raw.length - raw.trimStart().length;
    const trimmed = raw.slice(lead);
    const s0 = Math.max(0, (hit.col - 1) - lead);
    const e0 = (hit.endLine === hit.line && hit.endCol > hit.col)
      ? Math.max(s0, (hit.endCol - 1) - lead)
      : s0;
    const runs = [];
    if (e0 > s0 && s0 < trimmed.length) {
      const clampedEnd = Math.min(e0, trimmed.length);
      if (s0 > 0) runs.push(div().flex_none().child(trimmed.slice(0, s0)));
      runs.push(div().flex_none().rounded(2).bg(t.accent + "33").text_color(t.foreground).child(trimmed.slice(s0, clampedEnd)));
      if (clampedEnd < trimmed.length) runs.push(div().flex_none().child(trimmed.slice(clampedEnd)));
    } else {
      runs.push(div().flex_none().child(trimmed));
    }
    return h_flex().id(`ws-go-ref-${hit.index}`).h(21).flex_none().pl(24).pr(10).gap(8).items_center().cursor_pointer()
      .when(active, (el) => el.bg(t.selected))
      .hover((s) => s.bg(active ? t.selected : t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => ws.openGoReference(hit, hit.index, cx))
      .child(div().w(36).flex_none().text_right().text_size(10).text_color(t.dim).child(String(hit.line)))
      .child(h_flex().flex_1().min_w(0).overflow_hidden().font_family(mono).text_size(11)
        .text_color(active ? t.foreground : t.muted).children(runs));
  };

  const fileGroup = (g) => {
    const groupHead = h_flex().h(22).flex_none().px(10).gap(6).items_center()
      .child(svg(ICON("file")).size(11).flex_none().text_color(t.dim))
      .child(div().flex_none().text_size(11).text_color(t.foreground).tooltip(g.file).child(g.name))
      .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(g.relDir))
      .child(div().px(5).h(15).flex_none().flex().items_center().justify_center().rounded(7)
        .bg(t.raised).text_size(9.5).text_color(t.muted).child(String(g.hits.length)));
    return v_flex().flex_none().child(groupHead).children(g.hits.map(hitRow));
  };

  const list = v_flex().absolute().inset_0().overflow_y_scrollbar().py(2)
    .children((panel.groups ?? []).map(fileGroup));

  return v_flex().id("ws-go-refs-panel")
    .h(ws.goRefsHeight ?? 220).flex_none().w_full().min_w(0)
    .bg(t.chrome).border_t(1).border_color(t.border)
    .child(header)
    .child(v_flex().flex_1().min_h(0).relative().child(list));
}
