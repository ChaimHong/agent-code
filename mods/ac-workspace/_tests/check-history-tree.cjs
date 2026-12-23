// Headless UI checks for History commit file tree (`graph/graph.js` + `tree.js`).
// Run directly (`node mods/ac-workspace/_tests/check-history-tree.cjs`).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const rootDir = path.resolve(__dirname, "..");
const read = (name) => fs.readFileSync(path.join(rootDir, name), "utf8");

function elements() {
  function element(kind = "div", source = undefined) {
    const node = { kind, source, key: null, items: [], handlers: {}, style: {}, hoverStyle: {} };
    const proxy = new Proxy(node, {
      get(target, key) {
        if (key in target) return target[key];
        return (...a) => {
          if (key === "when") { if (a[0]) a[1](proxy); }
          else if (key === "child" || key === "content" || key === "trigger") node.items.push(a[0]);
          else if (key === "children") node.items.push(...a[0]);
          else if (key === "id") node.key = a[0];
          else if (key === "hover") { const hovered = element(); a[0](hovered); node.hoverStyle = hovered.style; }
          else if (String(key).startsWith("on_")) node.handlers[key] = a[0];
          else node.style[key] = a.length === 1 ? a[0] : a;
          return proxy;
        };
      },
    });
    return proxy;
  }
  return element;
}

const strings = (node) =>
  typeof node === "string" ? [node] : node && typeof node === "object" ? node.items.flatMap(strings) : [];

const stripModule = (src) =>
  src
    .replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["'];\s*$/gm, "")
    .replace(/^\s*export\s+(?=(async\s+)?function|const|let|class)/gm, "");

const sharedStore = new Map();
const el = elements();
const cx = {
  focus_handle: () => ({ focus() {}, is_focused: () => false }),
  timer: { after() {}, every() {} },
  spawn() {},
  notify() { cx.notified++; },
  notified: 0,
};

const ctx = {
  console, Math, Date, Map, Set, Array, Object, String, Number, Boolean, JSON, Promise, RegExp, Error, Infinity,
  div: () => el("div"),
  svg: (p) => el("svg", p),
  PathBuilder: { stroke: () => ({ dash_array() { return this; }, move_to() { return this; }, line_to() { return this; }, cubic_bezier_to() { return this; }, build() { return {}; } }) },
  v_flex: () => el("v_flex"),
  h_flex: () => el("h_flex"),
  Scrollbar: { vertical: () => el("scrollbar") },
  v_virtual_list: () => el("v_virtual_list"),
  VirtualListScrollHandle: { new: () => ({ offset: () => ({ y: 0 }) }) },
  spaces: () => [],
  panes: () => [],
  focused: () => ({}),
  layout: () => ({}),
  exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  watchFolder: () => {},
  readTextFile: async () => "",
  theme: () => ({ foreground: "#fff", muted: "#aaa", dim: "#777", background: "#111", raised: "#222", border: "#333", hover: "#2a2a2a", selected: "#333", accent: "#4af", accent_foreground: "#000", ansi1: "#f55", ansi2: "#5f5", ansi3: "#ff5", ansi4: "#55f", ansi5: "#f5f", ansi6: "#5ff", ansi9: "#f88", ansi10: "#8f8", ansi11: "#ff8", ansi12: "#88f", ansi13: "#f8f", ansi14: "#8ff", blocked: "#fa0", input: "#444" }),
  settings: () => ({ zoom: 1, font_family: "JetBrains Mono" }),
  props: () => ({}),
  shared: (k) => sharedStore.get(k),
  setShared: (k, v) => sharedStore.set(k, v),
  openOverlay: () => null,
  closeOverlay: () => {},
  checking: () => false,
  home: () => "/tmp",
  notify: () => {},
  knownAgents: () => [],
  updates: () => ({ app: { version: "0.1.12" } }),
  window: Object.assign(() => ({ platform: "darwin" }), { paint_path: () => el("path") }),
  // Stubs for graph/ imports not exercised here
  hoverInside: () => false,
  layoutLanes: () => [],
  READ: [], STATUS: [], UNCOMMITTED: "uncommitted", LABEL: { PAD: 5, GAP: 6, FONT: 10 },
  logArgs: () => [], parseLog: () => [], parseStatus: () => [], parseStashList: () => [],
  withUncommitted: (c) => c, withStashes: (c) => c, labelsOf: () => new Map(), hitLabel: () => null,
  menuFor: () => [], menuHeight: () => 0, fileArgs: () => ({}), joinFiles: () => [], diffArgs: () => [], diffRows: () => [],
  perform: async () => {}, openDialog: () => {}, showChanges: () => {},
  icon: (name) => (name.includes("/") ? name : `mods/ac-workspace/graph/icons/${name}.svg`),
  available: () => false, check: () => {}, openUpdate: () => {}, newer: () => false,
  depthOf: () => 2, unsearched: () => false, findArgs: () => [], parseFound: () => [], REPO_STATUS: [], LATEST_TAG: [], FETCH: [], REMOTES: [], fetchable: () => false, parseRepoStatus: () => ({}), parseRemotes: () => [], webUrl: () => null, syncOf: () => ({ kind: "ok" }),
};

vm.runInNewContext(
  [
    stripModule(read("tree.js")),
    stripModule(read("graph/graph.js")),
    "this.Graph = Graph; this.KEYS = KEYS;",
  ].join("\n"),
  ctx,
  { filename: "graph-tree-test.js" }
);

const g = new ctx.Graph();
g.init(cx);
assert.strictEqual(g.fileTree, true, "history fileTree defaults to true");

const commit = { hash: "abcdef1234567890", subject: "feat: tree", author: "A", email: "a@b", time: 1000, parents: ["111"] };
g.commits = [commit];
g.rows = [{ lane: 0, segments: [[0, 0, 0, 0.5, 0, false], [0, 0.5, 0, 1, 0, false]] }];
g.index = new Map([[commit.hash, 0]]);
g.expanded = commit.hash;
g.details = {
  files: [
    { path: "src/app/main.js", status: "M", add: 5, del: 2 },
    { path: "src/app/util.js", status: "A", add: 10, del: 0 },
    { path: "README.md", status: "M", add: 1, del: 1 },
  ],
  more: 0,
};

const plain = (v) => JSON.parse(JSON.stringify(v));

// 1. Tree mode rows: commit -> src -> app -> main.js, util.js -> README.md
const rowsTree = g.listRows();
assert.deepStrictEqual(
  plain(rowsTree.map((r) => [r.kind, r.path ?? r.file?.path ?? "commit", r.depth ?? null])),
  [
    ["commit", "commit", null],
    ["dir", "src", 0],
    ["dir", "src/app", 1],
    ["file", "src/app/main.js", 2],
    ["file", "src/app/util.js", 2],
    ["file", "README.md", 0],
  ]
);

// 2. Render dirRow and tree fileRow (including graph continuation cell)
const t = ctx.theme(), colors = [t.ansi4], width = 56;
const dirEl = g.dirRow(rowsTree[1], t, colors, width);
assert.ok(strings(dirEl).includes("src") && strings(dirEl).includes("2"), "dirRow shows folder name and file count");
assert.ok(!strings(dirEl).some((s) => /^[+-]\d+$/.test(s)), "dirRow hides line diff counts");
assert.ok(dirEl.items[0].items.some((c) => c.kind === "path"), "dirRow draws continuation lane path");
const fileEl = g.fileRow(rowsTree[3], t, "JetBrains Mono", colors, width);
assert.ok(strings(fileEl).includes("main.js") && !strings(fileEl).includes("src/app/"), "tree fileRow shows only file name");
assert.ok(!strings(fileEl).some((s) => /^[+-]\d+$/.test(s)), "tree fileRow hides line diff counts");
assert.ok(fileEl.items[0].items.some((c) => c.kind === "path"), "tree fileRow draws continuation lane path");

// 3. Clicking a dir row collapses it
g.clicked(g.rowKey(rowsTree[1]), cx);
assert.strictEqual(g.collapsedDirs.has("src"), true);
const rowsCollapsed = g.listRows();
assert.deepStrictEqual(
  plain(rowsCollapsed.map((r) => [r.kind, r.path ?? r.file?.path ?? "commit"])),
  [
    ["commit", "commit"],
    ["dir", "src"],
    ["file", "README.md"],
  ]
);

// 4. Clicking again expands it
g.clicked(g.rowKey(rowsTree[1]), cx);
assert.strictEqual(g.collapsedDirs.has("src"), false);
assert.strictEqual(g.listRows().length, 6);

// 5. Switching to flat mode
g.setFileTree(false, cx);
assert.strictEqual(sharedStore.get(ctx.KEYS.fileTree), false);
const rowsFlat = g.listRows();
assert.deepStrictEqual(
  plain(rowsFlat.map((r) => [r.kind, r.file?.path ?? "commit", r.depth ?? null])),
  [
    ["commit", "commit", null],
    ["file", "src/app/main.js", null],
    ["file", "src/app/util.js", null],
    ["file", "README.md", null],
  ]
);
const flatEl = g.fileRow(rowsFlat[1], t, "JetBrains Mono", colors, width);
assert.ok(strings(flatEl).includes("src/app/"), "flat fileRow shows folder prefix");
assert.ok(!strings(flatEl).some((s) => /^[+-]\d+$/.test(s)), "flat fileRow hides line diff counts");

console.log("ok: history commit file tree, folder collapse, flat toggle");
