#!/usr/bin/env node
// Headless check for Go Find All References toolbar button, panel rendering, jump, and dismiss.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const MOD_DIR = path.resolve(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(MOD_DIR, f), "utf8");

function stripModule(code) {
  return code
    .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^export\s+default\s+/gm, "")
    .replace(/^export\s+(?!default\s+)/gm, "");
}

function wrap(file, names) {
  return `(() => {\n${stripModule(read(file))}\nObject.assign(globalThis, { ${names.join(", ")} });\n})();`;
}

function element(kind = "div", source = undefined) {
  const kids = [];
  const handlers = {};
  let self;
  const target = {
    kind, source, props: {}, handlers, kids,
    child(c) { if (c != null) kids.push(c); return self; },
    children(arr) { if (Array.isArray(arr)) kids.push(...arr.filter((x) => x != null)); return self; },
    when(cond, fn) { if (cond) fn(self); return self; },
    id(v) { target.id = v; return self; },
    tooltip(v) { target.props.tooltip = v; return self; },
    on_click(fn) { handlers.on_click = fn; return self; },
    on_mouse_down(b, fn) { handlers[`on_mouse_down:${b}`] = fn; return self; },
    on_mouse_up(b, fn) { handlers[`on_mouse_up:${b}`] = fn; return self; },
    on_action(a, fn) { handlers[`on_action:${a}`] = fn; return self; },
    on_hover(fn) { handlers.on_hover = fn; return self; },
  };
  self = new Proxy(target, {
    get(t, k) {
      if (k in t) return t[k];
      if (typeof k === "string") return () => self;
      return undefined;
    },
  });
  return self;
}

const find = (root, id) => {
  if (!root || typeof root !== "object") return null;
  if (root.id === id) return root;
  for (const c of root.kids || []) { const hit = find(c, id); if (hit) return hit; }
  return null;
};

const flatText = (node) => {
  if (node == null) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flatText).join("");
  return (node.kids || []).map(flatText).join("");
};

const theme = () => ({
  background: "#1e1e1e", foreground: "#d4d4d4", chrome: "#252526",
  border: "#333333", accent: "#007acc", muted: "#888888", dim: "#666666",
  hover: "#2a2d2e", selected: "#094771", raised: "#2d2d2d", input: "#3c3c3c",
  popover: "#252526", ansi1: "#f44747", ansi2: "#89d185", ansi3: "#cca700",
});

const cx = {
  notify() {},
  stop_propagation() {},
  bind_keys() {},
  focus_handle: () => ({ focus() {}, is_focused: () => false }),
  spawn(fn) { return fn(cx); },
  timer: { after(_ms, fn) { fn(cx); }, every() {} },
};

const editorState = (text) => {
  let range = { start: 0, end: 0 };
  return {
    value: () => text,
    selected_range: () => range,
    set_selected_range: (r) => { range = { ...r }; },
    focus() {},
    scroll_to_offset() {},
    release() {},
    on() {},
  };
};

const goText = [
  "package main",
  "",
  "import \"fmt\"",
  "",
  "func greet(name string) string {",
  "\treturn \"hello \" + name",
  "}",
  "",
  "func main() {",
  "\tfmt.Println(greet(\"world\"))",
  "\tfmt.Println(greet(\"herdr\"))",
  "}",
  "",
].join("\n");

const mockRefsResponse = {
  ok: true,
  locations: [
    { file: "/repo/main.go", line: 5, col: 6, endLine: 5, endCol: 11, text: "func greet(name string) string {" },
    { file: "/repo/main.go", line: 10, col: 14, endLine: 10, endCol: 19, text: "\tfmt.Println(greet(\"world\"))" },
    { file: "/repo/other.go", line: 8, col: 9, endLine: 8, endCol: 14, text: "\tmsg := greet(\"other\")" },
  ],
  toolchain: { workspaceRoot: "/repo", goVersion: "go1.21.13", goplsSource: "fallback" },
};

const context = vm.createContext({
  console, setTimeout, clearTimeout, Date, Math, JSON, Map, Set, Array, Object, Promise, String, Number, Boolean, Buffer,
  fs: { mkdir: async () => {}, rm: async () => {}, writeFile: async () => {}, unlink: async () => {} },
  View: class View {},
  div: () => element("div"),
  svg: (s) => element("svg", s),
  image: (s) => element("image", s),
  v_flex: () => element("v_flex"),
  h_flex: () => element("h_flex"),
  InputState: { new: () => editorState("") },
  Input: { new: (s) => element("Input", s) },
  EditorState: { new: () => editorState("") },
  Editor: { new: (s) => element("Editor", s) },
  TextView: { markdown: (_id, s) => element("TextView", s) },
  Scrollbar: { vertical: () => element("Scrollbar") },
  ScrollHandle: { new: () => ({}) },
  VirtualListScrollHandle: { new: () => ({}) },
  v_virtual_list: () => element("v_virtual_list"),
  exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  readTextFile: async () => goText,
  writeTextFile: async () => ({ ok: true }),
  watchFolder: () => new Promise(() => {}),
  theme,
  settings: () => ({ font_size: 13, font_family: "Menlo", zoom: 1 }),
  notify: () => {},
  run: () => {},
  focused: () => ({}),
  nextCommand: () => new Promise(() => {}),
  checking: () => true,
  props: () => ({}),
  shared: () => null,
  setShared: () => {},
  openOverlay: () => {},
  spaces: () => [{ id: "s1", active: true, cwd: "/repo" }],
  appHome: () => "/tmp",
  home: () => "/tmp",
  bindKey: () => {},
  git: { shouldScan: () => false, repository: async () => "/repo", scanRepositories: async () => [], readRepositoryRows: async () => ({}) },
  syncOf: () => null,
  ignoredRepositoriesFromSettings: () => [],
  isRepoIgnored: () => false,
  FileName: class {}, FileMenu: class {}, TabMenu: class {}, EditorMenu: class {}, ChangeMenu: class {},
  tabMenuItems: () => [],
  RepoPicker: class {},
  removeEntry: async () => {},
  Graph: class { init() {} pane() { return element("graph"); } refresh() {} dismissHover() {} },
  graphHooks: { state: null, onDiff: null, showChanges: null },
  KEYS: { changed: "ac-workspace.gitChanged" },
  executeAction: () => {},
  silentValues: () => ({}),
  search: { blankOptions: () => ({ case: false, word: false, regex: false }), OPTIONS: [] },
  Services: class { init() {} render() { return element("services"); } },
  GraphRole: class {},
  markdownEnterEdit: () => null,
  parseMarkdownOutline: () => [],
  parseMarkdownLinkAt: () => null,
  resolveMarkdownTarget: () => null,
  linkifyMarkdownBareUrls: (s) => s,
});

vm.runInContext([
  wrap("model.js", ["location", "placeKey", "normPath", "shouldReloadTab", "shouldReloadDiffTab", "changeStamp", "changedPaths", "gitError", "needsEditor", "tokenize", "familyOf", "markdownRow", "isMarkdownPath", "diffMapBars"]),
  wrap("conflicts.js", ["parseConflicts", "conflictResolutionEdit", "resolveAllConflictsText", "activeConflictIndex"]),
  wrap("store.js", ["STORE", "readBuckets", "loadBucket", "saveBucket", "tabOrder", "nextPinPlace"]),
  wrap("tree.js", ["listFolder", "joinPath", "nameOf", "dirOf", "ancestorsOf", "changedTree", "relativeTo", "changesUnder"]),
  wrap("diff-view.js", ["diffSplitEnabled", "copyDiffSelection", "selectAllDiff", "diffBody", "vscodeSyntaxPalette", "DIFF_SPLIT_MIN_WIDTH"]),
  wrap("image-cache.js", ["isImagePath", "extOf", "clearImageCache", "uncacheImage", "uncacheTabImages", "cacheDiskImage", "loadDiffImages"]),
  wrap("changes-view.js", ["changesView", "stageEntries", "unstageEntries", "discardEntries"]),
  wrap("file-tree-view.js", ["fileTree"]),
  wrap("search-view.js", ["searchView", "findBar"]),
  wrap("editor-bars.js", ["mdToolbar", "goToolbar", "conflictBar", "goHoverCardView", "goRefsPanelView"]),
  `const isGoPath = (p) => /\\.go$/i.test(String(p ?? ""));`,
  `const offsetToLineCol = (text, off) => ({ line: 4, character: 6 });`,
  `const lineColToOffset = (text, l, c, el, ec) => ({ start: 94, end: 99 });`,
  `const warmupGopls = async () => ({ ok: true });`,
  `const goDefinition = async () => ({ ok: true, locations: [] });`,
  `let mockImplLocations = [`,
  `  { file: "/repo/impl_a.go", line: 10, col: 6, endLine: 10, endCol: 14, text: "func (a *ImplA) Run() {}" },`,
  `  { file: "/repo/main.go", line: 6, col: 6, endLine: 6, endCol: 11, text: "func helper() {" },`,
  `];`,
  `const goImplementation = async () => ({ ok: true, locations: mockImplLocations, toolchain: { goVersion: "go1.24.1", goplsSource: "gvm" } });`,
  `globalThis.setMockImplLocations = (locs) => { mockImplLocations = locs; };`,
  `const goReferences = async () => (${JSON.stringify(mockRefsResponse)});`,
  `const goHover = async () => ({ ok: true, markdown: "" });`,
  stripModule(read("main.js")).replace(/\bclass WorkspaceMod\b/, "globalThis.WorkspaceMod = class WorkspaceMod"),
].join("\n"), context, { filename: "main.js" });

(async () => {
  const mod = new context.WorkspaceMod();
  mod.init({}, cx);
  mod.render(cx);
  const ws = mod.workspace;
  ws.refresh = () => {};
  ws.view = "changes";
  ws.root = "/repo";
  ws.filesRoot = "/repo";
  const tab = {
    kind: "file",
    key: "file::/repo/main.go",
    path: "/repo/main.go",
    on: null,
    text: goText,
    saved: goText,
    dirty: false,
    state: editorState(goText),
    error: null,
    preview: null,
    rendered: false,
  };
  tab.state.set_selected_range({ start: 40, end: 40 });
  ws.tabs = [tab];
  ws.active = tab.key;

  const tree1 = mod.render(cx);
  const refsBtn = find(tree1, "ws-go-refs");
  assert.ok(refsBtn, "Go toolbar should render Find Refs button");
  assert.equal(flatText(refsBtn), "Find Refs");

  // Trigger Find References
  await refsBtn.handlers.on_click({}, cx);
  assert.ok(ws.goRefsPanel, "goRefsPanel should be populated");
  assert.equal(ws.goRefsPanel.locations.length, 3);
  assert.equal(ws.goRefsPanel.groups.length, 2);

  const tree2 = mod.render(cx);
  const panel = find(tree2, "ws-go-refs-panel");
  assert.ok(panel, "ws-go-refs-panel should render");
  assert.ok(flatText(find(tree2, "ws-go-refs-head")).includes("3 references in 2 files"));

  const ref1 = find(tree2, "ws-go-ref-1");
  assert.ok(ref1, "second reference row should render");
  ref1.handlers.on_click({}, cx);
  assert.equal(ws.goRefsPanel.activeIndex, 1);
  assert.equal(ws.goNavHistory.length, 1);
  assert.deepEqual(tab.state.selected_range(), { start: 94, end: 99 });

  const closeBtn = find(tree2, "ws-go-refs-close");
  assert.ok(closeBtn, "close button should render");
  closeBtn.handlers.on_click({}, cx);
  assert.equal(ws.goRefsPanel, null, "close button should dismiss goRefsPanel");

  // Trigger Go to Implementation with multiple implementations -> opens Implementations panel
  const implBtn = find(tree1, "ws-go-impl");
  assert.ok(implBtn, "Go toolbar should render Go to Impl button");
  assert.equal(flatText(implBtn), "Go to Impl");
  await implBtn.handlers.on_click({}, cx);
  assert.ok(ws.goRefsPanel, "goRefsPanel should be populated for multiple implementations");
  assert.equal(ws.goRefsPanel.kind, "implementations");
  assert.equal(ws.goRefsPanel.locations.length, 2);
  const tree3 = mod.render(cx);
  assert.ok(flatText(find(tree3, "ws-go-refs-head")).includes("2 implementations in 2 files"));

  // Trigger Go to Implementation with single implementation -> jumps directly
  context.setMockImplLocations([
    { file: "/repo/main.go", line: 6, col: 6, endLine: 6, endCol: 11, text: "func helper() {" },
  ]);
  tab.state.set_selected_range({ start: 40, end: 40 });
  await mod.workspace.goToImplementationAtCursor(cx);
  assert.equal(ws.goRefsPanel, null, "single implementation should jump directly without panel");
  assert.deepEqual(tab.state.selected_range(), { start: 94, end: 99 });

  console.log("ok: go references & implementation toolbar, panel, jump, and close");
})();
