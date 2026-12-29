// Headless UI checks for Source control rows (`on_hover` action buttons, folder-level
// actions, and simplified row text) using Herdr's Proxy-element pattern (`check-kit`).
// Run directly (`node mods/ac-workspace/_tests/check-changes-ui.cjs`) or via `check.cjs`.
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
          else if (key === "on_mouse_down" || key === "on_mouse_up" || key === "on_action") {
            const at = `${String(key)}:${a[0]}`, was = node.handlers[at], now = a[1];
            node.handlers[at] = was ? (...e) => { was(...e); return now(...e); } : now;
          } else if (String(key).startsWith("on_")) {
            node.handlers[key] = a[0];
          } else {
            node.style[key] = a.length === 1 ? a[0] : a;
          }
          return proxy;
        };
      },
    });
    return proxy;
  }
  return element;
}

const find = (node, id) => {
  if (!node || typeof node !== "object") return null;
  if (node.key === id) return node;
  for (const child of node.items) {
    const hit = find(child, id);
    if (hit) return hit;
  }
  return null;
};

const strings = (node) =>
  typeof node === "string" ? [node] : node && typeof node === "object" ? node.items.flatMap(strings) : [];

function fire(node, event, ...args) {
  if (!node) throw new Error(`missing event target: ${event}`);
  if (typeof node.handlers[event] !== "function") throw new Error(`no ${event} listener on ${node.key}`);
  return node.handlers[event](...args);
}

const stripModule = (src) =>
  src
    .replace(/^import\s+[\s\S]*?\s+from\s+["'][^"']+["'];?\r?\n/gm, "")
    .replace(/^export\s+(?!default\s+)/gm, "");

function loadWorkspace() {
  const el = elements();
  const execCalls = [];
  const overlays = [];
  const notifications = [];
  const disk = new Map();
  const sharedState = {};
  const storage = new Map();
  const spawned = [];
  let notifyCount = 0;

  const cx = {
    notify() { notifyCount++; },
    stop_propagation() {},
    bind_keys() {},
    focus_handle: () => ({ focus() {}, is_focused: () => false }),
    timer: { every() { return { cancel() {} }; }, after() { return { cancel() {} }; } },
    spawn(fn) { spawned.push(fn(cx)); },
  };

  const themeObj = new Proxy(
    {
      background: "#111", foreground: "#eee", muted: "#999", dim: "#666",
      border: "#333", input: "#444", hover: "#222", selected: "#334",
      raised: "#222", solid: "#48f", solid_foreground: "#fff",
      accent: "#48f", ansi1: "#f55", ansi2: "#5c5", ansi3: "#ec5", ansi4: "#59f", ansi5: "#c5f",
    },
    { get: (t, k) => t[k] ?? "#aaa" }
  );

  const env = {
    View: class {},
    div: () => el("div"),
    h_flex: () => el("h_flex"),
    v_flex: () => el("v_flex"),
    svg: (src) => el("svg", src),
    image: (src) => el("image", src),
    InputState: {
      new: () => {
        let val = "";
        return {
          on() {},
          value: () => val,
          set_value(v) { val = v; },
          set_selected_range() {},
          focus() {},
        };
      },
    },
    Input: { new: () => el("input") },
    Editor: { new: () => el("editor") },
    EditorState: { new: () => ({ on() {}, value: () => "", focus() {} }) },
    TextView: { markdown: (id) => el("markdown").id(id) },
    Scrollbar: { vertical: (id) => el("scrollbar").id(`scrollbar-${id}`) },
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    v_virtual_list: () => el("v_virtual_list"),
    exec: async (cmd, args, opts) => {
      execCalls.push({ cmd, args, opts });
      return { code: 0, stdout: "", stderr: "" };
    },
    readTextFile: async (p) => (disk.has(p) ? disk.get(p) : null),
    writeTextFile: async (p, text) => { disk.set(p, text); },
    watchFolder: () => new Promise(() => {}),
    theme: () => themeObj,
    settings: () => ({ zoom: 1, font_size: 13, font_family: "JetBrains Mono" }),
    notify: (n) => { notifications.push(n); },
    run: () => {},
    focused: () => ({ cwd: "/repo", on: null }),
    nextCommand: () => new Promise(() => {}),
    checking: () => false,
    props: () => ({}),
    shared: (k) => sharedState[k] ?? null,
    setShared: (k, v) => { sharedState[k] = v; },
    openOverlay: (o) => { overlays.push(o); },
    pickFolder: async () => null,
    spaces: () => [{ id: "s1", active: true, folder: "/repo" }],
    appHome: () => "/tmp/herdr-test",
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
      removeItem: (k) => storage.delete(k),
    },
    // Stubs for modules outside Source control row rendering
    git: {
      shouldScan: () => false,
      repository: async () => "/repo",
      scanRepositories: async () => [],
      readRepositoryRows: async () => ({}),
      fetchRepository: async () => ({ code: 0 }),
      pullRepository: async () => ({ code: 0 }),
    },
    syncOf: () => null,
    FileName: class {},
    FileMenu: class {},
    TabMenu: class {},
    EditorMenu: class {},
    ChangeMenu: class {},
    items: () => [],
    menuHeight: () => 0,
    tabMenuItems: () => [],
    editorMenuItems: () => [],
    changeMenuItems: () => [],
    removeEntry: async () => {},
    Graph: class { init() {} pane() { return el("graph"); } refresh() {} dismissHover() {} },
    graphHooks: { state: null, onDiff: null, showChanges: null },
    KEYS: { changed: "ac-workspace.gitChanged" },
    search: { blankOptions: () => ({ case: false, word: false, regex: false }) },
    Services: class { init() {} render() { return el("services"); } },
    perform: () => {},
    openDialog: () => {},
    silentValues: () => ({}),
    GraphRole: class {},
  };

  const wrap = (file, exportsList) =>
    `(() => {\n${stripModule(read(file))}\nObject.assign(globalThis, { ${exportsList.join(", ")} });\n})();`;

  const context = vm.createContext({ ...env, console, setTimeout, clearTimeout, Buffer, fs: { mkdir: async () => {}, rm: async () => {}, writeFile: async () => {}, unlink: async () => {} } });
  vm.runInContext(
    [
      wrap("model.js", ["location", "placeKey", "normPath", "shouldReloadTab", "changeStamp", "changedPaths", "gitError", "needsEditor", "tokenize", "familyOf", "markdownRow", "isMarkdownPath", "diffMapBars", "COMMIT_HISTORY_STORE", "readCommitHistoryMap", "recordCommitMessage", "stepCommitHistory"]),
      wrap("conflicts.js", ["parseConflicts", "conflictResolutionEdit", "resolveAllConflictsText", "activeConflictIndex"]),
      wrap("store.js", ["STORE", "readBuckets", "loadBucket", "saveBucket", "tabOrder", "nextPinPlace"]),
      wrap("tree.js", ["listFolder", "joinPath", "nameOf", "dirOf", "ancestorsOf", "changedTree", "relativeTo", "changesUnder"]),
      wrap("diff-view.js", ["diffSplitEnabled", "copyDiffSelection", "selectAllDiff", "diffBody", "vscodeSyntaxPalette", "DIFF_SPLIT_MIN_WIDTH"]),
      wrap("image-cache.js", ["isImagePath", "extOf", "clearImageCache", "uncacheImage", "uncacheTabImages", "cacheDiskImage", "loadDiffImages"]),
      wrap("changes-view.js", ["changesView", "stageEntries", "unstageEntries", "discardEntries"]),
      wrap("file-tree-view.js", ["fileTree"]),
      wrap("search-view.js", ["searchView", "findBar"]),
      wrap("editor-bars.js", ["mdToolbar", "goToolbar", "conflictBar", "goHoverCardView", "goRefsPanelView"]),
      stripModule(read("main.js")).replace("export default class WorkspaceMod", "globalThis.WorkspaceMod = class WorkspaceMod"),
    ].join("\n"),
    context,
    { filename: "main.js" }
  );

  const mod = new context.WorkspaceMod();
  mod.init({}, cx);
  const ws = mod.workspace;
  const draw = () => mod.render(cx);
  // Let placeState() latch the initial folder before seeding Source control state.
  draw();
  ws.refresh = () => {};
  ws.view = "changes";
  ws.root = "/repo";
  ws.hasHead = true;
  ws.ready = true;
  ws.changeTree = true;
  ws.changes = [
    { path: "scripts/a.sh", indexStatus: "M", worktreeStatus: "M", index: { add: 4, del: 1 }, worktree: { add: 2, del: 3 } },
    { path: "scripts/b.sh", indexStatus: null, worktreeStatus: "D", index: null, worktree: { add: 0, del: 31 } },
  ];

  return { ws, cx, draw, execCalls, overlays, notifications, disk, spawned, context, getNotifyCount: () => notifyCount, setGit: (g) => Object.assign(env.git, g) };
}

async function runChangesUiChecks() {
  const { ws, cx, draw, execCalls } = loadWorkspace();

  // 1. Resting state (not hovered): no action buttons exist anywhere in the tree, and no +N / -N line counts appear.
  const resting = draw();
  for (const id of [
    "ws-group-staged-discard", "ws-group-staged-unstage",
    "ws-group-unstaged-discard", "ws-group-unstaged-stage",
    "ws-unstaged-dir-scripts-discard", "ws-unstaged-dir-scripts-stage",
    "ws-unstaged-scripts/a.sh-discard", "ws-unstaged-scripts/a.sh-stage",
    "ws-staged-scripts/a.sh-discard", "ws-staged-scripts/a.sh-unstage",
  ]) {
    assert.equal(find(resting, id), null, `resting tree must not render hidden button ${id}`);
  }

  const dirNode = find(resting, "ws-unstaged-dir-scripts");
  assert.ok(dirNode, "unstaged folder row should render");
  assert.ok(strings(dirNode).includes("2"), "folder row keeps its file count");
  assert.ok(!strings(dirNode).some((s) => /^[+-]\d+$/.test(s)), "folder row omits +N/-N line counts");

  const fileNode = find(resting, "ws-c-worktree:scripts/b.sh");
  assert.ok(fileNode, "unstaged file row should render");
  assert.ok(!strings(fileNode).some((s) => /^[+-]\d+$/.test(s)), "file row omits +N/-N line counts");

  // Group headers keep their counts.
  assert.ok(strings(find(resting, "ws-group-staged")).includes("Staged Changes  1"));
  assert.ok(strings(find(resting, "ws-group-unstaged")).includes("Changes  2"));

  // 2. Hovering a folder row reveals its discard/stage buttons, and clicking Stage batches all relative paths under it.
  fire(dirNode, "on_hover", true, cx);
  const dirHovered = draw();
  assert.ok(find(dirHovered, "ws-unstaged-dir-scripts-discard"), "folder discard appears on hover");
  const dirStageBtn = find(dirHovered, "ws-unstaged-dir-scripts-stage");
  assert.ok(dirStageBtn, "folder stage appears on hover");

  fire(dirStageBtn, "on_click", {}, cx);
  await new Promise((r) => setImmediate(r));
  assert.equal(execCalls.length, 1, "staging a folder runs one batched git command");
  assert.deepEqual([...execCalls[0].args], ["add", "-A", "--", "scripts/a.sh", "scripts/b.sh"]);
  assert.equal(execCalls[0].opts.cwd, "/repo");

  // Leaving the folder row hides its buttons again.
  ws.busy = "";
  fire(find(dirHovered, "ws-unstaged-dir-scripts"), "on_hover", false, cx);
  assert.equal(find(draw(), "ws-unstaged-dir-scripts-stage"), null, "folder stage hides on hover exit");

  // 3. Same file in both groups: hovering one group's row only reveals buttons on that side.
  fire(find(draw(), "ws-c-worktree:scripts/a.sh"), "on_hover", true, cx);
  const worktreeHovered = draw();
  assert.ok(find(worktreeHovered, "ws-unstaged-scripts/a.sh-open"), "unstaged file row shows open-file on hover");
  assert.ok(find(worktreeHovered, "ws-unstaged-scripts/a.sh-stage"), "unstaged file row shows stage on hover");
  assert.ok(find(worktreeHovered, "ws-unstaged-scripts/a.sh-discard"), "unstaged file row shows discard on hover");
  assert.equal(find(worktreeHovered, "ws-staged-scripts/a.sh-unstage"), null, "staged copy stays unhovered");

  // Deleted file row must not offer Open File.
  fire(find(worktreeHovered, "ws-c-worktree:scripts/b.sh"), "on_hover", true, cx);
  const deletedHovered = draw();
  assert.equal(find(deletedHovered, "ws-unstaged-scripts/b.sh-open"), null, "deleted file row omits open-file");

  fire(find(deletedHovered, "ws-c-index:scripts/a.sh"), "on_hover", true, cx);
  const indexHovered = draw();
  assert.ok(find(indexHovered, "ws-staged-scripts/a.sh-open"), "staged file row shows open-file on hover");
  assert.ok(find(indexHovered, "ws-staged-scripts/a.sh-unstage"), "staged file row shows unstage on hover");
  assert.equal(find(indexHovered, "ws-unstaged-scripts/a.sh-stage"), null, "previous row buttons hide when hover moves");

  // Clicking Open File in the changes list opens the file tab.
  fire(find(indexHovered, "ws-staged-scripts/a.sh-open"), "on_click", {}, cx);
  assert.equal(ws.active, "file::/repo/scripts/a.sh", "open-file button in changes list opens file tab");

  // 4. Diff header shows Open File for non-deleted diffs and opens the file tab.
  ws.tabs = [{ kind: "diff", key: "diff::scripts/a.sh:work:head", path: "scripts/a.sh", root: "/repo", on: null, status: "M", source: "uncommitted", rows: [{ kind: "ctx", text: "ok" }], pairs: [] }];
  ws.active = "diff::scripts/a.sh:work:head";
  const diffView = draw();
  const diffOpenBtn = find(diffView, "ws-diff-open");
  assert.ok(diffOpenBtn, "diff header shows open-file button");
  fire(diffOpenBtn, "on_click", {}, cx);
  assert.equal(ws.active, "file::/repo/scripts/a.sh", "open-file button in diff header opens file tab");

  ws.tabs = [{ kind: "diff", key: "diff::scripts/b.sh:work:head", path: "scripts/b.sh", root: "/repo", on: null, status: "D", source: "uncommitted", rows: [{ kind: "ctx", text: "gone" }], pairs: [] }];
  ws.active = "diff::scripts/b.sh:work:head";
  assert.equal(find(draw(), "ws-diff-open"), null, "diff header omits open-file for deleted files");

  // 5. Hovering a group header reveals its batch buttons and hides them on exit.
  fire(find(indexHovered, "ws-group-staged"), "on_hover", true, cx);
  const groupHovered = draw();
  assert.ok(find(groupHovered, "ws-group-staged-unstage"), "group unstage appears on hover");
  assert.ok(find(groupHovered, "ws-group-staged-discard"), "group discard appears on hover");
  fire(find(groupHovered, "ws-group-staged"), "on_hover", false, cx);
  assert.equal(find(draw(), "ws-group-staged-unstage"), null, "group unstage hides on hover exit");

  // 6. The editor header says when the disk moved under a tab: a dirty tab gets Changed on
  //    disk + Reload + Overwrite, a clean one gets a single Reload, and a clean tab gets none.
  const fileTab = (extra) => ({ kind: "file", key: "file::/repo/scripts/a.sh", path: "/repo/scripts/a.sh", on: null,
    text: "a\n", saved: "a\n", state: null, error: null, preview: null, rendered: false, ...extra });
  ws.tabs = [fileTab({})];
  ws.active = ws.tabs[0].key;
  const clean = draw();
  assert.equal(find(clean, "ws-stale-note"), null, "a clean tab shows no disk notice");
  assert.equal(find(clean, "ws-overwrite"), null, "a clean tab offers no Overwrite");
  assert.equal(find(clean, "ws-reload"), null, "a clean tab needs no Reload");

  ws.tabs = [fileTab({ dirty: true, stale: "disk" })];
  ws.active = ws.tabs[0].key;
  const conflicted = draw();
  assert.ok(find(conflicted, "ws-stale-note"), "a dirty tab whose disk moved says so");
  assert.ok(find(conflicted, "ws-reload"), "a dirty tab whose disk moved offers Reload");
  assert.ok(find(conflicted, "ws-overwrite"), "a dirty tab whose disk moved offers Overwrite");

  ws.tabs = [fileTab({ stale: "disk" })];
  ws.active = ws.tabs[0].key;
  const behind = draw();
  assert.ok(find(behind, "ws-reload"), "a clean tab the disk moved under offers Reload");
  assert.equal(find(behind, "ws-overwrite"), null, "a clean tab has nothing to overwrite with");

  // 7. Merge Changes group & conflict resolution bar.
  ws.changes = [
    { path: "notes/secret.md", status: "U", indexStatus: "U", worktreeStatus: "U", from: null, fresh: false, staged: false },
    { path: "scripts/a.sh", status: "M", indexStatus: null, worktreeStatus: "M", from: null, fresh: false, staged: false },
  ];
  const mergeTree = draw();
  assert.ok(strings(find(mergeTree, "ws-group-conflicts")).includes("Merge Changes  1"), "conflicted files sit in Merge Changes");
  assert.ok(strings(find(mergeTree, "ws-group-staged")).includes("Staged Changes  0"), "conflicted files are not listed as staged");
  assert.ok(strings(find(mergeTree, "ws-group-unstaged")).includes("Changes  1"), "non-conflicted worktree edits stay in Changes");

  const conflictText = "before\n<<<<<<< Updated upstream\nours\n=======\ntheirs\n>>>>>>> Stashed changes\nafter\n";
  ws.tabs = [{
    kind: "file", key: "file::/repo/notes/secret.md", path: "/repo/notes/secret.md", on: null,
    text: conflictText, saved: conflictText, dirty: false, rendered: false, isConflict: true,
    state: {
      _v: conflictText,
      _sel: { start: 0, end: 0 },
      value() { return this._v; },
      selected_range() { return this._sel; },
      set_selected_range(r) { this._sel = r; },
      replace(t) { this._v = this._v.slice(0, this._sel.start) + t + this._v.slice(this._sel.end); },
      focus() {},
      on() {},
    },
  }];
  ws.active = "file::/repo/notes/secret.md";
  const conflictView = draw();
  assert.ok(find(conflictView, "ws-conflict-bar"), "conflict bar renders when markers exist");
  fire(find(conflictView, "ws-conflict-ours"), "on_click", {}, cx);
  assert.strictEqual(ws.tabs[0].state.value(), "before\nours\nafter\n", "Accept Current replaces conflict block cleanly");
  assert.strictEqual(ws.tabs[0].dirty, true, "resolving conflict marks tab dirty");
  const resolvedView = draw();
  assert.ok(find(resolvedView, "ws-conflict-resolved-bar"), "resolved bar offers Save & Stage once markers are gone");

  // 8. Brand-new ("A") diff tabs default to unified even when global split is on.
  const diffTab = (status) => ({
    kind: "diff",
    key: `diff::${status}.js:work:head`,
    path: `${status}.js`,
    root: "/repo",
    on: null,
    status,
    source: "uncommitted",
    rows: [{ kind: "+", number: 1, text: "const x = 1;" }],
    pairs: [{ kind: "pair", left: null, right: { kind: "+", number: 1, text: "const x = 1;" } }],
    gutter: 2,
  });
  ws.split = true;
  ws.editorWidth = 800;
  const tabM = diffTab("M");
  const tabA = diffTab("A");
  ws.tabs = [tabM, tabA];

  ws.active = tabM.key;
  const viewM = draw();
  assert.ok(strings(find(viewM, "ws-split")).includes("◫ Split"), "modified file defaults to split when split is enabled");

  ws.active = tabA.key;
  const viewA = draw();
  assert.ok(strings(find(viewA, "ws-split")).includes("▤ Unified"), "brand-new file (A) defaults to unified");
  assert.equal(find(viewA, "ws-split-diff"), null, "brand-new file (A) does not render split divider by default");

  fire(find(viewA, "ws-split"), "on_click", {}, cx);
  const viewASplit = draw();
  assert.ok(strings(find(viewASplit, "ws-split")).includes("◫ Split"), "clicking split button on A file switches that tab to split");
  assert.strictEqual(ws.split, true, "toggling A file does not clobber global split preference");

  // Toggling back to unified on A file also leaves global split untouched.
  fire(find(viewASplit, "ws-split"), "on_click", {}, cx);
  const viewAUnified = draw();
  assert.ok(strings(find(viewAUnified, "ws-split")).includes("▤ Unified"), "clicking split button again returns A file to unified");
  assert.strictEqual(ws.split, true, "global split preference stays enabled");

  // 9. Commit history Up/Down uses actively committed messages, not git log (`graph.base`).
  const h = loadWorkspace();
  Object.assign(h.ws.graph, { root: "/repo", base: [{ subject: "git-log: should not appear" }] });
  h.ws.commitInput.set_value("draft msg");
  const commitTree0 = h.draw();
  const commitBox0 = find(commitTree0, "ws-commit");
  fire(commitBox0, "on_action:ac_workspace_commit_prev", {}, h.cx);
  assert.strictEqual(h.ws.commitInput.value(), "draft msg", "empty active commit history does not pull from git log");

  // Actively commit two messages via the Commit button and verify Up/Down recall.
  h.ws.commitInput.set_value("feat: active one");
  fire(find(h.draw(), "ws-commit-go"), "on_click", {}, h.cx);
  await Promise.all(h.spawned.splice(0));
  assert.strictEqual(h.ws.commitInput.value(), "", "commit clears input");

  h.ws.commitInput.set_value("fix: active two");
  fire(find(h.draw(), "ws-commit-go"), "on_click", {}, h.cx);
  await Promise.all(h.spawned.splice(0));

  h.ws.commitInput.set_value("wip draft");
  const commitBox = find(h.draw(), "ws-commit");
  fire(commitBox, "on_action:ac_workspace_commit_prev", {}, h.cx);
  assert.strictEqual(h.ws.commitInput.value(), "fix: active two");
  fire(commitBox, "on_action:ac_workspace_commit_prev", {}, h.cx);
  assert.strictEqual(h.ws.commitInput.value(), "feat: active one");
  fire(commitBox, "on_action:ac_workspace_commit_next", {}, h.cx);
  assert.strictEqual(h.ws.commitInput.value(), "fix: active two");
  fire(commitBox, "on_action:ac_workspace_commit_next", {}, h.cx);
  assert.strictEqual(h.ws.commitInput.value(), "wip draft");

  // 10. Clicking Refresh fetches remotes in the background and updates behind (↓N) counts;
  // dirty or diverged repos keep ↓N, while clean non-diverged behind repos auto-pull.
  const r = loadWorkspace();
  let fetchedPaths = [];
  let pulledPaths = [];
  let dirtyBehind = 0;
  let cleanBehind = 0;
  let graphRefreshes = 0;
  r.ws.graph.refresh = () => { graphRefreshes++; };
  const gitStub = {
    shouldScan: () => true,
    repository: async (cwd) => cwd === "/repo" ? "/repo" : null,
    scanRepositories: async () => [
      { path: "/repo/local-only", name: "local-only", group: "" },
      { path: "/repo/clean-repo", name: "clean-repo", group: "" },
    ],
    readRepositoryRows: async (paths) => {
      const out = {};
      for (const p of paths) {
        if (p === "/repo") out[p] = { branch: "main", upstream: "origin/main", hasRemote: true, remotes: ["origin"], ahead: 0, behind: dirtyBehind, dirty: 1 };
        else if (p === "/repo/clean-repo") out[p] = { branch: "main", upstream: "origin/main", hasRemote: true, remotes: ["origin"], ahead: 0, behind: cleanBehind, dirty: 0 };
        else out[p] = { branch: "main", upstream: null, hasRemote: false, remotes: [], ahead: 0, behind: 0, dirty: 0 };
      }
      return out;
    },
    fetchRepository: async (path) => {
      fetchedPaths.push(path);
      if (path === "/repo") dirtyBehind = 3;
      if (path === "/repo/clean-repo") cleanBehind = 2;
      return { code: 0 };
    },
    pullRepository: async (path) => {
      pulledPaths.push(path);
      if (path === "/repo/clean-repo") cleanBehind = 0;
      return { code: 0 };
    },
  };
  r.setGit(gitStub);
  const refreshBtn = find(r.draw(), "ws-repo-refresh");
  assert.ok(refreshBtn, "Repositories refresh button exists");
  fire(refreshBtn, "on_click", {}, r.cx);
  while (r.spawned.length) await Promise.all(r.spawned.splice(0));
  assert.deepEqual(fetchedPaths.sort(), ["/repo", "/repo/clean-repo"], "Refresh fetches only repos with remotes");
  assert.deepEqual(pulledPaths, ["/repo/clean-repo"], "only clean non-diverged behind repos auto-pull");
  assert.strictEqual(r.ws.fetchingRepos, false, "fetchingRepos resets after fetch completes");
  assert.ok(graphRefreshes >= 2, "graph refreshes initially and again after fetch");
  const pullBtn = find(r.draw(), "ws-repo-pull-/repo");
  assert.ok(pullBtn, "Pull button renders for dirty behind repo");
  assert.ok(strings(pullBtn).includes("3"), "dirty repo keeps updated behind count instead of auto-pulling");
  const cleanPullBtn = find(r.draw(), "ws-repo-pull-/repo/clean-repo");
  assert.ok(!strings(cleanPullBtn).includes("2"), "clean repo clears behind count after auto-pull");

  // 11. Right-click on changed file/folder rows opens change-menu, and ignoreEntries updates .gitignore.
  const g = loadWorkspace();
  g.ws.changeTree = true;
  const treeFile = find(g.draw(), "ws-c-worktree:scripts/a.sh");
  assert.ok(treeFile, "tree file row renders");
  fire(treeFile, "on_mouse_down:right", {}, g.cx);
  assert.strictEqual(g.overlays.length, 1, "right-clicking tree file opens change-menu overlay");
  assert.strictEqual(g.overlays[0].props.role, "change-menu");
  assert.strictEqual(g.overlays[0].props.target.path, "scripts/a.sh");

  const treeDir = find(g.draw(), "ws-unstaged-dir-scripts");
  assert.ok(treeDir, "tree folder row renders");
  fire(treeDir, "on_mouse_down:right", {}, g.cx);
  assert.strictEqual(g.overlays.length, 2, "right-clicking folder row opens change-menu overlay");
  assert.strictEqual(g.overlays[1].props.target.kind, "dir");
  assert.strictEqual(g.overlays[1].props.target.path, "scripts");

  g.ws.changeTree = false;
  const flatFile = find(g.draw(), "ws-c-worktree:scripts/a.sh");
  assert.ok(flatFile, "flat file row renders");
  fire(flatFile, "on_mouse_down:right", {}, g.cx);
  assert.strictEqual(g.overlays.length, 3, "right-clicking flat file row opens change-menu overlay");

  // ignoreEntries creates .gitignore, appends without duplicating, and handles folders.
  g.context.ignoreEntries(g.ws, [{ path: "scripts/a.sh", side: "worktree", status: "A", fresh: true }], g.cx);
  while (g.spawned.length) await Promise.all(g.spawned.splice(0));
  assert.strictEqual(g.disk.get("/repo/.gitignore"), "/scripts/a.sh\n");

  g.disk.set("/repo/.gitignore", "dist/\n*.log"); // no trailing newline
  g.context.ignoreEntries(g.ws, [{ path: "scripts/a.sh", side: "worktree", status: "A", fresh: true }], g.cx);
  while (g.spawned.length) await Promise.all(g.spawned.splice(0));
  assert.strictEqual(g.disk.get("/repo/.gitignore"), "dist/\n*.log\n/scripts/a.sh\n");

  // Duplicate pattern is skipped.
  const prevNotifs = g.notifications.length;
  g.context.ignoreEntries(g.ws, [{ path: "scripts/a.sh", side: "worktree", status: "A", fresh: true }], g.cx);
  while (g.spawned.length) await Promise.all(g.spawned.splice(0));
  assert.strictEqual(g.disk.get("/repo/.gitignore"), "dist/\n*.log\n/scripts/a.sh\n");
  assert.strictEqual(g.notifications[prevNotifs]?.title, "Already in .gitignore");

  // Folder entry appends /dir/.
  g.context.ignoreEntries(g.ws, [{ path: "scripts", dir: true }], g.cx);
  while (g.spawned.length) await Promise.all(g.spawned.splice(0));
  assert.strictEqual(g.disk.get("/repo/.gitignore"), "dist/\n*.log\n/scripts/a.sh\n/scripts/\n");
}

module.exports = { runChangesUiChecks };

if (require.main === module) {
  runChangesUiChecks().then(() => console.log("ok: changes ui hover & folder actions & disk reload header"));
}
