// The Files view's own overlays, opened as overlays of this mod with props { role }:
//   role: "file-name"  -> the new file / new folder / rename name dialog
//   role: "file-menu"  -> the tree row's right-click menu
// They run the change and then tell the live workspace to refresh via `run`, so
// the tree, the open tabs and the disk stay in step.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, openOverlay, theme, run, notify, window } from "herdr";
import { nameOf, joinPath, dirOf } from "./tree.js";
import { checkName, createEntry, renameEntry, revealInFileManager } from "./file-actions.js";

const ICON = (name) => `mods/ac-workspace/icons/${name}.svg`;

function tell(event) {
  run("ac-workspace.fileevent:" + JSON.stringify(event));
}

// ---- the name dialog

export class FileName {
  init(cx) {
    const p = props() ?? {};
    this.action = p.action; // "new-file" | "new-folder" | "rename"
    this.parent = p.parent; // folder the item sits in (rename: its current parent)
    this.from = p.path; // rename: the full old path
    this.on = p.on ?? null;
    const value = this.action === "rename" ? (p.name ?? "") : "";
    this.input = InputState.new({ value });
    this.input.on("change", (_e, cx) => { this.error = null; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.confirm(cx));
    this.handle = cx.focus_handle();
    if (value) this.input.set_selected_range({ start: 0, end: value.length });
    this.input.focus();
    cx.timer.after(500, () => this.input.focus());
  }

  confirm(cx) {
    if (this.busy) return;
    const p = props() ?? {};
    const name = this.input.value().trim();
    const problem = checkName(name);
    if (problem) { this.error = problem; cx.notify(); return; }
    const path = joinPath(this.parent, name);
    if (this.action === "rename" && path === this.from) { closeOverlay(p.overlay); return; }
    this.busy = true; this.error = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (this.action === "rename") {
          await renameEntry(this.from, path, this.on);
          tell({ op: "rename", from: this.from, path, parent: this.parent, on: this.on });
        } else {
          const isDir = this.action === "new-folder";
          await createEntry(path, isDir, this.on);
          tell({ op: "new", path, parent: this.parent, dir: isDir, on: this.on });
        }
        closeOverlay(p.overlay);
      } catch (e) {
        this.busy = false;
        this.error = String(e?.message ?? e);
        cx.notify();
      }
    });
  }

  render() {
    const t = theme(), a = this.action;
    const title = a === "rename" ? "Rename" : a === "new-folder" ? "New folder" : "New file";
    const label = a === "rename" ? "New name" : "Name";
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1()
      .border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    return v_flex().id("ws-file-name").track_focus(this.handle).size_full().min_h(0).p(18)
      .bg(t.popover).text_color(t.foreground).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.stop_propagation();
      })
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().child(title))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(div().pt(8).pb(2).text_size(11.5).text_color(t.dim)
        .child(`In ${props()?.parentLabel ?? nameOf(this.parent) ?? this.parent}`))
      .child(div().pt(12).pb(6).text_size(11.5).text_color(t.dim).child(label))
      .child(Input.new(this.input).h(36).px(10).rounded(9).border_1().border_color(t.input)
        .bg(t.background).text_size(12.8).text_color(t.foreground))
      .when(Boolean(this.error), (el) => el.child(div().pt(10).text_size(12).text_color(t.ansi1).child(this.error)))
      .child(div().flex_1())
      .child(h_flex().pt(16).gap(8).justify_end()
        .child(button("wsfn-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
        .child(button("wsfn-ok", this.busy ? "Working…" : (a === "rename" ? "Rename" : "Create"), true, (_e, cx) => this.confirm(cx))));
  }
}

// ---- the right-click menu

// The file manager's own name on this platform, so the row doesn't say "Finder" on Windows.
const fileManagerLabel = () => window()?.platform === "windows" ? "Show in Explorer" : window()?.platform === "linux" ? "Open in File Manager" : "Reveal in Finder";

// `on` is the machine the tree reads: a remote one has no local file manager or terminal
// to open its paths in, so those rows are left out rather than failing on a press.
export function items(target, on = null) {
  const tg = target ?? {}, local = !on;
  // A directory is searched in place; a file searches the folder it sits in.
  const label = tg.dir ? "Find in Folder…" : "Find in This Folder…";
  return [
    { id: "find-in-folder", label, icon: "search" },
    ...(local ? [{ id: "open-folder", label: fileManagerLabel(), icon: "folder-open" }] : []),
    ...(local ? [{ id: "open-terminal", label: "Open Terminal Here", icon: "terminal" }] : []),
    { sep: true },
    { id: "new-file", label: "New File…", icon: "file-plus" },
    { id: "new-folder", label: "New Folder…", icon: "folder-plus" },
    { sep: true },
    { id: "rename", label: "Rename…", icon: "rename" },
    { id: "copy", label: "Copy Path", icon: "copy" },
    { id: "copy-relative", label: "Copy Relative Path", icon: "copy" },
    { sep: true },
    { id: "delete", label: "Delete", icon: "trash", danger: true },
  ];
}

// The popup's height: one 30px row each and 9px a separator, plus the menu's padding.
export const menuHeight = (list) => 10 + list.reduce((n, it) => n + (it.sep ? 9 : 30), 0);

export class FileMenu {
  init(cx) {
    const p = props() ?? {};
    this.target = p.target ?? {};
    this.items = items(this.target, p.on ?? null);
    this.at = -1;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  openName(action, cx) {
    const p = props() ?? {}, tg = this.target;
    closeOverlay(p.overlay);
    openOverlay({ mod: "ac-workspace", kind: "dialog", width: 400, height: 230,
      props: { role: "file-name", action, parent: tg.parent, path: tg.path, name: tg.name,
        on: p.on ?? null, root: p.root, parentLabel: tg.parentLabel } });
  }

  remove(cx) {
    const p = props() ?? {}, tg = this.target;
    closeOverlay(p.overlay);
    const event = { op: "delete", path: tg.path, parent: tg.parent, on: p.on ?? null };
    openOverlay({ mod: "confirm", kind: "dialog", width: 420, height: 190, props: {
      title: `Delete ${nameOf(tg.path)}?`,
      detail: tg.dir ? "This removes the folder and everything inside it from disk." : "This removes the file from disk.",
      command: { name: `ac-workspace.filedelete:${JSON.stringify(event)}` },
    } });
  }

  choose(i, cx) {
    const it = this.items[i], p = props() ?? {}, tg = this.target;
    if (!it || it.sep || this.busy) return;
    if (it.id === "find-in-folder") {
      const tg = this.target;
      const folder = tg.dir ? tg.path : tg.parent;
      closeOverlay(p.overlay);
      if (folder) run("ac-workspace.search-in:" + folder);
      return;
    }
    if (it.id === "new-file") return this.openName("new-file", cx);
    if (it.id === "new-folder") return this.openName("new-folder", cx);
    if (it.id === "rename") return this.openName("rename", cx);
    if (it.id === "copy") {
      cx.write_to_clipboard(tg.path);
      closeOverlay(p.overlay);
      notify({ title: "Path copied", body: tg.path, level: "success", timeout: 2000 });
      return;
    }
    // Relative to the tree's root, which is the repository the Files view lists.
    if (it.id === "copy-relative") {
      const root = String(p.root ?? "").replace(/[/\\]+$/, "");
      const rel = root && tg.path.startsWith(root) ? tg.path.slice(root.length).replace(/^[/\\]/, "") : tg.path;
      cx.write_to_clipboard(rel);
      closeOverlay(p.overlay);
      notify({ title: "Relative path copied", body: rel, level: "success", timeout: 2000 });
      return;
    }
    if (it.id === "open-folder") {
      closeOverlay(p.overlay);
      cx.spawn(async () => {
        try { await revealInFileManager(tg.path, tg.dir); }
        catch (e) { notify({ title: "Couldn't open the file manager", body: String(e?.message ?? e), level: "error" }); }
      });
      return;
    }
    // A terminal starts where the row is: in the folder itself, or beside the file.
    if (it.id === "open-terminal") {
      const folder = tg.dir ? tg.path : (tg.parent || dirOf(tg.path));
      closeOverlay(p.overlay);
      if (!folder) return;
      // The space that pressed it: a real id only, the placeholder would create elsewhere.
      const space = p.space && !String(p.space).startsWith("*") ? p.space : null;
      run("tab.new", space ? { folder, space } : { folder });
      return;
    }
    if (it.id === "delete") return this.remove(cx);
  }

  move(step) {
    const n = this.items.length;
    for (let k = 1; k <= n; k++) {
      const i = (this.at + step * k + n * 2) % n;
      if (!this.items[i].sep) { this.at = i; return; }
    }
  }

  render(cx) {
    const t = theme();
    return v_flex().id("ws-file-menu").track_focus(this.handle).w_full().min_h(0).p(5)
      .bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.move(1);
        else if (e.key === "up") this.move(-1);
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.stop_propagation(); cx.notify();
      })
      .children(this.items.map((it, i) => it.sep
        ? div().mx(7).my(4).h(1).flex_none().bg(t.border)
        : h_flex().id(`wsm-${i}`).h(30).flex_none().px(8).gap(9).rounded(7).items_center().cursor_pointer()
          .text_color(it.danger ? t.ansi1 : t.foreground)
          .when(i === this.at, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.choose(i, cx))
          .child(svg(ICON(it.icon)).size(14).flex_none().text_color(it.danger ? t.ansi1 : t.muted))
          .child(div().flex_1().min_w(0).truncate().child(it.label))));
  }
}

const isAbsPath = (p) => p.startsWith("/") || /^[A-Za-z]:[/\\]/.test(p);

const stripSlash = (p) => String(p ?? "").replace(/[/\\]+$/, "");

const relativeToRoot = (fullPath, root) => {
  const cleanRoot = stripSlash(root);
  if (!cleanRoot) return null;
  if (fullPath === cleanRoot) return "";
  if (fullPath.startsWith(cleanRoot + "/") || fullPath.startsWith(cleanRoot + "\\")) {
    return fullPath.slice(cleanRoot.length + 1);
  }
  return null;
};

export function tabCopyPaths(tab, roots = []) {
  const raw = String(tab?.path ?? "");
  if (!raw) return { fullPath: "", relPath: "" };
  const candidates = [tab?.root, ...(Array.isArray(roots) ? roots : [roots])].filter(Boolean);
  if (isAbsPath(raw)) {
    for (const r of candidates) {
      const rel = relativeToRoot(raw, r);
      if (rel !== null) return { fullPath: raw, relPath: rel || raw };
    }
    return { fullPath: raw, relPath: raw };
  }
  const rel = raw.replace(/^[/\\]+/, "");
  const root = stripSlash(candidates[0] ?? "");
  const fullPath = root && rel ? `${root}/${rel}` : rel;
  return { fullPath, relPath: rel };
}

// An editor tab's right-click menu: the tab bar's own items, next to Close. It only asks; the
// copy that draws the workspace pins and closes, through ac-workspace.tab-<action>.
export function tabMenuItems(tab) {
  const pinned = typeof tab?.pinned === "number";
  const list = [
    { id: pinned ? "unpin" : "pin", label: pinned ? "Unpin Tab" : "Pin Tab", icon: pinned ? "pin-off" : "pin" },
    { sep: true },
    { id: "close", label: "Close" },
    { id: "close-others", label: "Close Others", icon: "collapse-all" },
  ];
  if (tab?.path) {
    list.push(
      { sep: true },
      { id: "copy-path", label: "Copy Path", icon: "copy" },
      { id: "copy-relative", label: "Copy Relative Path", icon: "copy" },
    );
  }
  return list;
}

export class TabMenu {
  init(cx) {
    this.items = tabMenuItems(props()?.tab);
    this.at = -1;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  choose(i, cx) {
    const it = this.items[i], p = props() ?? {};
    if (!it || it.sep) return;
    if (it.id === "copy-path" || it.id === "copy-relative") {
      const { fullPath, relPath } = tabCopyPaths(p.tab, p.roots);
      const text = it.id === "copy-relative" ? relPath : fullPath;
      cx.write_to_clipboard(text);
      closeOverlay(p.overlay);
      notify({ title: it.id === "copy-relative" ? "Relative path copied" : "Path copied", body: text, level: "success", timeout: 2000 });
      return;
    }
    closeOverlay(p.overlay);
    if (it.id === "close") return run(`ac-workspace.tab-close:${p.id}`);
    if (it.id === "close-others") return run(`ac-workspace.tab-close-others:${p.id}`);
    run(`ac-workspace.tab-pin:${p.id}`);
  }

  move(step) {
    const n = this.items.length;
    for (let k = 1; k <= n; k++) {
      const i = (this.at + step * k + n * 2) % n;
      if (!this.items[i].sep) { this.at = i; return; }
    }
  }

  render(cx) {
    const t = theme();
    return v_flex().id("ws-tab-menu").track_focus(this.handle).w_full().min_h(0).p(5)
      .bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.move(1);
        else if (e.key === "up") this.move(-1);
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.stop_propagation(); cx.notify();
      })
      .children(this.items.map((it, i) => it.sep
        ? div().mx(7).my(4).h(1).flex_none().bg(t.border)
        : h_flex().id(`wstm-${i}`).h(30).flex_none().px(8).gap(9).rounded(7).items_center().cursor_pointer()
          .text_color(t.foreground)
          .when(i === this.at, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.choose(i, cx))
          .when(Boolean(it.icon), (el) => el.child(svg(ICON(it.icon)).size(14).flex_none().text_color(t.muted)))
          .child(div().flex_1().min_w(0).truncate().child(it.label))));
  }
}

// Editor context menu for common code/link navigation actions.
export function editorMenuItems(opts = {}) {
  const list = [];
  if (opts.isGo) {
    list.push(
      { id: "go-def", label: "Go to Definition", key: "F12", cmd: "ac-workspace.go-def" },
      { id: "go-impl", label: "Go to Implementation", key: "⌘F12", cmd: "ac-workspace.go-impl" },
      { id: "go-refs", label: "Find All References", key: "⇧F12", cmd: "ac-workspace.go-refs" },
    );
    if (opts.hasBack) {
      list.push(
        { sep: true },
        { id: "go-back", label: "Navigate Back", key: "⌃⇧X", cmd: "ac-workspace.go-back" },
      );
    }
  } else if (opts.isMd) {
    list.push(
      { id: "md-follow-link", label: "Follow Link", key: "F12", cmd: "ac-workspace.md-follow-link" },
      { id: "md-toggle", label: "Toggle Preview / Source", key: "⌘⇧V", cmd: "ac-workspace.md-toggle" },
    );
  }
  return list;
}

export class EditorMenu {
  init(cx) {
    this.items = editorMenuItems(props()?.editor);
    this.at = -1;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  choose(i) {
    const it = this.items[i], p = props() ?? {};
    if (!it || it.sep || !it.cmd) return;
    closeOverlay(p.overlay);
    run(it.cmd);
  }

  move(step) {
    const n = this.items.length;
    for (let k = 1; k <= n; k++) {
      const i = (this.at + step * k + n * 2) % n;
      if (!this.items[i].sep) { this.at = i; return; }
    }
  }

  render(cx) {
    const t = theme();
    return v_flex().id("ws-editor-menu").track_focus(this.handle).w_full().min_h(0).p(5)
      .bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.move(1);
        else if (e.key === "up") this.move(-1);
        else if (e.key === "enter") this.choose(this.at);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.stop_propagation(); cx.notify();
      })
      .children(this.items.map((it, i) => it.sep
        ? div().mx(7).my(4).h(1).flex_none().bg(t.border)
        : h_flex().id(`wsem-${i}`).h(30).flex_none().px(8).gap(9).rounded(7).items_center().cursor_pointer()
          .text_color(t.foreground)
          .when(i === this.at, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click(() => this.choose(i))
          .child(div().flex_1().min_w(0).truncate().child(it.label))
          .when(Boolean(it.key), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(it.key)))));
  }
}

// Source control row's right-click menu: file/folder actions plus Add to .gitignore.
export function changeMenuItems(target) {
  const tg = target ?? {};
  if (tg.kind === "dir") {
    const n = tg.entries?.length ?? 0;
    const out = [];
    if (tg.side === "index") out.push({ id: "unstage", label: `Unstage ${n} Changes`, icon: "minus" });
    else if (n > 0) out.push({ id: "stage", label: `Stage ${n} Changes`, icon: "plus" });
    if (tg.side !== "conflict" && n > 0) out.push({ id: "discard", label: `Discard ${n} Changes…`, icon: "discard", danger: true });
    if (out.length) out.push({ sep: true });
    out.push({ id: "add-to-gitignore", label: "Add Folder to .gitignore", icon: "file-plus" });
    out.push({ sep: true });
    out.push({ id: "copy-relative", label: "Copy Relative Path", icon: "copy" });
    out.push({ id: "copy-path", label: "Copy Path", icon: "copy" });
    return out;
  }
  const out = [];
  if (tg.status !== "D") out.push({ id: "open-file", label: "Open File", icon: "go-to-file" });
  if (tg.side !== "conflict") out.push({ id: "open-diff", label: "Open Changes", icon: "file" });
  if (out.length) out.push({ sep: true });
  if (tg.side === "index") out.push({ id: "unstage", label: "Unstage Changes", icon: "minus" });
  else out.push({ id: "stage", label: tg.side === "conflict" ? "Mark as Resolved (Stage)" : "Stage Changes", icon: "plus" });
  if (tg.side !== "conflict") {
    out.push({ id: "discard", label: tg.side === "index" ? "Discard Staged Changes…" : "Discard Changes…", icon: "discard", danger: true });
  }
  out.push({ sep: true });
  out.push({ id: "add-to-gitignore", label: "Add to .gitignore", icon: "file-plus" });
  out.push({ sep: true });
  out.push({ id: "copy-relative", label: "Copy Relative Path", icon: "copy" });
  out.push({ id: "copy-path", label: "Copy Path", icon: "copy" });
  return out;
}

export class ChangeMenu {
  init(cx) {
    const p = props() ?? {};
    this.target = p.target ?? {};
    this.items = changeMenuItems(this.target);
    this.at = -1;
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  choose(i, cx) {
    const it = this.items[i], p = props() ?? {}, tg = this.target;
    if (!it || it.sep) return;
    const rel = String(tg.path ?? "").replace(/^[/\\]+/, "");
    const root = String(tg.root ?? "").replace(/[/\\]+$/, "");
    const fullPath = root && rel ? `${root}/${rel}` : rel;
    if (it.id === "copy-relative") {
      cx.write_to_clipboard(rel);
      closeOverlay(p.overlay);
      notify({ title: "Relative path copied", body: rel, level: "success", timeout: 2000 });
      return;
    }
    if (it.id === "copy-path") {
      cx.write_to_clipboard(fullPath);
      closeOverlay(p.overlay);
      notify({ title: "Path copied", body: fullPath, level: "success", timeout: 2000 });
      return;
    }
    const entries = tg.kind === "dir"
      ? (it.id === "add-to-gitignore" ? [{ path: rel, dir: true }] : (tg.entries ?? []))
      : [{ path: tg.path, from: tg.from ?? null, side: tg.side ?? "worktree", status: tg.status, fresh: tg.fresh ?? false }];
    const actionMap = {
      "open-file": { action: "open-file", file: entries[0] },
      "open-diff": { action: "open-diff", file: entries[0] },
      stage: { action: "stage", entries },
      unstage: { action: "unstage", entries },
      discard: { action: "discard", entries },
      "add-to-gitignore": { action: "ignore", entries },
    };
    const payload = actionMap[it.id];
    closeOverlay(p.overlay);
    if (payload) run(`ac-workspace.git-file:${JSON.stringify(payload)}`);
  }

  move(step) {
    const n = this.items.length;
    for (let k = 1; k <= n; k++) {
      const i = (this.at + step * k + n * 2) % n;
      if (!this.items[i].sep) { this.at = i; return; }
    }
  }

  render(cx) {
    const t = theme();
    return v_flex().id("ws-change-menu").track_focus(this.handle).w_full().min_h(0).p(5)
      .bg(t.popover).text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.move(1);
        else if (e.key === "up") this.move(-1);
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.stop_propagation(); cx.notify();
      })
      .children(this.items.map((it, i) => it.sep
        ? div().mx(7).my(4).h(1).flex_none().bg(t.border)
        : h_flex().id(`wscm-${i}`).h(30).flex_none().px(8).gap(9).rounded(7).items_center().cursor_pointer()
          .text_color(it.danger ? t.ansi1 : t.foreground)
          .when(i === this.at, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.choose(i, cx))
          .child(svg(ICON(it.icon)).size(14).flex_none().text_color(it.danger ? t.ansi1 : t.muted))
          .child(div().flex_1().min_w(0).truncate().child(it.label))));
  }
}
