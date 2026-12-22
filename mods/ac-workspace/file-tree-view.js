import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { settings, openOverlay, spaces } from "herdr";
import { parseMarkdownOutline, buildOutlineTree, flattenOutlineTree, activeOutlineIndex } from "./markdown.js";
import { joinPath, nameOf, dirOf } from "./tree.js";
import { items as fileMenuItems, menuHeight as fileMenuHeight } from "./file-overlays.js";

const ICON = (name) => `mods/ac-workspace/icons/${name}.svg`;
const TREE_ROW = 23;
const SPLIT = 1;
const zoomOf = () => Number(settings()?.zoom) || 1;
const extOf = (path) => String(path ?? "").split(".").pop()?.toLowerCase() ?? "";
const isMarkdown = (path) => ["md", "markdown", "mdx"].includes(extOf(path));
const spaceId = () => spaces().find((s) => s.active)?.id ?? "*no-space";

function newItemParent(ws) {
  const root = ws.filesRoot;
  if (!root) return null;
  if (ws.selected) {
    const full = joinPath(root, ws.selected);
    const selectedRow = (ws.folders.get(dirOf(full))?.entries ?? []).find((e) => joinPath(dirOf(full), e.name) === full);
    if (selectedRow?.dir) return full;
    return dirOf(full) || root;
  }
  return root;
}

function openNewItem(ws, action) {
  const parent = newItemParent(ws);
  if (!parent) return;
  openOverlay({ mod: "ac-workspace", kind: "dialog", width: 400, height: 230,
    props: { role: "file-name", action, parent, on: ws.place().on ?? null, root: ws.filesRoot, parentLabel: nameOf(parent) ?? parent } });
}

function collapseAll(ws, cx) {
  ws.expanded = new Set();
  for (const key of ws.folders.keys()) if (key !== ws.filesRoot) ws.folders.delete(key);
  cx.notify();
}

function openRowMenu(ws, target, root, cx) {
  const on = ws.place().on ?? null;
  openOverlay({ mod: "ac-workspace", kind: "popup", at: "pointer", width: 210,
    height: fileMenuHeight(fileMenuItems(target, on)),
    props: { role: "file-menu", root, on, space: spaceId(), target } });
  cx.notify();
}

/** Render the Files sidebar tree and, when a Markdown file is active, its collapsible Outline pane. */
export function fileTree(ws, t, _cx) {
  const root = ws.filesRoot, key = ws.map;
  const trail = h_flex().flex_none().gap(1).items_center()
    .child(ws.iconButton("ws-new-file", "file-plus", "New File", () => openNewItem(ws, "new-file")))
    .child(ws.iconButton("ws-new-folder", "folder-plus", "New Folder", () => openNewItem(ws, "new-folder")))
    .child(ws.iconButton("ws-tree-refresh", "refresh", "Refresh", (_e, cx) => { ws.folders = new Map(); ws.nextAt = 0; ws.refresh(cx, true); cx.notify(); }))
    .child(ws.iconButton("ws-collapse", "collapse-all", "Collapse Folders", (_e, cx) => collapseAll(ws, cx)));
  const head = ws.sidebarHead(t, root ? nameOf(root) : "No folder", root ? trail : null);
  if (!root) {
    return v_flex().flex_1().min_h(0).child(head)
      .child(v_flex().flex_1().min_h(0).items_center().justify_center().p(16).gap(6)
        .child(div().text_size(12).text_color(t.muted).child(ws.error ?? "Loading…")));
  }
  const changed = new Map(ws.changes.map((f) => [f.path, f]));
  const rows = [];
  const walk = (dir, depth) => {
    for (const entry of ws.folders.get(dir)?.entries ?? []) {
      const path = joinPath(dir, entry.name), open = entry.dir && ws.expanded.has(path);
      const rel = path.startsWith(root) ? path.slice(root.length + 1) : path;
      const change = changed.get(rel);
      rows.push({ path, rel, name: entry.name, dir: entry.dir, depth, open, change });
      if (open) walk(path, depth + 1);
      if (rows.length > 4000) return;
    }
  };
  walk(root, 0);
  const row = (r) => {
    const color = r.change ? (r.change.status === "D" ? t.ansi1 : r.change.status === "A" ? t.ansi2 : t.blocked) : null;
    return h_flex().id(`ws-f-${r.rel}`).h(TREE_ROW).flex_none().pl(6 + r.depth * 12).pr(8).gap(4).items_center().cursor_pointer()
      .when(ws.selected === r.rel, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        if (r.dir) ws.toggleFolder(r.path, key, cx);
        else { ws.selected = r.rel; ws.openFile(r.path, cx); }
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        ws.selected = r.rel;
        const parent = r.dir ? r.path : dirOf(r.path) || root;
        const target = { path: r.path, rel: r.rel, name: r.name, dir: r.dir, parent, parentLabel: nameOf(parent) ?? parent };
        openRowMenu(ws, target, root, cx);
      })
      .child(r.dir ? svg(ICON(`chevron-${r.open ? "down" : "right"}`)).size(10).flex_none().text_color(t.dim) : div().w(10).flex_none())
      .child(svg(ICON(r.dir ? "folder" : "file")).size(12).flex_none().text_color(r.dir ? t.muted : color ?? t.dim))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(r.dir ? t.foreground : color ?? t.muted).child(r.name))
      .when(Boolean(r.change), (e) => e.child(div().text_size(10).text_color(color).child(r.change.status)));
  };
  const empty = !rows.length;
  if (ws.pendingScroll) {
    const idx = rows.findIndex((r) => r.rel === ws.pendingScroll);
    if (idx >= 0) {
      ws.treeScroll.scroll_to_item(idx);
      ws.pendingScroll = null;
    }
  }
  const tab = ws.tab();
  const mdText = tab && tab.kind === "file" && isMarkdown(tab.path) && !tab.preview && !tab.error
    ? (tab.state ? (tab.state.value() ?? "") : (tab.text ?? ""))
    : null;
  const outlineHeadings = mdText !== null ? parseMarkdownOutline(mdText) : [];
  const showOutline = mdText !== null;
  const outlineOpen = showOutline && ws.folds?.outline !== false;

  const treePane = div().flex_1().min_h(0).relative()
    .child(v_flex().id("ws-tree").absolute().inset_0().overflow_y_scroll().track_scroll(ws.treeScroll).py(4).p(4).children(rows.map(row))
      // A right-click on the empty part of the tree aims at the root, so New File and
      // New Folder are reachable without first finding a row to press.
      .on_mouse_down("right", (e, cx) => {
        const fill = 8 + rows.length * TREE_ROW;
        if ((e.local_position?.y ?? 0) <= fill) return;
        cx.stop_propagation();
        ws.selected = null;
        openRowMenu(ws, { path: root, rel: "", name: nameOf(root) ?? root, dir: true, parent: root, parentLabel: "" }, root, cx);
      })
      .when(empty, (e) => e.child(div().p(8).text_size(11).text_color(t.dim)
        .child(ws.folders.get(root)?.loading ? "Loading…" : ws.folders.get(root)?.error ?? "This folder is empty."))))
    .child(Scrollbar.vertical("ws-tree").absolute().inset_0());

  if (!showOutline) return v_flex().flex_1().min_h(0).child(head).child(treePane);

  const outlineTree = buildOutlineTree(outlineHeadings);
  const outlineRows = flattenOutlineTree(outlineTree, ws.outlineCollapsed);
  const cursorPos = tab?.state ? (tab.state.selected_range()?.start ?? 0) : 0;
  const activeIdx = activeOutlineIndex(outlineHeadings, cursorPos);
  const activeHeading = activeIdx >= 0 ? outlineHeadings[activeIdx] : null;

  const room = Math.max(90, (ws.columnHeight ?? 600) - 34 - 24 - (SPLIT + 1));
  const clampOutline = (h) => Math.round(Math.max(80, Math.min(Math.max(80, room - 80), h)));
  const outlineH = clampOutline(ws.outlineHeight || room * 0.36);

  const levelColor = (lvl) => lvl === 1 ? t.accent : lvl === 2 ? t.ansi4 : lvl === 3 ? t.ansi6 : t.dim;
  const outlineBar = h_flex().id("ws-sec-outline").h(24).flex_none().px(10).gap(5).items_center().cursor_pointer()
    .border_t(1).border_color(t.border)
    .hover((s) => s.bg(t.hover))
    .on_click((_e, cx) => { ws.folds = { ...(ws.folds ?? {}), outline: !outlineOpen }; ws.keep(); cx.notify(); })
    .child(svg(ICON(`chevron-${outlineOpen ? "down" : "right"}`)).size(10).flex_none().text_color(t.dim))
    .child(div().text_size(11).font_semibold().text_color(t.muted).child(`Outline${outlineHeadings.length ? `  ${outlineHeadings.length}` : ""}`))
    .child(div().flex_1())
    .when(outlineOpen && outlineTree.some((n) => n.children.length > 0), (e) => e
      .child(div().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(ws.iconButton("ws-outline-collapse", "collapse-all",
          ws.outlineCollapsed.size ? "Expand All Headings" : "Collapse All Headings",
          (_e, cx) => {
            cx.stop_propagation();
            if (ws.outlineCollapsed.size) ws.outlineCollapsed.clear();
            else for (const h of outlineHeadings) ws.outlineCollapsed.add(`${h.line}:${h.offset}`);
            cx.notify();
          }))));

  const outlineRow = (r) => {
    const active = activeHeading && activeHeading.offset === r.offset && activeHeading.line === r.line;
    return h_flex().id(`ws-ol-${r.id}`).h(22).flex_none().pl(8 + r.depth * 12).pr(8).gap(4).items_center().cursor_pointer()
      .when(active, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => ws.jumpToOffset(tab, r.offset, r.endOffset, cx))
      .child(r.hasChildren
        ? div().w(12).h(16).flex_none().flex().items_center().justify_center()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => {
            cx.stop_propagation();
            if (ws.outlineCollapsed.has(r.id)) ws.outlineCollapsed.delete(r.id);
            else ws.outlineCollapsed.add(r.id);
            cx.notify();
          })
          .child(svg(ICON(`chevron-${r.collapsed ? "right" : "down"}`)).size(9).text_color(t.dim))
        : div().w(12).flex_none())
      .child(div().w(18).flex_none().text_size(9.5).font_semibold().text_color(levelColor(r.level)).child(`H${r.level}`))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(active ? t.foreground : t.muted).child(r.title));
  };

  const outlineBody = v_flex().flex_none().h(outlineH).min_h(0).relative()
    .child(v_flex().id("ws-outline").absolute().inset_0().overflow_y_scroll().py(3)
      .children(outlineRows.map(outlineRow))
      .when(!outlineRows.length, (e) => e.child(div().px(10).py(6).text_size(11).text_color(t.dim).child("No headings in this Markdown file."))))
    .child(Scrollbar.vertical("ws-outline").absolute().inset_0());

  return v_flex().flex_1().min_h(0).child(head)
    .child(treePane)
    .when(outlineOpen, (e) => e.child(ws.divider("ws-split-outline", "y", (dy, cx) => {
      const h = clampOutline((ws.drag?.base ?? outlineH) - dy / zoomOf());
      if (h !== ws.outlineHeight) { ws.outlineHeight = h; cx.notify(); }
    }, t, { base: outlineH })))
    .child(outlineBar)
    .when(outlineOpen, (e) => e.child(outlineBody));
}
