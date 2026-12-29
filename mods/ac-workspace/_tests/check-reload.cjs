// Behaviour checks for "the disk moved under an open tab": an untouched tab follows the disk,
// a tab with unsaved edits is marked instead of overwritten, and a save over a moved disk is
// refused until the person picks a side. The Workspace class is loaded against stubs, so this
// runs the real reloadChangedTabs/applyText/write paths, not a re-implementation.
//   node mods/ac-workspace/_tests/check-reload.cjs
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const vm = require("vm");

const here = __dirname;
const read = (name) => fs.readFileSync(path.join(here, "..", name), "utf8");
const stripModule = (src) =>
  src
    .replace(/^import\s+[\s\S]*?\s+from\s+["'][^"']+["'];?\r?\n/gm, "")
    .replace(/^export\s+(?!default\s+)/gm, "");

// The disk, as the mod sees it.
const disk = new Map();
let execCalls = 0;
const notify = { count: 0 };

const el = (kind, src) => {
  const node = { kind, src, children: [], text: "", events: {}, attrs: {} };
  const self = {
    id: (v) => { node.attrs.id = v; return self; }, child: (c) => { node.children.push(c); return self; },
    children: (cs) => { node.children.push(...cs); return self; }, get node() { return node; },
    on_click: (f) => { node.events.on_click = f; return self; },
    on_mouse_down: (b, f) => { node.events[`down_${b}`] = f; return self; },
    on_hover: (f) => { node.events.on_hover = f; return self; },
    on_size_change: (f) => { node.events.on_size_change = f; return self; },
    on_key_down: (f) => { node.events.on_key_down = f; return self; },
    on_action: (a, f) => { node.events[`action_${a}`] = f; return self; },
    on_drop: () => self, on_mouse_move: () => self, on_mouse_up: () => self,
    on_window_mouse_move: () => self, on_window_mouse_up: () => self,
    on_scroll_wheel: () => self, on_pinch: () => self, on_selection_change: () => self,
    track_focus: () => self, track_scroll: () => self, drag_paths: () => self,
    hover: () => self, when: (c, f) => (c ? f(self) : self), tooltip: () => self,
    transition: () => self, loop: () => self, frames: () => self, spin: () => self,
    highlight_range: () => self, scrollable: () => self, selectable: () => self,
    raw_html: () => self, absolute: () => self, relative: () => self, flex_none: () => self,
    viewport_from_layout: () => self, flex_1: () => self, size_full: () => self,
  };
  return new Proxy(self, { get: (t, k) => (k in t ? t[k] : (typeof k === "string" ? () => self : undefined)) });
};

const cx = {
  focus_handle: () => ({ focus() {}, is_focused: () => false, blur() {} }),
  notify: () => { notify.count++; },
  spawn: async (fn) => { const p = fn(cx); if (p && p.then) await p; },
  timer: { every: () => {}, after: (ms, fn) => {}, },
  bind_keys: () => {}, stop_propagation: () => {},
};

const env = {
  View: class {}, div: el, h_flex: () => el("h_flex"), v_flex: () => el("v_flex"), svg: (s) => el("svg", s), image: (s) => el("image", s),
  InputState: { new: () => ({ on() {}, value: () => "", set_value() {}, focus() {} }) },
  Input: { new: () => el("input") }, Editor: { new: () => el("editor") },
  EditorState: {
    new: ({ value }) => {
      const state = {
        _v: value ?? "",
        on(ev, fn) { (this._h ??= {})[ev] = fn; }, value() { return this._v; },
        set_value(v) { const was = this._v; this._v = v; if (was !== v) this._h?.change?.({}, cx); },
        focus() {}, blur() {}, release() {},
      };
      return state;
    },
  },
  TextView: { markdown: (id) => el("markdown") }, Scrollbar: { vertical: (id) => el("scrollbar") },
  ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
  VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) },
  v_virtual_list: () => el("v_virtual_list"),
  exec: async (cmd, args) => { execCalls++; return { code: 0, stdout: "", stderr: "" }; },
  readTextFile: async (p) => (disk.has(p) ? disk.get(p) : null),
  writeTextFile: async (p, text, expected) => {
    const now = disk.has(p) ? disk.get(p) : null;
    if (expected !== undefined && expected !== now) throw new Error("the file changed on disk");
    disk.set(p, text);
    return null;
  },
  watchFolder: () => ({ then() {}, cancel() {} }),
  theme: () => new Proxy({}, { get: () => "#808080" }),
  settings: () => ({ zoom: 1, font_family: "Mono" }),
  notify: () => {}, run: () => {}, focused: () => ({}), nextCommand: async () => { for (;;) await new Promise(() => {}); },
  checking: () => false, props: () => ({}), shared: () => null, setShared: () => {},
  openOverlay: (o) => { env.lastOverlay = o; }, pickFolder: async () => null,
  spaces: () => [{ id: "s1", active: true, folder: "/repo" }],
  appHome: () => "/tmp/herdr-test",
  localStorage: { _s: new Map(), getItem(k) { return this._s.get(k) ?? null; }, setItem(k, v) { this._s.set(k, v); }, removeItem(k) { this._s.delete(k); } },
  git: {
    shouldScan: () => false, repository: async () => "/repo", scanRepositories: async () => [], readRepositoryRows: async () => ({}),
    worktreeDiff: async (_root, _on, file, _hasHead, side) => env._diffFn(file, side),
    shapeDiff: (lines) => ({ rows: lines.map((text, i) => ({ kind: text[0] === "+" ? "+" : " ", number: i + 1, text })), pairs: [], widest: 80, longest: 80, leftWidest: 40, rightWidest: 40, gutter: 4 }),
  },
  _diffFn: () => ({ lines: ["@@ -1,1 +1,1 @@", "+init"], truncated: false }),
  syncOf: () => null, FileName: class {}, FileMenu: class {}, TabMenu: class {}, EditorMenu: class {}, ChangeMenu: class {},
  items: () => [], menuHeight: () => 0, tabMenuItems: () => [], removeEntry: async () => {},
  Graph: class { init() {} pane() { return el("graph"); } refresh() {} dismissHover() {} },
  graphHooks: { state: null, onDiff: null, showChanges: null, onOpenFile: null },
  KEYS: { changed: "ac-workspace.gitChanged" },
  search: { blankOptions: () => ({ case: false, word: false, regex: false }), findAll: () => [] },
  Services: class { init() {} render() { return el("services"); } },
  perform: () => {}, openDialog: () => {}, silentValues: () => ({}), GraphRole: class {},
};

const wrap = (file, names) => `(() => {\n${stripModule(read(file))}\nObject.assign(globalThis, { ${names.join(", ")} });\n})();`;
const context = vm.createContext({ ...env, console, setTimeout, clearTimeout, Buffer, fs: { mkdir: async () => {}, rm: async () => {}, writeFile: async () => {}, unlink: async () => {} }, globalThis: null });
context.globalThis = context;
vm.runInContext([
  wrap("model.js", ["location", "placeKey", "normPath", "shouldReloadTab", "shouldReloadDiffTab", "shouldCloseDiffTab", "changeStamp", "changedPaths", "gitError", "needsEditor", "tokenize", "familyOf", "markdownRow", "isMarkdownPath"]),
  wrap("conflicts.js", ["parseConflicts", "conflictResolutionEdit", "resolveAllConflictsText", "activeConflictIndex"]),
  wrap("store.js", ["STORE", "readBuckets", "loadBucket", "saveBucket", "tabOrder", "nextPinPlace"]),
  wrap("tree.js", ["listFolder", "joinPath", "nameOf", "dirOf", "ancestorsOf", "changedTree", "relativeTo", "changesUnder"]),
  wrap("diff-view.js", ["diffSplitEnabled", "copyDiffSelection", "selectAllDiff", "diffBody", "vscodeSyntaxPalette", "DIFF_SPLIT_MIN_WIDTH"]),
  wrap("image-cache.js", ["isImagePath", "extOf", "clearImageCache", "uncacheImage", "uncacheTabImages", "cacheDiskImage", "loadDiffImages"]),
  wrap("changes-view.js", ["changesView", "stageEntries", "unstageEntries", "discardEntries"]),
  wrap("file-tree-view.js", ["fileTree"]),
  wrap("search-view.js", ["searchView", "findBar"]),
  wrap("editor-bars.js", ["mdToolbar", "goToolbar", "conflictBar", "goHoverCardView", "goRefsPanelView"]),
  stripModule(read("main.js")).replace(/export default class WorkspaceMod/, "globalThis.WorkspaceMod = class WorkspaceMod"),
].join("\n"), context, { filename: "main.js" });

const mod = new context.WorkspaceMod();
mod.init({}, cx);
const ws = mod.workspace;

// A tab as openFile leaves it, with its text loaded.
const openTab = (p, text) => {
  disk.set(p, text);
  const tab = { kind: "file", key: `file::${p}`, path: p, on: null, text, saved: text, state: null, error: null, preview: null, rendered: false };
  ws.tabs = [...ws.tabs, tab];
  ws.active = tab.key;
  ws.makeEditor(tab);
  return tab;
};

(async () => {
  // 1. A clean tab follows the disk.
  let tab = openTab("/repo/a.txt", "one\n");
  disk.set("/repo/a.txt", "one\nTWO\n");
  ws.reloadChangedTabs(cx, ["/repo/a.txt"], null);
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(tab.state.value(), "one\nTWO\n", "a clean tab takes the disk's text");
  assert.strictEqual(tab.saved, "one\nTWO\n", "its saved text follows too, so it is not dirty");
  assert.strictEqual(tab.dirty, false, "reading the disk does not make it dirty");
  assert.strictEqual(tab.stale, null, "a followed tab is not stale");

  // 2. A tab with unsaved edits is never overwritten: it is marked instead.
  tab = openTab("/repo/b.txt", "keep\n");
  tab.state.set_value("keep\nMY EDIT\n");
  assert.strictEqual(tab.dirty, true, "typing makes the tab dirty");
  disk.set("/repo/b.txt", "keep\nDISK MOVED\n");
  ws.reloadChangedTabs(cx, ["/repo/b.txt"], null);
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(tab.state.value(), "keep\nMY EDIT\n", "the unsaved edit survives a disk change");
  assert.strictEqual(tab.stale, "disk", "the tab says the disk moved");
  assert.strictEqual(tab.dirty, true, "and it is still dirty");

  // 3. Saving over a moved disk is refused, and says so rather than silently overwriting.
  ws.write(tab, cx);
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(disk.get("/repo/b.txt"), "keep\nDISK MOVED\n", "a refused save leaves the disk alone");
  assert.ok(tab.error && /Not saved/.test(tab.error), "the refused save is reported");
  assert.strictEqual(tab.stale, "disk", "and the tab stays marked");

  // 4. Overwrite puts the tab's own text on the disk when the person asks for it.
  ws.overwrite(tab, cx);
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(disk.get("/repo/b.txt"), "keep\nMY EDIT\n", "overwrite writes the tab's text");
  assert.strictEqual(tab.dirty, false, "and clears the dirty mark");
  assert.strictEqual(tab.stale, null, "and the stale mark");

  // 5. A clean tab whose disk came back to its own text loses the mark again.
  tab = openTab("/repo/c.txt", "same\n");
  tab.stale = "disk";
  ws.reloadChangedTabs(cx, ["/repo/c.txt"], null);
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(tab.stale, null, "a tab the disk agrees with again is not stale");

  // 6. A deleted file is marked gone, not left showing text the disk no longer has.
  tab = openTab("/repo/d.txt", "here\n");
  disk.delete("/repo/d.txt");
  ws.reloadChangedTabs(cx, ["/repo/d.txt"], null);
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(tab.stale, "gone", "a deleted file is marked gone");
  assert.strictEqual(tab.state.value(), "here\n", "and its text is left for the person to see");

  // 6b. When a "gone" file reappears on disk (e.g. atomic save), reloadTab recovers it.
  disk.set("/repo/d.txt", "reappeared\n");
  tab.error = "This file is gone.";
  ws.reloadTab(tab, cx);
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(tab.stale, null, "reloadTab clears gone stale state");
  assert.strictEqual(tab.error, null, "reloadTab clears error state");
  assert.strictEqual(tab.state.value(), "reappeared\n", "reloadTab loads the new disk content");

  // 7. Another machine's path does not reload a local tab.
  tab = openTab("/repo/e.txt", "local\n");
  disk.set("/repo/e.txt", "CHANGED\n");
  ws.reloadChangedTabs(cx, ["/repo/e.txt"], "vps");
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(tab.state.value(), "local\n", "a remote event leaves a local tab alone");

  // 7b. A remote tab is read-only (it belongs to another machine) and never watches locally;
  // its Reload is the only way in, and it takes the text there rather than refusing.
  const remote = { kind: "file", key: "file:vps:/srv/r.txt", path: "/srv/r.txt", on: "vps",
    text: "r\n", saved: "r\n", state: null, error: null, preview: null, rendered: false };
  ws.tabs = [...ws.tabs, remote]; ws.active = remote.key; ws.makeEditor(remote);
  assert.strictEqual(remote.readonly, true, "another machine's file opens read-only");
  disk.set("/srv/r.txt", "r\nNEW\n");
  ws.reloadChangedTabs(cx, ["/srv/r.txt"], null);
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(remote.state.value(), "r\n", "its own machine's changes are not watched here");
  ws.forceReload(remote, cx);
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(remote.state.value(), "r\nNEW\n", "Reload is how a remote tab takes new text");

  // 8. Reload on a dirty tab asks first (never throws the edits away unasked).
  tab = openTab("/repo/f.txt", "f\n");
  tab.state.set_value("f edited\n");
  env.lastOverlay = null;
  ws.reloadTab(tab, cx);
  assert.ok(env.lastOverlay, "reloading a dirty tab opens the confirm dialog");
  assert.ok(env.lastOverlay.props.command.name.startsWith("ac-workspace.reload-confirmed:"), "and it asks for the confirmed reload");

  // 9. An open uncommitted diff tab reloads when its file or stage state changes, updating
  // `tab.file` from `ws.changes` and preserving horizontal scroll; commit diffs stay put.
  ws.root = "/repo";
  ws.hasHead = true;
  ws.ready = true;
  ws.changes = [{ path: "g.txt", status: "A", indexStatus: null, worktreeStatus: "A", fresh: true }];
  env._diffFn = (file, side) => ({ lines: [`@@ -0,0 +1,1 @@`, `+${side}:${file.fresh ? "fresh" : "tracked"}:${file.worktreeStatus}`], truncated: false });
  ws.openDiff({ root: "/repo", on: null, path: "g.txt", side: "worktree", file: ws.changes[0], status: "A" }, cx);
  await new Promise((r) => setTimeout(r, 20));
  const dtab = ws.tabs.find((t) => t.key === "diff::g.txt:work:worktree");
  assert.ok(dtab, "diff tab opened");
  assert.strictEqual(dtab.rows[1].text, "+worktree:fresh:A");
  dtab.hx = { progress: 0.5, left: 40, right: 40 };

  ws.changes = [{ path: "g.txt", status: "A", indexStatus: "A", worktreeStatus: "M", fresh: false }];
  ws.reloadChangedTabs(cx, ["/repo/g.txt"], null);
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(dtab.rows[1].text, "+worktree:tracked:M", "diff tab reloads with updated file metadata");
  assert.deepStrictEqual(dtab.hx, { progress: 0.5, left: 40, right: 40 }, "reload preserves horizontal scroll");

  // Re-clicking an already-open diff tab also refreshes it.
  env._diffFn = () => ({ lines: ["@@ -0,0 +1,1 @@", "+reclicked"], truncated: false });
  ws.openDiff({ root: "/repo", on: null, path: "g.txt", side: "worktree", file: ws.changes[0], status: "M" }, cx);
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(dtab.rows[1].text, "+reclicked", "re-opening an existing diff tab refreshes its rows");

  // Commit diff tabs never reload.
  const ctab = { kind: "diff", key: "diff::g.txt:abc:head", path: "g.txt", root: "/repo", on: null, commit: { hash: "abc" }, rows: [{ kind: "", text: "pinned" }], pairs: [] };
  ws.tabs = [...ws.tabs, ctab];
  ws.reloadChangedTabs(cx, ["/repo/g.txt"], null);
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(ctab.rows[0].text, "pinned", "commit diff tabs do not reload");

  // 10. Committed/gone uncommitted diff tabs are closed by pruneDiffTabs, while commit diffs,
  // other-repo diffs, and files that still have worktree changes stay open.
  ws.openDiff({ root: "/repo", on: null, path: "g.txt", side: "index", file: ws.changes[0], status: "A" }, cx);
  ws.openDiff({ root: "/repo", on: null, path: "other.txt", side: null, file: { path: "other.txt", status: "M" }, status: "M" }, cx);
  const otherRepoDiff = { kind: "diff", key: "diff::x.txt:work:worktree", path: "x.txt", root: "/other-repo", on: null, side: "worktree", rows: [] };
  ws.tabs = [...ws.tabs, otherRepoDiff];

  // Staged-only commit: g.txt still has worktreeStatus "M", other.txt is committed (gone).
  ws.pruneDiffTabs("/repo", null, [{ path: "g.txt", indexStatus: null, worktreeStatus: "M" }], cx);
  assert.ok(!ws.tabs.some((t) => t.key === "diff::g.txt:work:index"), "staged diff tab closes when indexStatus clears");
  assert.ok(ws.tabs.some((t) => t.key === "diff::g.txt:work:worktree"), "worktree diff tab stays open while worktreeStatus remains");
  assert.ok(!ws.tabs.some((t) => t.key === "diff::other.txt:work:head"), "combined diff tab closes when file is committed");
  assert.ok(ws.tabs.some((t) => t.key === ctab.key), "commit history diff tab stays open");
  assert.ok(ws.tabs.some((t) => t.key === otherRepoDiff.key), "other-repo diff tab stays open");

  // Full commit: g.txt is gone from changes.
  ws.pruneDiffTabs("/repo", null, [], cx);
  assert.ok(!ws.tabs.some((t) => t.key === "diff::g.txt:work:worktree"), "worktree diff tab closes after full commit");
  assert.ok(ws.tabs.some((t) => t.key === ctab.key), "commit history diff tab still stays open");

  console.log("ok: reload on disk change (clean follows, dirty marked, save refused, overwrite, gone, remote, confirm, diff)");
})().catch((e) => { console.error(e); process.exit(1); });
