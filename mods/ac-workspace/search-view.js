import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input } from "gpui-base";
import * as search from "./search.js";

const ICON = (name) => `mods/ac-workspace/icons/${name}.svg`;

/** Render the global repository Search sidebar view. */
export function searchView(ws, t, _cx) {
  const input = div().id("ws-search-input").flex_1().min_w(0).h(29).px(8).flex().items_center().rounded(6).border_1()
    .border_color(ws.searchHandle.is_focused() ? t.accent : t.input)
    .track_focus(ws.searchHandle).tab_index(0)
    .on_mouse_down("left", (_e, cx) => { ws.searchHandle.focus(); ws.searchInput.focus(); cx.stop_propagation(); })
    .child(Input.new(ws.searchInput).h_full().text_size(11.5).text_color(t.foreground));
  const opt = (o) => {
    const on = Boolean(ws.searchOpts[o.id]);
    return div().id("ws-search-" + o.id).size(22).flex_none().flex().items_center().justify_center().rounded(5)
      .cursor_pointer().text_size(o.glyph === "Aa" ? 10 : 11)
      .text_color(on ? t.accent : t.muted).bg(on ? t.selected : t.raised)
      .tooltip(o.tip).accessibility_label(o.label)
      .on_click((_e, cx) => { ws.searchOpts = { ...ws.searchOpts, [o.id]: !on }; ws.runSearch(cx, true); cx.notify(); })
      .child(o.glyph);
  };
  const box = h_flex().flex_none().p(8).gap(5)
    .child(input)
    .children(search.OPTIONS.map(opt));
  // "Find in folder" leaves a scope: name it above the list, with an X to widen back.
  const scope = ws.searchScope
    ? h_flex().flex_none().h(24).px(8).gap(5).items_center().bg(t.raised).border_b(1).border_color(t.border)
      .child(svg(ICON("folder")).size(11).text_color(t.accent))
      .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.muted).tooltip(ws.searchScope).child(ws.searchScope))
      .child(div().size(16).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
        .text_size(10).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Search the whole repository")
        .on_click((_e, cx) => { ws.searchScope = null; ws.runSearch(cx, true); cx.notify(); }).child("×"))
    : div();
  const lineRow = (hit) => {
    const text = hit.text ?? "";
    const runs = [];
    let at = 0;
    for (const r of hit.ranges ?? []) {
      if (r.start > at) runs.push(div().flex_none().child(text.slice(at, r.start)));
      runs.push(div().flex_none().rounded(2).bg(t.accent + "33").text_color(t.foreground).child(text.slice(r.start, r.end)));
      at = r.end;
    }
    if (at < text.length) runs.push(div().flex_none().child(text.slice(at)));
    const shown = runs.length ? runs : [div().flex_none().child(text)];
    return h_flex().id("ws-search-hit-" + hit.line + "-" + hit.col).h(21).flex_none().pl(22).pr(8).gap(8).items_center().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => ws.openSearchResult(hit, cx))
      .child(div().w(34).flex_none().text_right().text_size(10).text_color(t.dim).child(String(hit.line)))
      .child(h_flex().flex_1().min_w(0).overflow_hidden().text_size(11.5).text_color(t.muted).children(shown));
  };
  const fileGroup = (g) => {
    const header = h_flex().h(24).flex_none().px(8).gap(6).items_center()
      .child(svg(ICON("file")).size(12).flex_none().text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).tooltip(g.path).child(g.name))
      .child(div().size(18).flex_none().flex().items_center().justify_center().rounded(9).bg(t.raised).text_size(10).text_color(t.muted).child(String(g.hits.length)));
    return v_flex().flex_none().child(header).children(g.hits.map(lineRow));
  };
  const list = v_flex().absolute().inset_0().overflow_y_scrollbar().py(2);
  if (ws.searchGroups.length) {
    list.children(ws.searchGroups.map(fileGroup));
  } else {
    list.child(div().p(10).text_size(11).text_color(t.dim).child(
      ws.searchError ?? (ws.searching ? "Searching…" : ws.searchInput.value().trim() ? "No results." : "Search the files under the focused folder.")));
  }
  const summary = ws.searchHits
    ? div().flex_none().px(9).py(4).text_size(10.5).text_color(t.dim)
      .child(String(ws.searchHits) + " results in " + String(ws.searchFiles) + " files")
    : div();
  const body = v_flex().id("ws-search-results").flex_1().min_h(0).relative().child(list)
    .on_size_change((_s, cx) => {
      if (!ws.focusSearchPending) return;
      ws.focusSearchPending = false;
      ws.armFocusSearch(cx);
    });
  return v_flex().flex_1().min_h(0).child(ws.sidebarHead(t, "Search", null)).child(box).child(scope).child(summary).child(body);
}

/** Render the floating in-file Find bar in the editor's top-right corner. */
export function findBar(ws, t, _cx, top = 69) {
  const count = ws.findMatches.length;
  const at = ws.findAt < 0 ? 0 : ws.findAt + 1;
  const btn = (id, label, action, active) => div().id(id).h(22).px(5).flex_none().flex().items_center().justify_center()
    .rounded(4).text_size(10.5).cursor_pointer().text_color(active ? t.accent : t.muted)
    .when(active, (el) => el.bg(t.selected))
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .on_click(action).child(label);
  const opt = (o) => {
    const on = Boolean(ws.findOpts[o.id]);
    return btn("ws-find-" + o.id, o.glyph, (_e, cx) => {
      ws.findOpts = { ...ws.findOpts, [o.id]: !on }; ws.runFind(cx); cx.notify();
    }, on).tooltip(o.tip).accessibility_label(o.label);
  };
  return h_flex().absolute().top(top).right(10)
    .h(34).px(8).gap(4).items_center()
    .rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md()
    .id("ws-findbar").key_context("acFind")
    .on_key_down((e, cx) => {
      if (e.keystroke === "escape") { ws.closeFind(cx); cx.stop_propagation(); }
      else if (e.keystroke === "shift-enter") { ws.findNext(cx, true); cx.stop_propagation(); }
    })
    .child(div().id("ws-find-input").w(170).h(22).px(6).flex_none().flex().items_center().rounded(4).border_1()
      .border_color(ws.findHandle.is_focused() ? t.accent : t.input).track_focus(ws.findHandle).tab_index(0)
      .on_mouse_down("left", (_e, cx) => { ws.findHandle.focus(); ws.findInput.focus(); cx.stop_propagation(); })
      .child(Input.new(ws.findInput).h_full().text_size(11.5).text_color(t.foreground)))
    .child(div().text_size(10).text_color(ws.findInput.value() && !count ? t.ansi1 : t.dim).flex_none().min_w(30)
      .child(count ? String(at) + "/" + String(count) : (ws.findInput.value() ? "0" : "")))
    .children(search.OPTIONS.map(opt))
    .child(btn("ws-find-prev", "↑", (_e, cx) => ws.findNext(cx, true)))
    .child(btn("ws-find-next", "↓", (_e, cx) => ws.findNext(cx)))
    .child(btn("ws-find-close", "×", (_e, cx) => ws.closeFind(cx)));
}
