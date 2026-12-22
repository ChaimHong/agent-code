// One editor for the tab's repository, as VS Code lays one out: a bar of views (files, and one
// source control that holds the commit box, the changed files and the history) beside one
// editor that keeps every file and every diff it was given, each in its own tab. The history
// is the vendored git-graph column in graph/, whose pressed commit spreads its files out under it.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Editor, EditorState, TextView, Scrollbar, ScrollHandle, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { exec, readTextFile, writeTextFile, watchFolder, theme, settings, notify, run, focused, nextCommand, checking, props, shared, setShared, openOverlay, pickFolder, spaces, appHome, home, knownAgents } from "herdr";
import { location, placeKey, shouldReloadTab, shouldReloadDiffTab, changedPaths, gitError, needsEditor, tokenize, familyOf, markdownRow, isMarkdownPath, diffMapBars, emacsEdit, stepCommitHistory } from "./model.js";
import { parseConflicts, conflictResolutionEdit, resolveAllConflictsText, activeConflictIndex } from "./conflicts.js";
import { markdownEnterEdit, toggleMarkdownWrap, insertMarkdownLink, toggleTaskCheckbox, parseMarkdownOutline, buildOutlineTree, flattenOutlineTree, activeOutlineIndex, parseMarkdownLinkAt, resolveMarkdownTarget, linkifyMarkdownBareUrls } from "./markdown.js";
import { isGoPath, offsetToLineCol, lineColToOffset, warmupGopls, goDefinition, goHover } from "./gopls.js";
import { STORE, readBuckets, loadBucket, saveBucket, tabOrder, nextPinPlace } from "./store.js";
import * as git from "./git.js";
import { syncOf, ignoredRepositoriesFromSettings, isRepoIgnored, REMOTES, parseRemotes, webUrl } from "./graph/repos.js";
import { READ, menuFor, menuHeight } from "./graph/gitgraph.js";
import { listFolder, joinPath, nameOf, dirOf, ancestorsOf, changedTree, relativeTo, changesUnder } from "./tree.js";
import { FileName, FileMenu, TabMenu, items as fileMenuItems, menuHeight as fileMenuHeight, tabMenuItems } from "./file-overlays.js";
import { removeEntry } from "./file-actions.js";
import { Graph, graphHooks, KEYS } from "./graph/graph.js";
import * as search from "./search.js";
import { Services } from "./services.js";
import { perform, performInteractive, openDialog, silentValues } from "./graph/act.js";
import GraphRole from "./graph/role.js";

const EMACS_OPS = ["b", "f", "a", "e", "p", "n", "d", "h", "k", "u", "w", "y", "t"];

function bindEditorKeys(cx) {
  // Editor's underlying Input/Editor key context binds cmd-f and swallows it
  // before mod:ac-workspace sees it; override it under acEditor so Cmd+F opens findBar.
  const bindings = [
    { keystroke: "cmd-f", action: "ac_workspace_find", context: "acEditor > Input" },
    { keystroke: "cmd-f", action: "ac_workspace_find", context: "acEditor > Editor" },
    { keystroke: "escape", action: "ac_workspace_escape", context: "acFileEditor > Input" },
    { keystroke: "escape", action: "ac_workspace_escape", context: "acFileEditor > Editor" },
    { keystroke: "up", action: "ac_workspace_commit_prev", context: "acCommit > Input" },
    { keystroke: "down", action: "ac_workspace_commit_next", context: "acCommit > Input" },
    { keystroke: "ctrl-p", action: "ac_workspace_commit_prev", context: "acCommit > Input" },
    { keystroke: "ctrl-n", action: "ac_workspace_commit_next", context: "acCommit > Input" },
  ];
  for (const op of EMACS_OPS) {
    const action = `ac_workspace_emacs_${op}`;
    bindings.push({ keystroke: `ctrl-${op}`, action, context: "acFileEditor > Input" });
    bindings.push({ keystroke: `ctrl-${op}`, action, context: "acFileEditor > Editor" });
    if (op !== "p" && op !== "n") {
      bindings.push({ keystroke: `ctrl-${op}`, action: `ac_workspace_commit_emacs_${op}`, context: "acCommit > Input" });
    }
  }
  cx.bind_keys(bindings);
}

const ICON = (name) => `mods/ac-workspace/icons/${name}.svg`;
// The two views ac-tabs' buttons pick. Source control carries the commit box, the changed files
// and the history in one column (each section folds and can be dragged taller or shorter).
const VIEWS = [
  { id: "files", label: "Files", icon: "folder" },
  { id: "changes", label: "Source control", icon: "commit" },
  { id: "search", label: "Search", icon: "search" },
  // The project's own run configurations, listed and logged (see services.js): nothing in a
  // folder without .agents/services.json or .vscode/launch.json, and the tab bar hides its
  // button there too.
  { id: "services", label: "Services", icon: "play" },
];
// The sidebar's width (dragged between SIDEBAR_MIN and SIDEBAR_MAX), and the hairlines between
// the workspace's columns and sections, which can be dragged too.
const SIDEBAR = 268, SIDEBAR_MIN = 140, SIDEBAR_MAX = 640, SPLIT = 1, DIFF_ROW = 19, TREE_ROW = 23, MAX_TEXT = 800000;
// The share of the editor a side-by-side diff gives the old side, dragged between these bounds.
const DIFF_DEFAULT = 0.5, DIFF_MIN = 0.18, DIFF_MAX = 0.82, DIFF_SPLIT_MIN_WIDTH = 760, DIFF_MAP_WIDTH = 12;

// The Editor's languages that color something (the Files mod's set); anything else is plain.
const LANGUAGES = {
  js: "js", mjs: "js", cjs: "js", jsx: "js", ts: "js", mts: "js", cts: "js", tsx: "js", json: "json", jsonc: "json",
  yaml: "yaml", yml: "yaml", toml: "yaml", rs: "rust", go: "go", py: "python", sh: "sh", bash: "bash", zsh: "bash",
  css: "css", scss: "css", c: "c", h: "c", cpp: "cpp", cc: "cpp", hpp: "cpp", java: "java", kt: "kotlin",
  rb: "ruby", php: "php", sql: "sql", lua: "lua", graphql: "graphql", gql: "graphql",
  md: "markdown", markdown: "markdown", mdx: "markdown", svelte: "html", vue: "html", html: "html",
};
const editorFontFamily = () => (settings().font_ligatures === false ? "Menlo" : (settings().font_family ?? "JetBrains Mono"));
const languageOf = (path) => LANGUAGES[String(path ?? "").split(".").pop()?.toLowerCase() ?? ""] ?? null;
// Detect light vs. dark theme background so syntax tokens use VS Code Light+ or Dark+ hex colors.
const isLightTheme = (t) => {
  const hex = String(t?.background ?? "").replace(/^#/, "");
  if (hex.length < 6) return false;
  const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
  return Number.isFinite(r + g + b) && (r * 299 + g * 587 + b * 114) / 1000 > 128;
};
// VS Code Dark+ / Light+ syntax palette mapped onto gpui-kit EditorState's supported semantic keys.
const vscodeSyntaxPalette = (t) => (isLightTheme(t) ? {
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
// A Markdown tab opens as a rendered page, with the source a press away. A tab saved before
// this existed has no `rendered` yet, so it reads the extension until it is toggled.
const extOf = (path) => String(path ?? "").split(".").pop()?.toLowerCase() ?? "";
const isMarkdown = (path) => ["md", "markdown", "mdx"].includes(extOf(path));
const renderedMd = (tab) => isMarkdown(tab?.path) && tab.rendered !== false;
const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"]);

const zoomOf = () => Number(settings()?.zoom) || 1;

// The current space's id. Each space keeps its own view, editor tabs, active tab and panel
// layout in localStorage, so switching spaces shows that space's editor, not a shared pile.
const spaceId = () => spaces().find((s) => s.active)?.id ?? "*no-space";

class Workspace extends View {
  init(_props, cx) {
    // Tabs and view are per space: load this one's bucket, swapping it on a space change.
    this.buckets = (() => { try { return readBuckets(localStorage.getItem(STORE)); } catch { return readBuckets(null); } })();
    this.space = spaceId();
    const saved = this.adopt(this.space);
    this.view = saved.view; this.sidebar = saved.sidebar; this.split = saved.split; this.folds = saved.folds;
    // Changes as a tree of folders (the default) or as VS Code's flat list of paths.
    this.changeTree = saved.changeTree !== false;
    this.softWrap = saved.softWrap !== false;
    this.collapsedDirs = new Set(saved.collapsedDirs);
    this.diffSplit = saved.diffSplit; this.historyHeight = saved.historyHeight || null;
    this.outlineHeight = saved.outlineHeight || null;
    this.outlineCollapsed = new Set();
    this.tabs = saved.tabs; this.active = saved.active; this.picked = saved.picked ?? null; this.addedRepos = saved.addedRepos ?? [];
    // Source control's repository list: scanned folders and each repository's git status.
    this.repos = []; this.repoStatus = {}; this.scanning = false;
    // The rows' own auto-refresh: one timer and one <repo>/.git watch per scan.
    this.rowsWatched = new Set(); this.readingRows = false;
    this.filesRoot = null;
    this.handle = cx.focus_handle();
    // Whether an editor, search or find box inside this mod holds the keyboard (informational),
    // and whether the last cmd-. sent focus into the editor. The toggle flips the latter instead
    // of probing focus, because the editor's focus/blur events aren't reliable enough to read.
    this.editorFocused = false;
    this.focusInEditor = false;
    this.mdAltHeld = false;
    // The agent terminal to return to when ⌘. leaves the editor (saved on the way in).
    this.agentTerminal = null;
    this.searchHandle = cx.focus_handle();
    this.findHandle = cx.focus_handle();
    // One list drives both lines of an aligned diff, so it keeps one scroll handle: jumping to
    // the first changed row moves the pair into view without the two sides drifting apart.
    this.diffScroll = VirtualListScrollHandle.new();
    this.treeScroll = ScrollHandle.new();
    this.pendingScroll = null;
    // "Already jumped to the first change" is runtime only — a saved tab.jumped would keep
    // every reopened diff stuck at the top on the next launch.
    this.jumpedTabs = new Set();
    // The open repository's changed files, and per folder that has been listed.
    this.folders = new Map();
    this.expanded = new Set();
    this.selected = null;
    this.map = null;
    this.busy = "";
    this.note = null;
    // One folder watch per folder that has an open file tab (see watchOpenFiles).
    this.fileWatches = new Map();
    // The row under the pointer: a change row's stage/unstage/discard buttons only show
    // while hovered, so the list stays quiet and the status letter keeps its place.
    this.hoverChange = null;
    // A git action (commit here, or pull/push from the graph) stamps this; refresh our view too.
    this.seenChange = shared(KEYS.changed);
    // What the tab bar's view buttons light up, and what a press there asks for (its
    // `ac-workspace.show:<view>` command lands in nextCommand below).
    setShared("ac-workspace.view", this.view);
    // The Services view (see services.js): it finds the project's own run configurations, and
    // asks back for the folder this panel is about and whether it is the view on screen.
    this.services = new Services();
    this.services.init(cx, {
      folder: () => this.place().cwd,
      shown: () => this.view === "services",
      space: () => this.space,
      // That space's own folder: a terminal cd'd into a subfolder or another repo still
      // answers from where the space lives.
      spaceFolder: () => spaces().find((s) => s.id === this.space)?.folder ?? null,
    });
    // Directory search (the Search view) and the editor's find bar: both keep their own
    // queries and options; a search task is cancelled on the next keystroke or folder change.
    this.searchInput = InputState.new({ placeholder: "Search files by content" });
    this.searchInput.on("change", (_e, cx) => this.runSearch(cx));
    this.searchInput.on("submit", (_e, cx) => this.runSearch(cx, true));
    this.findInput = InputState.new({ placeholder: "Find" });
    this.findInput.on("change", (_e, cx) => this.runFind(cx, false));
    this.findInput.on("submit", (_e, cx) => this.findNext(cx));
    this.searchToken = null; this.searchGroups = []; this.searchHits = 0; this.searchFiles = 0;
    this.searchError = null; this.searching = false;
    // The three options (case / whole word / regex), as VS Code's find widget.
    this.searchOpts = search.blankOptions(); this.findOpts = search.blankOptions();
    this.searchScope = null; // a folder picked with "Find in folder" narrows the search
    this.focusSearchPending = false;
    this.findOpen = false; this.findMatches = []; this.findAt = 0;
    this.emacsGoalCol = null; this.emacsLastPos = null; this.emacsKillRing = "";
    this.goNavHistory = [];
    this.goToolchains = new Map();
    this.goBusy = false;
    this.goHoverCard = null;
    this.goHoverBusy = false;
    this.goCursorTrack = null;
    this.goClickPos = null;
    this.goHoverHovered = false;
    this.goHoverLeaveAt = 0;
    cx.timer.every(100, (cx) => this.pollGoHover(cx));
    bindEditorKeys(cx);
    this.commitInput = InputState.new({ placeholder: "Message (⌘Enter commits what is staged)" });
    this.commitHistory = { index: -1, draft: "", root: null, applied: null };
    this.commitInputProgrammatic = false;
    this.commitInput.on("submit", (_e, cx) => this.commit(cx));
    this.commitInput.on("change", (_e, cx) => {
      if (!this.commitInputProgrammatic && !(this.commitHistory.index >= 0 && this.commitInput.value() === this.commitHistory.applied)) {
        this.commitHistory = { index: -1, draft: "", root: this.root, applied: null };
      }
      cx.notify();
    });
    // The graph column, drawn in this view's own frame: what it can't draw itself (a commit,
    // a file's diff, "Show in Changes panel") comes here.
    graphHooks.state = this;
    graphHooks.onDiff = (spec) => this.openDiff(spec, cx);
    graphHooks.onOpenFile = (spec) => this.openRepoFile(spec.root, spec.path, cx, spec.on ?? null);
    graphHooks.showChanges = () => this.show("changes", cx);
    this.graph = new Graph();
    this.graph.init(cx);
    cx.timer.every(800, (cx) => this.poll(cx));
    // The repository rows read their own dirty counts and ahead/behind: nothing else watches
    // them. 15 s, paused while the window is in the background, as the changed files are.
    cx.timer.every(15000, (cx) => {
      if (!this.scannedKey) return;
      if (typeof window !== "undefined" && window.is_window_active && !window.is_window_active()) return;
      this.triggerRepoRows(cx);
    });
    // `ac-workspace.show:<files|changes|editor>` (the tab bar's view buttons),
    // `ac-workspace.save` and `ac-workspace.close-tab` (keys.json), `ac-workspace.commit`.
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand(), at = command.indexOf(":"), what = at < 0 ? command : command.slice(0, at), arg = command.slice(at + 1);
        if (what === "show") { if (arg === "search") this.searchScope = null; this.show(arg, cx); }
        else if (what === "reveal-active") this.revealActive(cx);
        // `pane.go` handed this mod the keyboard (mod.json focusable): land it where typing
        // works. Search goes to its box; every other view has the editor open on the right, so
        // hand the keyboard to the active tab's EditorState (focusing only the container left
        // the caret nowhere — the bug TODO called out).
        else if (what === "focus") {
          // Search lands its box; a files/changes view hands the keyboard to the editor. Focus
          // the editor itself, NOT the container — a rootH.focus() on every timer tick stole the
          // keyboard back from the EditorState (its focus event fired, then blur right after).
          if (this.view === "search") {
            this.searchHandle.focus();
            for (const ms of [60, 200, 450]) cx.timer.after(ms, () => { this.searchHandle.focus(); this.searchInput.focus(); if (window.focus_next) window.focus_next(); });
          } else {
            this.handle.focus();
            const tab = this.tab();
            if (tab?.state && !renderedMd(tab)) {
              tab.state.focus();
              // One more try once layout has settled, in case the first was too early.
              cx.timer.after(80, () => { const t2 = this.tab(); if (t2?.state && !renderedMd(t2)) t2.state.focus(); });
            }
          }
        }
        // cmd-. / cmd-; toggles between this panel's editor and the agent pane on the left.
        // Enter saves the focused terminal, then pane.go:right onto this focusable mod (it sends
        // "focus", which lands the editor caret). Leave goes back with pane.focus on that saved
        // terminal — deterministic, unlike release() (which dropped the keyboard into no man's land
        // so the next enter found nothing) or pane.go:left (herdr already reports the terminal as
        // focused while the editor holds the keyboard, so there's nowhere left to go).
        else if (what === "toggle-focus") {
          const f = focused();
          if (!this.focusInEditor) {
            this.agentTerminal = f?.terminal ?? this.agentTerminal;
            this.focusInEditor = true;
            run("pane.go", { direction: "right" });
          } else {
            this.focusInEditor = false;
            const tab = this.tab();
            if (tab?.state) tab.state.blur();
            if (this.agentTerminal) run("pane.focus", { terminal: this.agentTerminal });
            else run("pane.go", { direction: "left" });
          }
        }
        else if (what === "search-in") { this.searchScope = arg || null; this.show("search", cx); }
        else if (what === "refresh") { this.refresh(cx, true); }
        else if (what === "save") this.saveActive(cx);
        // Take the disk's text again (⌘⇧R, the tab's chip, or the palette).
        else if (what === "reload") this.reloadTab(this.tab(), cx);
        else if (what === "reload-confirmed") {
          const key = arg;
          this.tabs.forEach((t) => { if (t.key === key) this.forceReload(t, cx); });
        }
        else if (what === "overwrite") this.overwrite(this.tab(), cx);
        // ⌘W: the shown editor tab. A pinned one stays; the tab menu's Close closes it.
        else if (what === "close-tab") this.closeActiveTab(cx);
        else if (what === "close-unconfirmed") this.closeTab(arg, cx);
        // The tab bar's own items, from its right-click menu.
        else if (what === "tab-pin") this.togglePinned(arg, cx);
        else if (what === "tab-close") this.maybeClose(arg, cx);
        else if (what === "tab-close-others") { this.closeOthers(arg); cx.notify(); }
        else if (what === "commit") this.commit(cx);
        else if (what === "find") this.openFind(cx);
        else if (what === "search") this.show("search", cx);
        else if (what === "md-toggle") this.toggleMarkdownMode(cx);
        else if (what === "md-bold") this.runMarkdownFormat((txt, r) => toggleMarkdownWrap(txt, r, "**"), cx);
        else if (what === "md-italic") this.runMarkdownFormat((txt, r) => toggleMarkdownWrap(txt, r, "*"), cx);
        else if (what === "md-strike") this.runMarkdownFormat((txt, r) => toggleMarkdownWrap(txt, r, "~~"), cx);
        else if (what === "md-code") this.runMarkdownFormat((txt, r) => toggleMarkdownWrap(txt, r, "`"), cx);
        else if (what === "md-link") this.runMarkdownFormat((txt, r) => insertMarkdownLink(txt, r), cx);
        else if (what === "md-task") this.runMarkdownFormat((txt, r) => toggleTaskCheckbox(txt, r), cx);
        else if (what === "md-follow-link") this.followLinkAtCursor(cx);
        else if (what === "go-def") this.goToDefinitionAtCursor(cx);
        else if (what === "go-back") this.goBackInHistory(cx);
        else if (what === "md-outline") {
          this.view = "files";
          this.folds = { ...(this.folds ?? {}), outline: this.folds?.outline === false };
          this.keep();
          cx.notify();
        }
        else if (what === "open") { if (arg) this.openFile(arg, cx); }
        // A file under a commit in the history, opened as a diff tab in the editor.
        else if (what === "diff") { try { this.openDiff(JSON.parse(arg), cx); } catch { /* a malformed press */ } }
        else if (what === "fileevent") { try { this.fileEvent(JSON.parse(arg), cx); } catch { /* a malformed press */ } }
        else if (what === "filedelete") { try { this.deleteEntry(JSON.parse(arg), cx); } catch { /* a malformed press */ } }
        else if (what === "git-file") {
          try {
            const v = JSON.parse(arg);
            const entries = v.entries ?? (v.file ? [{ ...v.file, side: v.file.side ?? "worktree" }] : []);
            if (v.action === "stage") this.stageEntries(entries, cx);
            else if (v.action === "unstage") this.unstageEntries(entries, cx);
            else if (v.action === "discard-confirmed") this.discardEntries(entries, cx);
          } catch { /* a malformed press */ }
        }
        else continue;
        cx.notify();
      }
    });
    // Restoring this space's tabs starts their folders' watches, so a file the person left
    // open is up to date as soon as they come back to it.
    if (!checking()) { this.watchOpenFiles(cx); cx.spawn(async (cx) => this.openActive(cx, { focus: false })); }
  }

  // The wrapper's close (it is the exported view): drop the graph's hooks, then let go of
  // every editor this copy kept.

  // ---- persistence

  // Take the saved state for a space out of the buckets, claiming the migrated legacy
  // bucket for the first space that asks for it.
  adopt(id) { return loadBucket(this.buckets, id); }

  keep() {
    saveBucket(this.buckets, this.space, { view: this.view, sidebar: this.sidebar, split: this.split, diffSplit: this.diffSplit, folds: this.folds, historyHeight: this.historyHeight, outlineHeight: this.outlineHeight, tabs: this.tabs, active: this.active, picked: this.picked, addedRepos: this.addedRepos, changeTree: this.changeTree, softWrap: this.softWrap, collapsedDirs: [...(this.collapsedDirs ?? [])] });
    try { localStorage.setItem(STORE, JSON.stringify(this.buckets)); } catch {}
  }

  // Called from render(): the active space changed, so leave this space's editor as it was
  // (text stays in its tabs, only the retained editor is released) and bring the new one's back.
  switchSpace(cx) {
    this.keep();
    for (const tab of this.tabs) this.closeState(tab);
    this.space = spaceId();
    const saved = this.adopt(this.space);
    this.view = saved.view; this.sidebar = saved.sidebar; this.split = saved.split; this.folds = saved.folds;
    this.changeTree = saved.changeTree !== false; this.softWrap = saved.softWrap !== false; this.collapsedDirs = new Set(saved.collapsedDirs);
    this.diffSplit = saved.diffSplit; this.historyHeight = saved.historyHeight || null;
    this.outlineHeight = saved.outlineHeight || null;
    this.outlineCollapsed = new Set();
    this.tabs = saved.tabs; this.active = saved.active; this.picked = saved.picked ?? null; this.addedRepos = saved.addedRepos ?? [];
    this.repos = []; this.repoStatus = {}; this.scannedKey = null; this.repoSkipped = false;
    // History reads from the picked repository, which belongs to this space. Carry it over,
    // or the graph keeps its old folder and `graph.pane()` sees no key change to refresh on.
    this.graph.folder = this.picked?.cwd ?? null;
    this.graph.on = this.picked?.on ?? null;
    this.graph.opened = null;
    this.graph.refresh(cx, true);
    // Different space, different diffs: a key reused here must still jump to its first change.
    this.jumpedTabs.clear();
    setShared("ac-workspace.view", this.view);
    this.selected = null; this.expanded = new Set(); this.folders = new Map();
    this.nextAt = 0;
    // The other space's tabs came with their own folders: watch those, not the ones left.
    this.watchOpenFiles(cx);
    cx.spawn(async (cx) => this.openActive(cx, { focus: false }));
    // No cx.notify() here: render() calls switchSpace() during the render phase, and a
    // notify there is rejected. The current render already draws the new space's state,
    // and openActive's async reads notify when they finish.
  }

  // A view picked from the tab bar's buttons (ac-tabs): the panel has no activity bar.
  show(view, cx) {
    if (view === "editor") { this.handle.focus(); const tab = this.tab(); if (tab?.state) tab.state.focus(); cx.notify(); return; }
    if (!VIEWS.some((v) => v.id === view)) return;
    this.view = view;
    this.handle.focus();
    setShared("ac-workspace.view", view);
    this.keep();
    // Search reads when the query changes; the other views read at once.
    if (view === "search") {
      this.runSearch(cx);
      // cmd-shift-f / a view button should land the caret in the search box, ready to
      // type. The Input only exists after this render, so ask searchView() to focus it.
      this.focusSearchPending = true;
    } else this.poll(cx);
    if (view === "files") {
      const tab = this.tab();
      if (tab?.kind === "file" && tab.path) this.reveal(tab.path, cx);
    }
    this.nextAt = 0;
    cx.notify();
  }

  // Move the keyboard into a text box inside this layout block. A block's Input only takes
  // the keyboard while its pane has it, so focus the root/box handle first, then let the
  // window walk onto the box's tab stop (window.focus_next). Retried because the box is
  // drawn by the frame that asked for it. This is the one path that reliably puts the caret in.
  grabText(input, cx, rootH, ms = [60, 200, 450]) {
    const h = rootH ?? this.searchHandle;
    h.focus();
    for (const t of ms) cx.timer.after(t, () => {
      h.focus();
      // The box takes the keyboard last: a `focus_next()` AFTER `input.focus()` walks the
      // keyboard onto the next tab stop and blurs the box again, so typing and Esc land
      // nowhere. Let the window settle onto the box's tab stop first, then focus it.
      if (window.focus_next) window.focus_next();
      input.focus();
    });
  }

  // Put the caret in the search box. A layout block's Input only holds the keyboard while
  // this mod's pane has it, so the root handle is focused first and the box retried a few
  // ticks later, once the widget is laid out (an overlay gets the keyboard for free; a
  // block gets it from pane.go or a press, which the search button/keys do first).
  armFocusSearch(cx) { this.grabText(this.searchInput, cx, this.searchHandle); }

  // ---- where the tab works

  place() { return location(); }
  // The repository the Source control view works in: the picked one when set, else
  // whatever repository the focused folder belongs to. Files keeps using `place()`.
  repoPlace() { return this.picked ?? this.place(); }

  // Its folder moved: everything read for the old one goes at once, and the new one is read
  // from the timer, so render() starts no work of its own.
  placeState(cx) {
    if (spaceId() !== this.space) this.switchSpace(cx);
    const p = this.place(), key = placeKey(p);
    if (this.map !== key) {
      this.map = key;
      this.cancelSearch();
      this.changes = []; this.root = null; this.hasHead = false; this.error = null; this.limited = false; this.inProgressOp = null;
      this.folders = new Map(); this.expanded = new Set(); this.selected = null;
        this.ready = false; this.nextAt = 0;
      // A picked repository follows its space, not the focused folder; leaving the
      // folder still scans the repository list for that folder anew.
      this.repos = []; this.repoStatus = {};
    }
    return p;
  }

  // Pick a repository from the Source control list (or "Follow folder" to clear it).
  // Changes and History read from here; Files does not. The choice is kept per space.
  pickRepo(picked, cx) {
    this.picked = picked && typeof picked.cwd === "string" ? { cwd: picked.cwd, on: picked.on ?? null } : null;
    this.keep();
    // Files keeps its tree: only what Source control reads comes back empty.
    this.root = null; this.changes = []; this.hasHead = false; this.error = null; this.limited = false; this.inProgressOp = null;
    this.selected = null; this.ready = false; this.nextAt = 0;
    this.scannedKey = null; this.repos = []; this.repoStatus = {};
    this.graph.folder = this.picked?.cwd ?? null;
    this.graph.on = this.picked?.on ?? null;
    this.graph.opened = null;
    this.graph.refresh(cx, true);
    this.scanRepos(cx, true);
    this.refresh(cx, true);
    cx.notify();
  }

  // The one refresh: the repository list (folders and every row's status) and, under it, the
  // pinned repository's changed files. The history reads itself (its .git watch) but a failed
  // read leaves it stale, so it is asked too.
  refreshAll(cx) {
    this.repos = []; this.repoStatus = {}; this.scannedKey = null;
    this.scanRepos(cx, true);
    this.nextAt = 0;
    this.refresh(cx, true);
    this.graph.refresh(cx, true);
    cx.notify();
  }

  // The repository list: the focused folder itself and its Git children, three levels down.
  // Read one status per found repository; rows arrive as each call finishes.
  scanRepos(cx, force = false) {
    const p = this.place(), key = placeKey(p);
    if (!force && (this.scanning === key || this.scannedKey === key)) return;
    this.scanning = key;
    // A person's home folder (and /, /Users) is too big to walk, and on macOS walking it asks
    // for Documents and Downloads. The list says so instead of searching, and still shows the
    // repository the panel pinned.
    this.repoSkipped = !git.shouldScan(p.cwd, p.on);
    cx.spawn(async (cx) => {
      try {
        const ignored = [...ignoredRepositoriesFromSettings(settings())];
        const base = appHome();
        if (base) {
          for (const file of [`${base}/settings.json`, `${base}/ac-workspace.json`]) {
            try {
              const raw = await readTextFile(file, { on: null });
              if (raw) ignored.push(...ignoredRepositoriesFromSettings(JSON.parse(raw)));
            } catch {}
          }
        }
        const uniqueIgnored = [...new Set(ignored)];
        const homeDir = p.on ? null : home();
        const root = await git.repository(p.cwd, p.on);
        // The folder itself when it is a repository, then what `find` finds below it.
        const found = this.repoSkipped ? [] : await git.scanRepositories(root ?? p.cwd, p.on, uniqueIgnored);
        const rootVisible = root && !isRepoIgnored(root, uniqueIgnored, homeDir);
        const repos = rootVisible ? [{ path: root, name: nameOf(root) ?? root, group: "" }, ...found.filter((r) => r.path !== root)] : [...found];
        // Manually added repositories for this space stay in the list across folder changes
        // and restarts until explicitly removed.
        for (const entry of this.addedRepos ?? []) {
          if (!repos.some((r) => r.path === entry.cwd)) {
            repos.push({ path: entry.cwd, name: nameOf(entry.cwd) ?? entry.cwd, group: "", added: true, on: entry.on ?? null });
          }
        }
        // A pinned repository outside this folder still belongs in the list: it is what the
        // Changes and History beside it are reading.
        if (this.picked && !repos.some((r) => r.path === this.picked.cwd)) {
          repos.unshift({ path: this.picked.cwd, name: nameOf(this.picked.cwd) ?? this.picked.cwd, group: "", pinned: true, on: this.picked.on ?? null });
        }
        if (this.scanning !== key) return;
        this.repos = repos; this.scannedKey = key; this.repoError = null;
        cx.notify();
        await this.readRepoRows(cx);
        if (this.scannedKey === key) this.watchRepoDirs(cx);
      } catch (e) {
        if (this.scanning === key) this.repoError = String(e?.message ?? e);
      } finally {
        if (this.scanning === key) this.scanning = null;
        cx.notify();
      }
    });
  }

  triggerRepoRows(cx) {
    if (!this.scannedKey) return;
    if (this.readingRows) { this.rowsPending = true; return; }
    this.readingRows = true;
    cx.spawn(async (cx) => {
      try {
        do {
          this.rowsPending = false;
          await this.readRepoRows(cx);
        } while (this.rowsPending);
      } finally {
        this.readingRows = false;
      }
    });
  }

  // Every row's status, one `git status` each, on the machine its folder is on. Kept in one
  // place so the scan, the timer and the .git watchers all read the same way.
  async readRepoRows(cx) {
    const p = this.place(), repos = this.repos ?? [], key = placeKey(p);
    const statuses = {};
    const buckets = new Map();
    for (const r of repos) {
      const on = (r.on !== undefined ? r.on : (r.pinned ? this.picked?.on : p.on)) ?? null;
      const k = on ?? "";
      if (!buckets.has(k)) buckets.set(k, { on, paths: [] });
      buckets.get(k).paths.push(r.path);
    }
    for (const bucket of buckets.values()) {
      if (!bucket.paths.length) continue;
      Object.assign(statuses, await git.readRepositoryRows(bucket.paths, bucket.on));
    }
    if (placeKey(this.place()) !== key) return;
    this.repoStatus = statuses;
    cx.notify();
  }

  // The rows' dirty counts and ahead/behind read on their own: a 15 s timer, plus a
  // <repo>/.git watch on this machine so a commit or checkout shows at once. Reads skip when
  // the window is in the background, as the changed-files list does.
  // Local repositories only: another machine's .git cannot be watched from here. Started
  // beside each scan (this copy's init task), so the loop outlives the scan that found them.
  watchRepoDirs(cx) {
    const p = this.place();
    for (const repo of this.repos ?? []) {
      const machine = repo.on !== undefined ? repo.on : (repo.pinned ? this.picked?.on ?? null : p.on);
      if (machine) continue;
      if (this.rowsWatched.has(repo.path)) continue;
      this.rowsWatched.add(repo.path);
      const key = this.scannedKey;
      cx.spawn(async (cx) => {
        try {
          for (;;) {
            await watchFolder(`${repo.path}/.git`);
            if (this.scannedKey !== key) break;
            if (!(this.repos ?? []).some((r) => r.path === repo.path)) break;
            if (!this.readingRows) { this.triggerRepoRows(cx); }
          }
        } catch { /* a worktree's .git is a file: the timer covers it */ }
        this.rowsWatched.delete(repo.path);
      });
    }
  }

  // ---- reading

  poll(cx) {
    const changed = shared(KEYS.changed);
    // A Git action (a discard, a commit run from the graph's pull/push, another window's
    // checkout) moved files under the open tabs: they read the disk again, not just the list.
    if (changed !== this.seenChange) { this.seenChange = changed; this.nextAt = 0; this.reloadChangedTabs(cx); this.triggerRepoRows(cx); }
    const p = this.place();
    if (placeKey(p) !== this.map) return this.refresh(cx, true);
    // Search needs the repository root resolved once too, so a search opened
    // before the Files view can still find the Git root rather than a subfolder.
    if (this.view !== "files" && this.view !== "changes" && this.view !== "search") return;
    // The list follows the focused folder; a picked repository keeps its own source.
    // One scan per folder and machine; the Refresh button and a new pin ask for another.
    if (this.scannedKey !== placeKey(p)) this.scanRepos(cx);
    // Nothing is read until the workspace has something to show; after that, not while the
    // window is in the background.
    if (this.ready && typeof window !== "undefined" && window.is_window_active && !window.is_window_active()) return;
    if (Date.now() < (this.nextAt ?? 0)) return;
    this.refresh(cx);
  }

  refresh(cx, force = false) {
    const p = this.place(), key = placeKey(this.repoPlace());
    // Nothing to read without a folder: said once, and no Git call is made for it.
    if (!p.cwd) { this.error = "No folder: focus a terminal in a repository."; this.ready = true; this.reading = false; return; }
    // Files keeps the tree it already lists; only Source control's read starts over.
    const used = this.repoPlace();
    const filesKey = placeKey(p);
    if (filesKey !== this.map) {
      this.map = filesKey; this.root = null; this.filesRoot = null; this.changes = []; this.hasHead = false; this.error = null; this.limited = false; this.inProgressOp = null;
      this.folders = new Map(); this.expanded = new Set(); this.selected = null;
      this.ready = false; this.nextAt = 0;
      this.repos = []; this.repoStatus = {}; this.scannedKey = null; this.repoSkipped = false;
      this.rowsWatched = new Set();
      this.watch(p, filesKey, cx);
    }
    if (this.repoKey !== key) { this.repoKey = key; this.root = null; this.changes = []; this.ready = false; }
    if (this.reading) return;
    this.reading = true;
    this.nextAt = Date.now() + 10000;
    const on = used.on, map = this.map;
    cx.spawn(async (cx) => {
      try {
        // Files reads the focused folder's repository; Source control reads the picked one,
        // which falls back to that same repository when nothing is picked.
        const folderRoot = await git.repository(p.cwd, on);
        if (map !== this.map || placeKey(this.repoPlace()) !== key) return;
        this.filesRoot = folderRoot;
        if (this.pendingReveal) {
          const pending = this.pendingReveal;
          this.pendingReveal = null;
          if (folderRoot && this.view === "files") this.reveal(pending, cx);
        }
        const root = this.picked ? this.picked.cwd : folderRoot;
        this.root = root;
        if (!root) { this.error = "Select a repository below, or focus a terminal in one."; this.changes = []; this.inProgressOp = null; this.ready = true; return; }
        this.error = null;
        const read = await git.readChanges(root, on);
        if (map !== this.map || placeKey(this.repoPlace()) !== key) return;
        // A status read that shows a different stamp for a path means something moved on disk:
        // a remote machine's checkout, another window, an agent. The local watchFolder only
        // covers this machine, so this comparison is the fallback that closes the gap. Only
        // the paths that actually moved are reloaded, not every tab.
        const moved = changedPaths(root, this.changes, read.files);
        this.changes = read.files; this.hasHead = read.hasHead; this.limited = read.limited; this.inProgressOp = read.inProgress ?? null;
        if (moved.length) this.reloadChangedTabs(cx, moved, on ?? null);
        this.ready = true;
        if (map === this.map && this.view === "files" && folderRoot) this.loadFolder(folderRoot, map, cx);
      } catch (e) {
        if (map === this.map) { this.error = String(e?.message ?? e); this.ready = true; }
      } finally {
        // Always: a read that landed after the folder moved must not keep the next one waiting.
        this.reading = false;
        cx.notify();
      }
    });
  }

  // One folder listed; another machine's is read there.
  loadFolder(path, key, cx) {
    const known = this.folders.get(path);
    if (known?.loading || known?.entries) return;
    this.folders.set(path, { loading: true });
    const on = this.place().on;
    cx.spawn(async (cx) => {
      try {
        const entries = await listFolder(path, on);
        if (this.map !== key) return;
        this.folders.set(path, { entries });
      } catch (e) {
        if (this.map === key) this.folders.set(path, { error: String(e?.message ?? e) });
      }
      cx.notify();
    });
  }

  // A change under the root, or in the open repository's .git, reads the status again soon.
  watch(p, key, cx) {
    if (p.on || this.watching === key) return;
    this.watching = key;
    const folder = p.cwd;
    cx.spawn(async (cx) => {
      try {
        while (this.map === key && this.watching === key) {
          const paths = await watchFolder(folder);
          if (this.map !== key) return;
          if (paths.length) {
            this.nextAt = 0;
            // An open tab under a changed path reads the disk again, not only the tree.
            this.reloadChangedTabs(cx, paths, null);
            const dirs = new Set(paths.map((f) => dirOf(f)));
            for (const dir of dirs) if (this.folders.get(dir)?.entries) this.folders.delete(dir);
            this.refresh(cx, true);
          }
        }
      } catch { if (this.watching === key) this.watching = null; }
    });
  }

  // ---- tabs

  tab() { return this.tabs.find((t) => t.key === this.active) ?? null; }
  tabIndex() { return this.tabs.findIndex((t) => t.key === this.active); }

  pickTab(key, cx) {
    if (this.active === key) return;
    this.goHoverCard = null;
    this.closeState(this.tab());
    this.active = key;
    this.keep();
    // Picking a tab is the moment its file is about to be looked at: make sure its folder is
    // watched, whether the tab was just opened or restored with the space.
    this.watchOpenFiles(cx);
    cx.spawn(async (cx) => this.openActive(cx));
    cx.notify();
  }

  // A tab's editor, released when another takes the keyboard.
  closeState(tab) { if (tab?.state) { tab.state.release(); tab.state = null; } }

  // A tab with unsaved text asks first (the shipped confirm dialog); the rest go at once.
  maybeClose(key, cx) {
    const tab = this.tabs.find((t) => t.key === key);
    if (!tab) return;
    if (tab.kind === "file" && tab.state && !tab.readonly && tab.state.value() !== tab.saved) {
      openOverlay({ mod: "confirm", kind: "dialog", width: 420, height: 200, props: {
        title: `${nameOf(tab.path)} has unsaved changes`,
        detail: "Closing it throws them away. Save first with the Save button (or Cmd+S), or confirm to close without saving.",
        command: { name: `ac-workspace.close-unconfirmed:${key}` } } });
      return;
    }
    this.closeTab(key, cx);
  }

  closeTab(key, cx) {
    const at = this.tabs.findIndex((t) => t.key === key);
    if (at < 0) return;
    const gone = this.tabs[at];
    if (gone.key === this.active) this.closeState(gone);
    // A reopened diff starts at its first change again.
    this.jumpedTabs.delete(key);
    this.tabs = this.tabs.filter((t) => t.key !== key);
    if (gone.key === this.active) {
      const next = this.tabs[at] ?? this.tabs[at - 1] ?? null;
      this.active = next?.key ?? null;
      if (next) cx.spawn(async (cx) => this.openActive(cx));
    }
    // A folder whose last open file just closed stops being watched.
    this.watchOpenFiles(cx);
    this.keep();
    cx.notify();
  }

  closeOthers(keep) {
    for (const t of this.tabs) if (t.key !== keep) this.closeState(t);
    this.tabs = this.tabs.filter((t) => t.key === keep);
    this.active = keep;
    this.keep();
  }

  // Pin or unpin an editor tab (VS Code's). A pin is a number: its place among the pinned
  // tabs, so they stay in the order they were pinned. Pinning does not select: the tab you
  // are reading is still the one the editor shows.
  setPinned(key, on, cx) {
    const tab = this.tabs.find((t) => t.key === key);
    if (!tab) return;
    const is = typeof tab.pinned === "number";
    if (on === is) return;
    this.tabs = this.tabs.map((t) => {
      if (t.key !== key) return t;
      const { pinned: _old, ...rest } = t;
      return on ? { ...rest, pinned: nextPinPlace(this.tabs) } : rest;
    });
    this.keep();
    cx.notify();
  }

  togglePinned(key, cx) {
    const tab = this.tabs.find((t) => t.key === key);
    if (tab) this.setPinned(key, typeof tab.pinned !== "number", cx);
  }

  // The editor's ⌘W: close the shown tab. A pinned one stays, as in VS Code's editor, where
  // pinning is how a tab is kept; the tab menu's Close closes either kind.
  closeActiveTab(cx) {
    const tab = this.tab();
    if (!tab) return;
    if (typeof tab.pinned === "number") return;
    this.maybeClose(tab.key, cx);
  }

  // Keep keyboard focus inside the workspace when a tab becomes active: diff tabs and
  // rendered Markdown pages have no mounted Editor, and a newly created EditorState may
  // not be mounted until the next frame.
  focusTab(tab, cx) {
    this.handle.focus();
    if (tab?.kind === "file" && tab.state && !renderedMd(tab) && !this.findOpen) {
      tab.state.focus();
      if (cx?.timer) {
        const key = tab.key;
        for (const ms of [30, 120]) cx.timer.after(ms, () => {
          if (this.active === key && tab.state && !renderedMd(tab) && !this.findOpen) tab.state.focus();
        });
      }
    }
  }

  // Opening it reads what the tab needs: a file's text, or a diff's lines.
  openActive(cx, { focus = true } = {}) {
    const tab = this.tab();
    if (!tab) return;
    if (tab.kind === "file" && tab.text === null && !tab.error) this.loadFile(tab, cx, { focus });
    // Text kept from before, editor released on switch-away: rebuild it now, or the tab
    // sits at "Reading the file…" with cached text and no editor forever.
    else if (needsEditor(tab)) {
      this.makeEditor(tab);
      // A tab the disk moved under (a discard while it was hidden, or a save that was
      // refused) catches up on the way back instead of showing text that is no longer there.
      if (tab.stale && !tab.dirty) this.forceReload(tab, cx);
      else if (tab.stale === "gone") tab.error = "This file is gone. It was deleted, or moved away from this path.";
    }
    if (tab.kind === "diff" && tab.rows === null && !tab.error) this.loadDiff(tab, cx);
    if (tab.pendingJump && tab.text !== null) this.applyPendingJump(tab, cx);
    else if (focus) this.focusTab(tab, cx);
    if (this.findOpen) this.runFind(cx);
    if (this.view === "files" && tab.kind === "file" && tab.path) this.reveal(tab.path, cx);
  }

  loadFile(tab, cx, { focus = true } = {}) {
    const key = tab.key;
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(tab.path, { on: tab.on ?? null });
        if (text === null) throw new Error("This file is gone.");
        if (text.includes("\0")) { tab.preview = "binary"; tab.text = ""; tab.saved = ""; return cx.notify(); }
        if (IMAGES.has(extOf(tab.path))) { tab.preview = "image"; tab.text = ""; tab.saved = ""; return cx.notify(); }
        tab.text = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
        tab.saved = tab.text;
        tab.truncated = text.length > MAX_TEXT;
        tab.preview = null;
        if (this.active === key) {
          this.makeEditor(tab);
          if (!tab.on && isGoPath(tab.path)) this.warmupGoTab(tab, cx);
          if (tab.pendingJump) this.applyPendingJump(tab, cx);
          // Give the keyboard to the workspace/editor only when opened/picked directly,
          // not when restoring tabs on space switch or startup.
          else if (focus) this.focusTab(tab, cx);
          if (this.findOpen) this.runFind(cx);
        }
      } catch (e) {
        if (this.tabs.includes(tab)) tab.error = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  // The one retained state per open file tab: a real editor when it can be written, a
  // read-only one for another machine's file.
  makeEditor(tab) {
    if (tab.state || tab.text === null) return;
    const t = theme();
    tab.readonly = Boolean(tab.on);
    tab.state = EditorState.new({
      font_family: editorFontFamily(),
      language: languageOf(tab.path) ?? "txt",
      value: tab.text,
      readonly: tab.readonly,
      soft_wrap: this.softWrap !== false,
      syntax: vscodeSyntaxPalette(t),
    });
    tab.mdLastText = tab.text;
    tab.mdSuppressAuto = false;
    tab.state.on("change", (_e, cx) => {
      let val = tab.state.value();
      if (isMarkdown(tab.path) && !tab.readonly && !tab.mdSuppressAuto) {
        const sel = tab.state.selected_range();
        if (sel && sel.start === sel.end) {
          const edit = markdownEnterEdit(tab.mdLastText, val, sel.start);
          if (edit) {
            tab.mdSuppressAuto = true;
            try {
              tab.state.set_selected_range({ start: edit.start, end: edit.end });
              tab.state.replace(edit.text);
              tab.state.set_selected_range({ start: edit.cursor, end: edit.cursor });
              val = tab.state.value();
            } finally {
              tab.mdSuppressAuto = false;
            }
          }
        }
      }
      tab.mdLastText = val;
      tab.dirty = val !== tab.saved;
      tab.mdSelText = null;
      cx.notify();
    });
    tab.state.on("focus", () => { this.editorFocused = true; this.focusInEditor = true; });
    tab.state.on("blur", () => { this.editorFocused = false; this.focusInEditor = false; });
  }

  // Toggle soft wrap for all open editors in this space and persist the preference.
  toggleSoftWrap(cx) {
    this.softWrap = !this.softWrap;
    for (const tab of this.tabs) {
      if (tab.state?.set_soft_wrap) tab.state.set_soft_wrap(this.softWrap);
    }
    this.keep();
    cx.notify();
  }

  runEmacsAction(op, cx) {
    const tab = this.tab();
    if (!tab || tab.kind !== "file" || !tab.state) return;
    this.runEmacsOnState(tab.state, op, cx, { readonly: tab.readonly });
  }

  /** Apply an Emacs-style edit/motion to any InputState or EditorState. */
  runEmacsOnState(state, op, _cx, opts = {}) {
    if (!state) return;
    const text = state.value();
    const sel = state.selected_range();
    const keepGoal = (op === "p" || op === "n") && this.emacsLastPos === sel.start;
    const res = emacsEdit(text, sel, op, {
      readonly: Boolean(opts.readonly),
      goalCol: keepGoal ? this.emacsGoalCol : null,
      killRing: this.emacsKillRing,
    });
    if (!res) return;
    this.emacsGoalCol = res.goalCol;
    if (res.killRing !== undefined) this.emacsKillRing = res.killRing;
    if (res.replace) {
      state.set_selected_range({ start: res.replace.start, end: res.replace.end });
      state.replace(res.replace.text);
      state.set_selected_range({ start: res.replace.cursor, end: res.replace.cursor });
      this.emacsLastPos = res.replace.cursor;
    } else if (res.cursor !== undefined) {
      state.set_selected_range({ start: res.cursor, end: res.cursor });
      this.emacsLastPos = res.cursor;
    }
  }

  // True when the keyboard is inside this panel (a box or an editor). Informational: the cmd-.
  // toggle flips this.focusInEditor instead of trusting this.
  hasKeyboard() {
    return this.handle.is_focused() || this.searchHandle.is_focused() || this.findHandle.is_focused() || Boolean(this.editorFocused);
  }

  // ---- the disk moving under a tab

  // A tab takes the disk's text: the mounted editor when there is one, and the cached text
  // either way. `saved` follows the disk, so the next save compares against what is there now.
  applyText(tab, text) {
    const shown = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
    // saved first: the editor's change event reads it, so the tab is not left looking dirty.
    tab.text = shown; tab.saved = shown; tab.truncated = text.length > MAX_TEXT;
    tab.preview = null; tab.error = null; tab.stale = null; tab.dirty = false;
    tab.mdLastText = shown;
    if (parseConflicts(shown).length > 0) tab.rendered = false;
    if (tab.state) {
      tab.mdSuppressAuto = true;
      try { tab.state.set_value(shown); } finally { tab.mdSuppressAuto = false; }
    }
    // A Markdown tab cannot build an editor while it shows the rendered page; it reads the
    // new text from `tab.text` when the person switches to the source (see fileBody).
    else if (this.active === tab.key && !renderedMd(tab)) this.makeEditor(tab);
  }

  // ---- Markdown language features (formatting, outline jump, link/file navigation)

  toggleMarkdownMode(cx) {
    const tab = this.tab();
    if (!tab || tab.kind !== "file" || !isMarkdown(tab.path) || tab.preview || tab.error) return;
    tab.rendered = !renderedMd(tab);
    if (!tab.rendered) {
      this.makeEditor(tab);
      if (tab.state) {
        this.handle.focus();
        tab.state.focus();
      }
    }
    cx.notify();
  }

  runMarkdownFormat(fn, cx) {
    const tab = this.tab();
    if (!tab || tab.kind !== "file" || !isMarkdown(tab.path) || tab.readonly || !tab.state) return;
    if (renderedMd(tab)) tab.rendered = false;
    const text = tab.state.value() ?? "";
    const range = tab.state.selected_range() ?? { start: 0, end: 0 };
    const edit = fn(text, range);
    if (!edit) return;
    tab.mdSuppressAuto = true;
    try {
      tab.state.set_selected_range({ start: edit.start, end: edit.end });
      tab.state.replace(edit.text);
      tab.state.set_selected_range({ start: edit.cursorStart ?? edit.start, end: edit.cursorEnd ?? edit.cursorStart ?? edit.start });
      tab.mdLastText = tab.state.value();
      tab.dirty = tab.mdLastText !== tab.saved;
    } finally {
      tab.mdSuppressAuto = false;
    }
    tab.state.focus();
    cx.notify();
  }

  jumpToOffset(tab, start, end = start, cx = null, { center = false } = {}) {
    if (!tab || tab.kind !== "file") return;
    if (isMarkdown(tab.path) && renderedMd(tab)) tab.rendered = false;
    this.makeEditor(tab);
    const apply = () => {
      if (!tab.state) return;
      const text = tab.state.value() ?? "";
      const len = text.length;
      const s = Math.max(0, Math.min(start, len));
      const e = Math.max(s, Math.min(end, len));
      if (!center || !cx) {
        tab.state.set_selected_range({ start: s, end: e });
        this.handle.focus();
        tab.state.focus();
        return;
      }
      const boxH = this.mdEditorBox?.height ? this.mdEditorBox.height / zoomOf() : 600;
      const fontSize = Number(settings()?.font_size) || 14;
      const visibleRows = Math.max(8, Math.floor(boxH / (fontSize * 1.48)));
      const aboveRows = Math.max(2, Math.floor(visibleRows * 0.30));
      const belowRows = Math.max(4, Math.floor(visibleRows * 0.65));
      const lines = text.split("\n");
      let targetLine = 1;
      let acc = 0;
      for (let i = 0; i < lines.length; i++) {
        const nextAcc = acc + lines[i].length + 1;
        if (s < nextAcc || i === lines.length - 1) { targetLine = i + 1; break; }
        acc = nextAcc;
      }
      const lineOffset = (line1) => {
        let off = 0;
        for (let i = 1; i < line1 && i <= lines.length; i++) off += lines[i - 1].length + 1;
        return Math.min(off, len);
      };
      const topAnchor = lineOffset(Math.max(1, targetLine - aboveRows));
      const botAnchor = lineOffset(Math.min(lines.length, targetLine + belowRows));
      this.handle.focus();
      tab.state.focus();
      tab.state.set_selected_range({ start: topAnchor, end: topAnchor });
      cx.timer.after(16, () => {
        if (!tab.state) return;
        tab.state.set_selected_range({ start: botAnchor, end: botAnchor });
        cx.timer.after(16, () => {
          if (!tab.state) return;
          tab.state.set_selected_range({ start: s, end: e });
          tab.state.focus();
        });
      });
    };
    if (center && cx) {
      cx.timer.after(30, () => apply());
      cx.notify();
    } else {
      apply();
      if (cx) {
        cx.timer.after(30, () => apply());
        cx.notify();
      }
    }
  }

  applyPendingJump(tab, cx) {
    const jump = tab?.pendingJump;
    if (!jump) return;
    tab.pendingJump = null;
    const text = tab.state ? (tab.state.value() ?? "") : (tab.text ?? "");
    if (jump.offset !== undefined) {
      this.jumpToOffset(tab, jump.offset, jump.offset, cx, { center: true });
      return;
    }
    if (jump.line) {
      if (jump.col) {
        const { start, end } = lineColToOffset(text, jump.line, jump.col, jump.endLine ?? jump.line, jump.endCol ?? jump.col);
        this.jumpToOffset(tab, start, end, cx, { center: true });
        return;
      }
      const lines = text.split("\n");
      let offset = 0;
      for (let i = 1; i < jump.line && i <= lines.length; i++) offset += lines[i - 1].length + 1;
      const lineLen = (lines[jump.line - 1] ?? "").length;
      this.jumpToOffset(tab, offset, offset + lineLen, cx, { center: true });
      return;
    }
    if (jump.slug) {
      const headings = parseMarkdownOutline(text);
      const hit = headings.find((h) => h.slug === jump.slug) ?? headings.find((h) => h.slug.startsWith(jump.slug));
      if (hit) {
        this.jumpToOffset(tab, hit.offset, hit.endOffset, cx);
        return;
      }
    }
    this.focusTab(tab, cx);
  }

  followMarkdownLink(tab, rawUrl, cx, kind = "link") {
    if (!tab || !rawUrl) return;
    const resolved = resolveMarkdownTarget(tab.path, rawUrl, kind, this.filesRoot);
    if (!resolved) return;
    if (resolved.kind === "external") {
      if (cx?.open_url) {
        cx.open_url(resolved.url);
        return;
      }
      const platform = window()?.platform ?? "macos";
      const cmd = platform === "windows" ? "cmd" : platform === "linux" ? "xdg-open" : "open";
      const args = platform === "windows" ? ["/c", "start", "", resolved.url] : [resolved.url];
      exec(cmd, args).catch(() => {});
      return;
    }
    if (resolved.kind === "anchor") {
      tab.pendingJump = { slug: resolved.slug, line: resolved.line };
      this.applyPendingJump(tab, cx);
      return;
    }
    if (resolved.kind === "file") {
      const on = tab.on ?? this.place().on ?? null;
      const key = `file:${on ?? ""}:${resolved.path}`;
      const existing = this.tabs.find((t) => t.key === key);
      if (existing) {
        if (resolved.slug || resolved.line) existing.pendingJump = { slug: resolved.slug, line: resolved.line };
        this.pickTab(key, cx);
        return;
      }
      this.openFile(resolved.path, cx, on, resolved.slug || resolved.line ? { slug: resolved.slug, line: resolved.line } : null);
    }
  }

  followLinkAtCursor(cx, { silent = false } = {}) {
    const tab = this.tab();
    if (!tab || tab.kind !== "file" || !tab.state) return;
    if (isGoPath(tab.path)) {
      this.goToDefinitionAtCursor(cx, { silent });
      return;
    }
    const text = tab.state.value() ?? "";
    const sel = tab.state.selected_range();
    if (!sel) return;
    const hit = parseMarkdownLinkAt(text, sel.start);
    if (!hit) {
      if (!silent) notify({ title: "No link at cursor", body: "Place the cursor on a Markdown link, [[wikilink]], or file path.", level: "info" });
      return;
    }
    this.followMarkdownLink(tab, hit.target, cx, hit.kind);
  }

  warmupGoTab(tab, cx) {
    if (!tab || tab.on || !isGoPath(tab.path) || this.goToolchains.has(tab.path)) return;
    const root = this.filesRoot || this.root || dirOf(tab.path);
    this.goToolchains.set(tab.path, { status: "warming" });
    cx.spawn(async (cx) => {
      const res = await warmupGopls(tab.path, root, tab.dirty && tab.state ? tab.state.value() : null, cx);
      if (res?.ok && res.toolchain) {
        this.goToolchains.set(tab.path, { status: "ready", ...res.toolchain });
      } else {
        this.goToolchains.set(tab.path, { status: "error", error: res?.error || "gopls unavailable" });
      }
      cx.notify();
    });
  }

  goToDefinitionAtCursor(cx, { silent = false } = {}) {
    const tab = this.tab();
    if (!tab || tab.kind !== "file" || !tab.state || tab.on || !isGoPath(tab.path)) return;
    this.goHoverCard = null;
    const text = tab.state.value() ?? "";
    const sel = tab.state.selected_range();
    if (!sel) return;
    const { line, character } = offsetToLineCol(text, sel.start);
    const root = this.filesRoot || this.root || dirOf(tab.path);
    this.goBusy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await goDefinition(tab.path, root, line, character, tab.dirty ? text : null, cx);
        if (res?.toolchain) {
          this.goToolchains.set(tab.path, { status: "ready", ...res.toolchain });
        }
        if (!res?.ok) {
          if (!silent) notify({ title: "Go to Definition failed", body: res?.error || "gopls error", level: "warn" });
          return;
        }
        const loc = res.locations?.[0];
        if (!loc?.file) {
          if (!silent) notify({ title: "No definition found", body: `${nameOf(tab.path)}:${line + 1}:${character + 1}`, level: "info" });
          return;
        }
        this.goNavHistory = [...this.goNavHistory.slice(-29), { path: tab.path, on: tab.on ?? null, offset: sel.start }];
        const sameFile = loc.file === tab.path;
        if (sameFile) {
          const { start, end } = lineColToOffset(text, loc.line, loc.col, loc.endLine, loc.endCol);
          this.jumpToOffset(tab, start, end, cx, { center: true });
          return;
        }
        const jump = { line: loc.line, col: loc.col, endLine: loc.endLine, endCol: loc.endCol };
        const key = `file:${tab.on ?? ""}:${loc.file}`;
        const existing = this.tabs.find((t) => t.key === key);
        if (existing) {
          existing.pendingJump = jump;
          this.pickTab(key, cx);
        } else {
          this.openFile(loc.file, cx, tab.on ?? null, jump);
        }
      } finally {
        this.goBusy = false;
        cx.notify();
      }
    });
  }

  goBackInHistory(cx) {
    const prev = this.goNavHistory.pop();
    if (!prev) return;
    this.goNavHistory = [...this.goNavHistory];
    const key = `file:${prev.on ?? ""}:${prev.path}`;
    const existing = this.tabs.find((t) => t.key === key);
    if (existing && existing.state) {
      this.pickTab(key, cx);
      this.jumpToOffset(existing, prev.offset, prev.offset, cx, { center: true });
      return;
    }
    this.openFile(prev.path, cx, prev.on ?? null, { offset: prev.offset });
    cx.notify();
  }

  dismissGoHover(cx) {
    if (!this.goHoverCard) return;
    this.goHoverCard = null;
    this.goHoverHovered = false;
    this.goHoverLeaveAt = 0;
    cx?.notify();
  }

  pollGoHover(cx) {
    const tab = this.tab();
    if (!tab || tab.kind !== "file" || tab.on || !tab.state || !isGoPath(tab.path) || this.findOpen) {
      if (this.goHoverCard) this.dismissGoHover(cx);
      this.goCursorTrack = null;
      return;
    }
    if (this.goHoverCard && !this.goHoverHovered) {
      const now = Date.now();
      if ((this.goHoverLeaveAt && now - this.goHoverLeaveAt >= 280)
        || (this.goHoverCard.shownAt && now - this.goHoverCard.shownAt >= 5000)) {
        this.dismissGoHover(cx);
        return;
      }
    }
    const sel = tab.state.selected_range();
    if (!sel || sel.start !== sel.end) {
      this.goCursorTrack = null;
      if (this.goHoverCard) this.dismissGoHover(cx);
      return;
    }
    const key = `${tab.path}:${sel.start}`;
    if (!this.goCursorTrack || this.goCursorTrack.key !== key) {
      this.goCursorTrack = { key, offset: sel.start, at: Date.now(), triggered: false };
      if (this.goHoverCard) this.dismissGoHover(cx);
      return;
    }
    if (this.goCursorTrack.triggered || this.goHoverBusy) return;
    if (Date.now() - this.goCursorTrack.at >= 400) {
      this.goCursorTrack.triggered = true;
      if (sel.start > 0) this.goHoverAtCursor(cx, { silent: true });
    }
  }

  goHoverAtCursor(cx, { silent = true } = {}) {
    const tab = this.tab();
    if (!tab || tab.kind !== "file" || !tab.state || tab.on || !isGoPath(tab.path)) return;
    const text = tab.state.value() ?? "";
    const sel = tab.state.selected_range();
    if (!sel) return;
    const { line, character } = offsetToLineCol(text, sel.start);
    const root = this.filesRoot || this.root || dirOf(tab.path);
    const anchorPos = this.goClickPos ? { ...this.goClickPos } : null;
    this.goHoverBusy = true;
    cx.spawn(async (cx) => {
      try {
        const res = await goHover(tab.path, root, line, character, tab.dirty ? text : null, cx);
        if (res?.toolchain) this.goToolchains.set(tab.path, { status: "ready", ...res.toolchain });
        const curTab = this.tab();
        const curSel = curTab?.state?.selected_range();
        if (!curTab || curTab.path !== tab.path || !curSel || curSel.start !== sel.start) return;
        if (!res?.ok) {
          this.goHoverCard = null;
          if (!silent) notify({ title: "Hover failed", body: res?.error || "gopls error", level: "warn" });
          return;
        }
        if (!res.markdown) {
          this.goHoverCard = null;
          if (!silent) notify({ title: "No hover info", body: `${nameOf(tab.path)}:${line + 1}:${character + 1}`, level: "info" });
          return;
        }
        this.goHoverHovered = false;
        this.goHoverLeaveAt = 0;
        this.goHoverCard = { path: tab.path, line: line + 1, col: character + 1, markdown: res.markdown, anchorPos, shownAt: Date.now() };
      } finally {
        this.goHoverBusy = false;
        cx.notify();
      }
    });
  }

  // Another writer changed files on disk — a Git discard or checkout, a pull, another editor —
  // so the open tabs it touched read the disk again. Unsaved text is never thrown away: such a
  // tab is marked `stale` and says so (with its own Reload) until the person reloads it or
  // saves over the disk. `paths` (the changed files watchFolder reported) narrows it down;
  // null means every tab. Read-only tabs on another machine are checked there, not here.
  reloadChangedTabs(cx, paths = null, on = undefined) {
    // A tab still reading its first text has no cached text to compare against; skip it. A
    // tab already reading a reload skips too, or two events would race for the same editor.
    const hits = this.tabs.filter((t) => shouldReloadTab(t, paths, on) && t.text !== null && !t.reading);
    for (const tab of hits) {
      tab.reading = true;
      cx.spawn(async (cx) => {
        let touched = false;
        try {
          const text = await readTextFile(tab.path, { on: tab.on ?? null });
          if (text === null) { if (tab.stale !== "gone") touched = true; tab.stale = "gone"; }
          // Unsaved edits stay. If the disk moved away from what the tab was opened with, the
          // tab says so; a save will then be refused rather than overwrite the other writer.
          else if (tab.dirty) { if (text !== tab.saved && tab.stale !== "disk") { tab.stale = "disk"; touched = true; } }
          else if (text !== tab.saved) {
            if (text.includes("\0") || IMAGES.has(extOf(tab.path))) {
              // It turned into something the editor cannot show: say that instead of drawing junk.
              if (tab.state) { tab.state.release(); tab.state = null; }
              tab.preview = text.includes("\0") ? "binary" : "image";
              tab.text = ""; tab.saved = ""; tab.dirty = false; tab.stale = null;
            } else this.applyText(tab, text);
            touched = true;
            if (this.active === tab.key && this.findOpen) this.runFind(cx);
          }
          // The disk came back to the text the tab already holds: nothing is left to reload.
          else if (tab.stale && !tab.dirty) { tab.stale = null; touched = true; }
        } catch { if (tab.stale !== "gone") touched = true; tab.stale = "gone"; }
        tab.reading = false;
        if (touched) cx.notify();
      });
    }
    const diffHits = this.tabs.filter((t) => shouldReloadDiffTab(t, paths, on) && t.rows !== null);
    for (const tab of diffHits) this.refreshDiffTab(tab, cx, { preserveScroll: true });
    return hits.length > 0 || diffHits.length > 0;
  }

  // Discard and the other Git actions name repository-relative paths; reloading works on
  // absolute ones, so the repository root is put back in front of each half of a rename too.
  reloadEntries(root, on, entries, cx) {
    const paths = [];
    for (const e of entries ?? []) for (const p of [e.path, e.from]) if (p) paths.push(joinPath(root, p));
    if (paths.length) this.reloadChangedTabs(cx, paths, on ?? null);
  }

  // Every open file tab keeps its own folder watched, so a change to it shows as soon as it
  // lands — whether or not that file is inside the folder the panel is pointed at, and whether
  // the change came from Git, another editor or an agent. One watch per folder, not per tab:
  // a repository's dozens of open files share one. `this.fileWatches` holds them by folder so
  // one can be dropped when its last tab goes, and so a stale loop stops itself.
  // watchFolder resolves once per change, so each round takes a new one: awaiting the settled
  // handle again would spin without ever seeing the next change.
  watchOpenFiles(cx) {
    if (!this.fileWatches) this.fileWatches = new Map();
    const wanted = new Set();
    for (const tab of this.tabs) {
      if (tab.kind !== "file" || !tab.path || tab.on) continue; // another machine's files: no watch here
      const dir = dirOf(tab.path);
      if (dir) wanted.add(dir);
    }
    // A folder whose last open file tab closed stops being watched: the loop reads the absence
    // and drops out on its next round.
    for (const dir of [...this.fileWatches.keys()]) if (!wanted.has(dir)) this.fileWatches.delete(dir);
    for (const dir of wanted) {
      if (this.fileWatches.has(dir)) continue;
      const token = { dir };
      this.fileWatches.set(dir, token);
      cx.spawn(async (cx) => {
        try {
          while (this.fileWatches.get(dir) === token) {
            const paths = await watchFolder(dir);
            if (this.fileWatches.get(dir) !== token) return;
            if (paths.length) this.reloadChangedTabs(cx, paths, null);
          }
        } catch {
          // A folder that cannot be watched (gone, or over the 64-watch limit) simply stops:
          // the Git poll and the tab's own Reload still cover it.
          if (this.fileWatches.get(dir) === token) this.fileWatches.delete(dir);
        }
      });
    }
  }

  // The tab's Reload (the chip by Save, ⌘⇧R, or the palette): take the disk's text even over
  // unsaved edits, so a dirty tab asks first.
  reloadTab(tab, cx) {
    if (!tab || !tab.path) return;
    if (tab.kind === "diff") {
      if (!tab.commit) this.refreshDiffTab(tab, cx, { preserveScroll: true });
      return;
    }
    if (tab.kind !== "file") return;
    if (tab.dirty) {
      openOverlay({ mod: "confirm", kind: "dialog", width: 430, height: 200, props: {
        title: `Reload ${nameOf(tab.path)}?`,
        detail: "Reloading reads the file from disk again and throws away the unsaved edits in this tab.",
        command: { name: `ac-workspace.reload-confirmed:${tab.key}` } } });
      return;
    }
    this.forceReload(tab, cx);
  }

  forceReload(tab, cx) {
    if (!tab || tab.kind !== "file" || tab.reading) return;
    tab.reading = true;
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(tab.path, { on: tab.on ?? null });
        if (text === null) throw new Error("This file is gone. It was deleted, or moved away from this path.");
        if (text.includes("\0") || IMAGES.has(extOf(tab.path))) {
          if (tab.state) { tab.state.release(); tab.state = null; }
          tab.preview = text.includes("\0") ? "binary" : "image";
          tab.text = ""; tab.saved = ""; tab.dirty = false; tab.stale = null; tab.error = null;
        } else this.applyText(tab, text);
        if (this.active === tab.key && this.findOpen) this.runFind(cx);
      } catch (e) {
        tab.stale = "gone";
        tab.error = String(e?.message ?? e);
      } finally {
        tab.reading = false;
        cx.notify();
      }
    });
    cx.notify();
  }

  refreshDiffTab(tab, cx, { preserveScroll = true, file = null } = {}) {
    if (!tab || tab.kind !== "diff" || tab.commit) return;
    const sameRepo = this.root === tab.root && (this.repoPlace().on ?? null) === (tab.on ?? null);
    if (file) {
      tab.file = file;
      tab.status = file.status ?? tab.status;
    } else if (sameRepo) {
      const current = (this.changes ?? []).find((f) => f.path === tab.path);
      if (current) {
        tab.file = current;
        tab.status = current.status;
      } else if (this.ready) {
        tab.file = { path: tab.path, status: tab.status, fresh: false, indexStatus: null, worktreeStatus: null, binary: tab.file?.binary };
      }
    }
    if (sameRepo) tab.hasHead = this.hasHead;
    this.loadDiff(tab, cx, { preserveScroll });
  }

  loadDiff(tab, cx, { preserveScroll = false } = {}) {
    const key = tab.key;
    const gen = (tab.diffGen = (tab.diffGen ?? 0) + 1);
    // A freshly opened diff starts at the left edge, including when a saved tab is reopened
    // after launch: a persisted sideways offset would show empty gutter space on short lines.
    if (!preserveScroll) tab.hx = { progress: 0, left: 0, right: 0 };
    cx.spawn(async (cx) => {
      try {
        let read;
        if (tab.kind !== "diff") return;
        if (tab.commit) read = await git.commitDiff(tab.root, tab.on, tab.commit, tab.path);
        else read = await git.worktreeDiff(tab.root, tab.on, tab.file, tab.hasHead, tab.side ?? null);
        if (!this.tabs.includes(tab) || tab.diffGen !== gen) return;
        const shape = git.shapeDiff(read.lines);
        tab.rows = shape.rows; tab.pairs = shape.pairs; tab.width = shape.widest; tab.longest = shape.longest;
        tab.leftWidest = shape.leftWidest; tab.rightWidest = shape.rightWidest;
        tab.gutter = Math.max(4, shape.gutter);
        // A capped diff says so in the list, in both views, instead of ending mid-file as if
        // that were the whole story. The tail is a plain row, so it colours with the code.
        if (read.truncated) {
          const note = { kind: "@", text: `… diff truncated at ${shape.rows.length} rows` };
          tab.rows = [...tab.rows, note];
          tab.pairs = [...tab.pairs, note];
        }
        if (!tab.rows.length) { tab.rows = [{ kind: "", text: "No text changes in this file." }]; tab.pairs = tab.rows.map((r) => ({ kind: "pair", left: r, right: r })); }
        if (this.error) this.error = null;
      } catch (e) {
        if (this.tabs.includes(tab) && tab.diffGen === gen) {
          tab.rows = [{ kind: "", text: `Can't show this diff: ${e?.message ?? e}` }];
          tab.pairs = tab.rows.map((r) => ({ kind: "pair", left: r, right: r }));
        }
      }
      if (tab.diffGen === gen) cx.notify();
    });
  }

  openDiff(spec, cx) {
    if (!spec.root) { this.note = "Not a Git repository yet: no diff to show."; return; }
    // The staged and the unstaged view of one file are different diffs: the tab key carries the
    // side so pressing the row under either group opens (or reuses) that group's own tab.
    const side = spec.side ?? null;
    const key = `diff:${spec.on ?? ""}:${spec.path}:${spec.commit?.hash ?? "work"}:${side ?? "head"}`;
    const had = this.tabs.find((t) => t.key === key);
    if (had) {
      if (!had.commit) {
        if (had.rows !== null) this.refreshDiffTab(had, cx, { preserveScroll: true, file: spec.file ?? null });
        else {
          if (spec.file) { had.file = spec.file; had.status = spec.status ?? had.status; }
          had.hasHead = this.hasHead;
        }
      }
      this.pickTab(key, cx);
      return;
    }
    const tab = { kind: "diff", key, path: spec.path, root: spec.root, on: spec.on, commit: spec.commit, side,
      uncommitted: spec.uncommitted, hasHead: this.hasHead, status: spec.status, subject: spec.subject, short: spec.short,
      source: spec.commit ? `commit ${spec.short}` : side === "index" ? "staged" : "uncommitted", file: spec.file ?? { path: spec.path, status: spec.status, untracked: spec.untracked, binary: spec.binary },
      rows: null, pairs: null };
    this.tabs = [...this.tabs, tab];
    this.active = key;
    this.keep();
    cx.spawn(async (cx) => this.openActive(cx));
    cx.notify();
  }

  openFile(path, cx, on = this.place().on, pendingJump = null, { conflict = false } = {}) {
    const key = `file:${on ?? ""}:${path}`;
    const had = this.tabs.find((t) => t.key === key);
    // This file's own folder, so a change to it shows even when it is outside the folder the
    // panel is pointed at (opening a file does not move that folder). Before the early return
    // too: a restored tab is picked without passing through the branch below.
    if (had) {
      if (pendingJump) had.pendingJump = pendingJump;
      if (conflict) { had.rendered = false; had.isConflict = true; }
      this.watchOpenFiles(cx);
      this.pickTab(key, cx);
      return;
    }
    const tab = { kind: "file", key, path, on, text: null, saved: null, state: null, error: null, preview: null, rendered: conflict ? false : isMarkdown(path), isConflict: conflict, pendingJump };
    this.tabs = [...this.tabs, tab];
    this.active = key;
    this.keep();
    this.watchOpenFiles(cx);
    cx.spawn(async (cx) => this.openActive(cx));
    cx.notify();
  }

  openRepoFile(root, relPath, cx, on = this.place().on, opts = {}) {
    if (!relPath) return;
    const isAbs = relPath.startsWith("/") || /^[A-Za-z]:[/\\]/.test(relPath);
    const full = isAbs || !root ? relPath : `${root.replace(/[/\\]+$/, "")}/${relPath.replace(/^[/\\]+/, "")}`;
    this.openFile(full, cx, on, null, opts);
  }

  // Everything saved: each changed file tab, or nothing.
  saveActive(cx) {
    const tab = this.tab();
    if (!tab || tab.kind !== "file" || !tab.state || tab.readonly) return;
    this.write(tab, cx);
  }

  write(tab, cx) {
    if (!tab.state || tab.readonly) return;
    const text = tab.state.value();
    if (text === tab.saved) return;
    this.busy = `Saving ${nameOf(tab.path)}…`;
    cx.spawn(async (cx) => {
      try {
        await writeTextFile(tab.path, text, tab.saved);
        tab.saved = text; tab.dirty = false;
        tab.error = null;
        // Saved over whatever the disk held, so the tab is no longer behind it.
        if (tab.stale === "disk") tab.stale = null;
        // The next save asks for this text: another writer's change is caught, not overwritten.
        this.note = null;
        this.reloadChangedTabs(cx, [tab.path], tab.on ?? null);
      } catch (e) {
        tab.stale = "disk";
        tab.error = `Not saved: ${String(e?.message ?? e)}`;
        this.note = `${nameOf(tab.path)} changed on disk since it was opened. Reload (⌘⇧R) to take the disk's text, or Overwrite to keep yours.`;
      } finally {
        this.busy = "";
        cx.notify();
      }
    });
    cx.notify();
  }

  // Saving over the disk that moved: the tab's own text wins. writeTextFile only writes when
  // its `expected` still matches, so the disk is read first and taken as that expectation.
  overwrite(tab, cx) {
    if (!tab || tab.kind !== "file" || !tab.state || tab.readonly || tab.overwriting) return;
    const text = tab.state.value();
    tab.overwriting = true;
    this.busy = `Overwriting ${nameOf(tab.path)}…`;
    cx.spawn(async (cx) => {
      try {
        const disk = await readTextFile(tab.path, { on: tab.on ?? null });
        tab.saved = disk;
        await writeTextFile(tab.path, text, disk);
        tab.saved = text; tab.dirty = false; tab.error = null; tab.stale = null;
        this.note = null;
        this.reloadChangedTabs(cx, [tab.path], tab.on ?? null);
      } catch (e) {
        tab.error = `Not saved: ${String(e?.message ?? e)}`;
      } finally {
        tab.overwriting = false;
        this.busy = "";
        cx.notify();
      }
    });
    cx.notify();
  }

  commitHistoryMessages() {
    if (this.graph?.root && this.root && this.graph.root !== this.root) return [];
    return (this.graph?.base ?? []).map((c) => c.subject).filter(Boolean);
  }

  stepCommitHistory(direction, cx) {
    if (this.commitHistory.root !== this.root) {
      this.commitHistory = { index: -1, draft: "", root: this.root, applied: null };
    }
    const next = stepCommitHistory(this.commitHistory, direction, this.commitHistoryMessages(), this.commitInput.value());
    if (!next) return false;
    this.commitHistory = { index: next.index, draft: next.draft, root: this.root, applied: next.text };
    this.commitInputProgrammatic = true;
    try {
      this.commitInput.set_value(next.text);
      this.commitInput.set_selected_range({ start: next.text.length, end: next.text.length });
    } finally {
      this.commitInputProgrammatic = false;
    }
    cx.notify();
    return true;
  }

  async commit(cx) {
    const message = this.commitInput.value().trim(), root = this.root, on = this.repoPlace().on;
    if (!message || !root || this.busy) return;
    // With something staged, the commit takes exactly the index — the Staged Changes group —
    // as VS Code does. With nothing staged there is no index to honour, so every change goes
    // in (the box's own promise: it commits every change).
    const staged = (this.changes ?? []).some((f) => f.indexStatus !== null);
    this.busy = "Committing…";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (!staged) {
          const added = await exec("git", ["add", "-A"], { cwd: root, on });
          if (added.code !== 0) throw new Error(gitError(added));
        }
        const r = await exec("git", ["commit", "-m", message], { cwd: root, on });
        if (r.code !== 0) throw new Error(gitError(r));
        this.commitInputProgrammatic = true;
        try { this.commitInput.set_value(""); } finally { this.commitInputProgrammatic = false; }
        this.commitHistory = { index: -1, draft: "", root: this.root, applied: null };
        notify({ title: "Committed", body: message, level: "success", timeout: 2500 });
        // A commit leaves the folder as it was; the tabs have nothing to re-read.
        // The history column reads again (its change stamp), and this view's own files after it.
        setShared(KEYS.changed, Date.now());
        this.nextAt = 0;
        this.refresh(cx, true);
      } catch (e) {
        this.note = `Commit failed: ${String(e?.message ?? e)}`;
      } finally {
        this.busy = "";
        cx.notify();
      }
    });
  }

  // A repository row's Pull / Push, for that row's repository (`path`), which may not be the
  // one the panel has pinned. Both go through the graph's own action chain: Pull runs at once,
  // Push asks the first time (picking a remote) and then remembers per repository. Either way
  // there are stale-repo checks, a toast, and a refresh of the history and this view. Pull
  // stays fast-forward-only, as the graph's menu does.
  syncRepository(path, kind, st, cx) {
    if (!path || this.busy) return;
    const remotes = st?.remotes ?? [];
    if (!st || !st.branch || st.error || st.detached) return;
    if (kind === "pull" ? (!st.upstream || st.gone) : !remotes.length) return;
    const repoOn = (this.repos ?? []).find((r) => r.path === path)?.on;
    const on = repoOn !== undefined ? repoOn : this.repoPlace().on;
    const ctx = { root: path, on, current: st.branch, head: st.head, upstream: st.upstream ?? null, branches: [st.branch], remotes };
    if (kind === "pull" && (st.ahead ?? 0) > 0 && (st.behind ?? 0) > 0) {
      openDialog({ type: "pullDiverged", upstream: st.upstream, ahead: st.ahead, behind: st.behind }, ctx, { forceOpen: true });
      return;
    }
    const action = kind === "pull" ? { type: "pull", upstream: st.upstream } : { type: "push", name: st.branch };
    // The dialog calls perform on confirm; perform stamps KEYS.changed, which our poll
    // watches, so both the history and this Source control list refresh themselves.
    if (openDialog(action, ctx)) return;
    const values = silentValues(action, ctx);
    cx.spawn(async (cx) => { await performInteractive(action, values, ctx); });
  }

  openRepoMenu(r, st, cx) {
    const on = (r.on !== undefined ? r.on : this.repoPlace().on) ?? null, where = on ?? "";
    cx.spawn(async () => {
      const [remotes, agents, hasStash] = await Promise.all([
        exec("git", REMOTES, { cwd: r.path, on }).then((o) => parseRemotes(o.stdout)).catch(() => []),
        shared("new-menu.agents")?.[where] ?? knownAgents({ on }).catch(() => []),
        exec("git", [...READ, "rev-parse", "--verify", "-q", "refs/stash"], { cwd: r.path, on }).then((o) => o.code === 0).catch(() => false),
      ]);
      const installed = agents.filter((a) => a.installed);
      const web = webUrl((remotes.find((x) => x.name === "origin") ?? remotes[0])?.url ?? "");
      const ctx = {
        root: r.path,
        on,
        current: st?.detached ? null : st?.branch ?? null,
        head: st?.head ?? null,
        upstream: st?.upstream ?? null,
        branches: st?.branch ? [st.branch] : [],
        remotes: remotes.map((x) => x.name),
        hasStash,
      };
      const target = { kind: "repo", path: r.path, status: st, agents: installed, web };
      openOverlay({ mod: "ac-workspace", kind: "popup", at: "pointer", width: 268, height: menuHeight(menuFor(target, ctx)), props: { role: "menu", target, ctx } });
    });
  }

  runInProgressOp(kind, cx) {
    if (!this.root || !this.inProgressOp || this.busy) return;
    const root = this.root, on = this.repoPlace().on ?? null;
    const op = this.inProgressOp;
    const type = op === "rebase"
      ? (kind === "continue" ? "rebaseContinue" : "rebaseAbort")
      : (kind === "continue" ? "mergeContinue" : "mergeAbort");
    const st = this.repoStatus?.[root] ?? {};
    this.busy = kind === "continue" ? "Continuing…" : "Aborting…";
    cx.notify();
    cx.spawn(async (cx) => {
      const [headRes, branchRes] = await Promise.all([
        exec("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd: root, on }).catch(() => ({ code: 1, stdout: "" })),
        exec("git", ["symbolic-ref", "-q", "--short", "HEAD"], { cwd: root, on }).catch(() => ({ code: 1, stdout: "" })),
      ]);
      const head = headRes.code === 0 ? headRes.stdout.trim() : null;
      const current = branchRes.code === 0 ? branchRes.stdout.trim() : null;
      const ctx = { root, on, current, head, branches: st.branch ? [st.branch] : [], remotes: st.remotes ?? [] };
      await perform({ type }, {}, ctx);
      this.busy = null;
      this.refresh(cx, true);
      cx.notify();
    });
  }

  // Reveal the file currently open in the editor's active tab. The Files view can then
  // expand its parent folders and select the matching tree row.
  revealActive(cx) {
    this.show("files", cx);
    const tab = this.tab();
    if (tab?.kind === "file" && tab.path) this.reveal(tab.path, cx);
  }

  // ---- file changes (new / rename / delete), reported by the Files view's overlays

  // A change under root: drop the parent's cached listing and read it again. A
  // new file also gets a tab; a new folder is expanded so its child shows.
  fileEvent(ev, cx) {
    if (!ev || !this.map) return;
    const parent = ev.parent, key = this.map;
    this.folders.delete(parent);
    this.loadFolder(parent, key, cx);
    if (ev.op === "rename") {
      // An open file that was renamed keeps its tab, now pointing at the new path.
      const from = ev.from, to = ev.path;
      for (const tab of this.tabs) if (tab.kind === "file" && tab.path === from) {
        tab.path = to;
        const fresh = `file:${tab.on ?? ""}:${to}`;
        if (this.active === tab.key) this.active = fresh;
        tab.key = fresh;
      }
    }
    if (ev.op === "new") {
      if (ev.dir) { this.expanded.add(ev.path); this.loadFolder(ev.path, key, cx); }
      else this.openFile(ev.path, cx);
    }
    this.selected = this.filesRoot && ev.path.startsWith(this.filesRoot) ? ev.path.slice(this.filesRoot.length + 1) : null;
    this.keep();
    cx.notify();
  }

  deleteEntry(ev, cx) {
    if (!ev) return;
    cx.spawn(async (cx) => {
      try {
        await removeEntry(ev.path, ev.on ?? null);
        const parent = ev.parent;
        // Close any tabs that pointed at the deleted file or something inside it.
        const gone = this.tabs.filter((t) => t.kind === "file" && (t.path === ev.path || t.path.startsWith(ev.path + "/")));
        for (const t of gone) this.closeTab(t.key, cx);
        this.folders.delete(parent);
        this.loadFolder(parent, this.map, cx);
        if (this.selected && joinPath(this.filesRoot ?? "", this.selected).startsWith(ev.path)) this.selected = null;
        notify({ title: "Deleted", body: nameOf(ev.path), level: "success", timeout: 2500 });
        this.keep();
      } catch (e) {
        notify({ title: "Couldn't delete", body: String(e?.message ?? e), level: "error" });
      }
      cx.notify();
    });
  }

  // ---- the tree

  toggleFolder(path, key, cx) {
    if (this.expanded.has(path)) {
      for (const f of [...this.expanded]) if (f === path || f.startsWith(path + "/")) this.expanded.delete(f);
    } else {
      this.expanded.add(path);
      this.loadFolder(path, key, cx);
    }
    cx.notify();
  }

  // Clicking a file in Source control or History reveals it in the tree.
  reveal(path, cx) {
    const root = this.filesRoot;
    if (!root) {
      this.pendingReveal = path;
      this.view = "files";
      this.refresh(cx, true);
      return;
    }
    const base = root.replace(/[/\\]+$/, "");
    const rel = path.startsWith(base + "/") || path.startsWith(base + "\\") ? path.slice(base.length + 1) : path;
    const dirs = ancestorsOf(root, path);
    const unchanged = this.view === "files" && this.selected === rel && this.folders.has(root) && dirs.every((d) => this.expanded.has(d));
    this.pendingScroll = rel;
    if (unchanged) { cx.notify(); return; }
    this.loadFolder(root, this.map, cx);
    for (const dir of dirs) { this.expanded.add(dir); this.loadFolder(dir, this.map, cx); }
    this.selected = rel;
    this.view = "files";
    this.keep();
    cx.notify();
  }

  // ---- search (the Search view and the editor's find bar)

  // A folder change invalidates a running search and its results.
  cancelSearch() {
    search.cancel(this.searchToken);
    this.searchToken = null; this.searching = false;
    this.searchGroups = []; this.searchHits = 0; this.searchFiles = 0; this.searchError = null;
  }

  runSearch(cx, force = false) {
    const query = this.searchInput.value().trim();
    search.cancel(this.searchToken);
    this.searchToken = search.token();
    this.searchGroups = []; this.searchHits = 0; this.searchFiles = 0; this.searchError = null;
    if (!query) { this.searching = false; cx.notify(); return; }
    const place = this.place();
    let searchRoot = this.searchScope ?? this.filesRoot ?? this.root ?? place.cwd;
    if (!searchRoot) { this.searchError = "Focus a terminal in a repository first."; cx.notify(); return; }
    const scoped = Boolean(this.searchScope), opts = { ...this.searchOpts };
    // Home, / and /Users are too big to walk (and on macOS ask for Documents/Downloads):
    // refuse unless the person scoped the search to a folder from the tree.
    if (!scoped && !git.shouldScan(place.cwd, place.on ?? null)) {
      this.searchError = "Focus a terminal inside a repository, or right-click a folder → Find in Folder.";
      this.searching = false; cx.notify(); return;
    }
    this.searching = true;
    cx.notify();
    const token = this.searchToken;
    // A short debounce keeps a fast typist from launching one ripgrep per keystroke. Use
    // cx.timer (a host timer) — a plain setTimeout's callback never fires in this sandbox.
    const run = (cx) => {
      if (this.searchToken !== token || token.cancelled) return;
      cx.spawn(async (cx) => {
        // Without an explicit folder, widen to the repository root so a search
        // opened from a subfolder still covers the whole project.
        if (!scoped) {
          try {
            const resolved = await git.repository(place.cwd, place.on ?? null);
            if (resolved && !token.cancelled) searchRoot = resolved;
          } catch { /* the folder itself is still a fine search root */ }
        }
        if (this.searchToken !== token || token.cancelled) return;
        let found;
        try { found = await search.searchDirectory(searchRoot, place.on ?? null, query, opts, token); }
        catch (e) { this.searchError = String(e?.message ?? e); this.searching = false; cx.notify(); return; }
        if (!found || this.searchToken !== token) return;
        this.searchGroups = found.groups; this.searchHits = found.hits; this.searchFiles = found.files;
        this.searchError = found.error ?? (found.truncated ? "Showing the first " + String(found.hits) + " results" : null);
        this.searching = false;
        cx.notify();
      });
    };
    if (force) run(cx);
    else cx.timer.after(220, (cx) => run(cx));
  }

  openSearchResult(hit, cx) {
    this.openFile(hit.path, cx);
    // The editor's state is built after the file is read: poll with a host timer (40 ×
    // 60 ms, capped) until the tab's editor exists, then land the caret on the match.
    const tries = { n: 0 };
    const attempt = (cx) => {
      const tab = this.tabs.find((t) => t.path === hit.path && t.kind === "file");
      if (!tab?.state) {
        if (++tries.n < 40) cx.timer.after(60, (cx) => attempt(cx));
        return;
      }
      const text = tab.state.value(), lines = text.split("\n");
      // Line start offset, then the match's own column within that line: `ranges` are
      // relative to the line, so add them to the line start (not to col-1 as well).
      let lineStart = 0;
      for (let i = 1; i < hit.line && i <= lines.length; i++) lineStart += lines[i - 1].length + 1;
      const r = hit.ranges && hit.ranges[0];
      const start = lineStart + (r ? r.start : Math.max(0, hit.col - 1));
      const end = lineStart + (r ? r.end : Math.max(0, hit.col - 1));
      if (start <= text.length) {
        // Select the matched characters so they light up, and follow the caret.
        tab.state.set_selected_range({ start, end });
        tab.state.focus();
      }
      cx.notify();
    };
    cx.timer.after(30, (cx) => attempt(cx));
    cx.notify();
  }

  // The editor's find bar: a plain case-insensitive literal search over the active
  // tab's text (a file's EditorState, or a diff's cached rows), like VS Code's Ctrl+F.
  openFind(cx) {
    const tab = this.tab();
    if (!tab) return;
    this.findOpen = true;
    this.runFind(cx);
    // Give up the editor's keyboard so the box can take it (an open Editor holds focus).
    if (tab.state) tab.state.blur();
    cx.notify();
    this.grabText(this.findInput, cx, this.findHandle, [80, 220, 500, 800]);
  }

  closeFind(cx) {
    this.findOpen = false; this.findMatches = []; this.findAt = 0;
    bindEditorKeys(cx);
    this.focusTab(this.tab(), cx);
    cx.notify();
  }

  findText() {
    const tab = this.tab();
    if (!tab) return null;
    if (tab.kind === "file") return tab.state ? tab.state.value() : (tab.text ?? null);
    if (tab.kind === "diff" && tab.rows) return tab.rows.map((r) => r.text ?? "").join("\n");
    return null;
  }

  runFind(cx, focusEditor = false) {
    const query = this.findInput.value();
    const text = this.findText();
    this.findMatches = query && text ? search.findAll(text, query, { ...this.findOpts }) : [];
    // Keep the match nearest the caret when a toggle changes the set: start at the first.
    this.findAt = this.findMatches.length ? 0 : -1;
    // While typing, keep the keyboard in the find box: focusing the editor here
    // would swallow every character after the first.
    if (this.findAt >= 0) this.gotoFind(cx, focusEditor);
    cx.notify();
  }

  // Select the current match so the editor paints it (the kit's Editor highlights only the
  // selection), and follow it into view. For diffs, scroll the virtual list to its row.
  gotoFind(cx, focusEditor = false) {
    const tab = this.tab(), m = this.findMatches[this.findAt];
    if (!tab || !m) return;
    if (tab.kind === "file" && tab.state) {
      tab.state.set_selected_range({ start: m.start, end: m.end });
      if (focusEditor) tab.state.focus();
    } else if (tab.kind === "diff") {
      const where = search.offsetLine(this.findText() ?? "", m.start).line - 1;
      if (where >= 0) this.diffScroll.scroll_to_item(where, "center");
    }
    cx.notify();
  }

  findNext(cx, back = false) {
    if (!this.findMatches.length) return;
    this.findAt = (this.findAt + (back ? -1 : 1) + this.findMatches.length) % this.findMatches.length;
    this.gotoFind(cx);
  }

  // ---- drawing

  sidebarHead(t, title, trail) {
    return h_flex().h(34).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border)
      .child(div().flex_1().min_w(0).truncate().text_size(11).font_semibold().text_color(t.muted).child(title.toUpperCase()))
      .when(Boolean(trail), (e) => e.child(trail));
  }

  iconButton(id, icon, label, action) {
    return div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
      .text_color(theme().muted).hover((s) => s.bg(theme().hover).text_color(theme().foreground))
      .tooltip(label).accessibility_label(label).on_click(action).child(svg(ICON(icon)).size(13));
  }

  // The letter a status paints with: added green, deleted and conflicted red, renamed the
  // accent (it is neither a loss nor a gain), anything else the blocked colour, as before.
  statusColor(status, t) {
    return status === "A" ? t.ansi2 : status === "D" || status === "U" ? t.ansi1
      : status === "R" || status === "C" ? t.accent : t.blocked;
  }

  // Source control's repository list, above the commit box: the focused folder and every Git
  // repository up to three levels below it, each row its branch and what is uncommitted. A
  // press pins Changes and History to that repository; "Follow folder" lets go of it again.
  repositoryList(t, cx) {
    const open = this.folds?.repos !== false;
    const p = this.place(), picked = this.picked, repos = this.repos ?? [];
    const current = picked?.cwd ?? this.root;
    const trail = h_flex().flex_none().gap(1).items_center()
      .child(this.iconButton("ws-repo-add", "folder-plus", "Open folder…", (_e, cx) => this.pickRepositoryFolder(cx)))
      .child(this.iconButton("ws-repo-refresh", "refresh", "Refresh", (_e, cx) => this.refreshAll(cx)));
    const heading = h_flex().id("ws-sec-repos").h(24).flex_none().px(10).gap(5).items_center()
      .child(svg(ICON(`chevron-${open ? "down" : "right"}`)).size(10).flex_none().text_color(t.dim))
      .child(div().text_size(11).font_semibold().text_color(t.muted).child(`Repositories${repos.length ? `  ${repos.length}` : ""}`))
      .child(div().flex_1())
      .child(trail);
    const row = (r) => {
      const here = r.path === current, label = r.path === p.cwd ? "." : (r.group ? `${r.group}/${r.name}` : r.name);
      const st = this.repoStatus?.[r.path];
      // A repository whose status hasn't been read yet says so, rather than showing nothing.
      const detail = !st ? "…" : st.error ? "!" : st.detached ? "detached" : (st.branch ?? "no commits");
      return h_flex().id(`ws-repo-${r.path}`).h(23).flex_none().pl(14).pr(8).gap(6).items_center().cursor_pointer()
        .when(here, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
        .tooltip(r.path).on_click((_e, cx) => this.pickRepo({ cwd: r.path, on: (r.on !== undefined ? r.on : p.on) ?? null }, cx))
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); if (st && !st.error) this.openRepoMenu(r, st, cx); })
        .child(svg(ICON("folder")).size(12).flex_none().text_color(here ? t.accent : t.muted))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(here ? t.accent : t.foreground).child(label))
        .when(Boolean(st?.dirty), (e) => e.child(div().size(6).rounded(3).flex_none().bg(t.blocked)).child(div().text_size(10.5).text_color(t.blocked).child(String(st.dirty))))
        .child(div().flex_none().max_w(140).truncate().text_size(10.5).text_color(st?.error ? t.ansi1 : t.muted).child(detail))
        // A row whose status hasn't been read (or errored, or is detached) has no Pull/Push
        // to offer: rowSyncButton answers null there, and children() rejects a null child.
        .when(Boolean(open), (e) => e.children([
          this.rowSyncButton(r.path, "pull", st, t),
          this.rowSyncButton(r.path, "push", st, t),
          r.added ? this.rowRemoveButton(r.path, r.on ?? null, t) : null,
        ].filter(Boolean)));
    };
    const follow = h_flex().id("ws-repo-follow").h(23).flex_none().pl(14).pr(8).gap(6).items_center().cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.pickRepo(null, cx))
      .child(svg(ICON("refresh")).size(11).flex_none().text_color(t.muted))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child("Follow the focused folder"));
    const empty = !repos.length;
    return v_flex().flex_none().border_b(1).border_color(t.border)
      .child(heading)
      .when(open, (e) => e
        .child(v_flex().id("ws-repos").flex_none().h(Math.min(160, repos.length * 23 + 4)).overflow_y_scrollbar().pb(2)
          .children(repos.map(row))
          .when(empty, (el) => el.child(div().px(14).py(6).text_size(11).text_color(t.dim).child(this.scanning
            ? "Searching for repositories…"
            : this.repoSkipped ? "This folder is too big to search. Open a repository below."
            : "No Git repository here, up to three folders down.")))))
      .when(open && Boolean(picked), (e) => e.child(follow));
  }

  // A folder picked from the system's picker joins the list (and is remembered per space),
  // pinned as the repository in use.
  pickRepositoryFolder(cx) {
    cx.spawn(async (cx) => {
      const folder = await pickFolder({ prompt: "Open a Git repository" }).catch(() => null);
      if (!folder) return;
      const on = this.place().on ?? null;
      const root = await git.repository(folder, on);
      if (!root) { this.note = `${nameOf(folder) ?? folder} isn't a Git repository.`; cx.notify(); return; }
      if (!this.addedRepos.some((r) => r.cwd === root && (r.on ?? null) === on)) {
        this.addedRepos = [...this.addedRepos, { cwd: root, on }];
      }
      if (!this.repos.some((r) => r.path === root)) this.repos = [...this.repos, { path: root, name: nameOf(root) ?? root, group: "", added: true, on }];
      const statuses = await git.readRepositoryRows([root], on);
      this.repoStatus = { ...this.repoStatus, ...statuses };
      this.pickRepo({ cwd: root, on }, cx);
    });
  }

  removeAddedRepo(path, on, cx) {
    this.addedRepos = (this.addedRepos ?? []).filter((r) => !(r.cwd === path && (r.on ?? null) === (on ?? null)));
    if (this.picked?.cwd === path && (this.picked?.on ?? null) === (on ?? null)) {
      this.pickRepo(null, cx);
      return;
    }
    this.keep();
    this.scannedKey = null;
    this.scanRepos(cx, true);
    cx.notify();
  }

  rowRemoveButton(path, on, t) {
    return div().id(`ws-repo-remove-${path}`).h(20).flex_none().flex().items_center().justify_center().px(3).rounded(5)
      .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
      .tooltip("Remove from list").accessibility_label("Remove from list")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.removeAddedRepo(path, on, cx))
      .child(svg(ICON("minus")).size(12));
  }

  // A repository row's own Pull / Push. `path` names the repository, so a press never depends
  // on which one the panel happens to have pinned: the row's repository is what moves.
  rowSyncButton(path, kind, st, t) {
    if (!st || st.error || st.detached) return null;
    const ahead = st.ahead ?? 0, behind = st.behind ?? 0;
    const label = !st.upstream
      ? (st.hasRemote ? `Push ${st.branch}` : "No remote to push to")
      : kind === "pull" ? (behind ? `Pull ${behind} behind` : `Pull ${st.branch}`) : (ahead ? `Push ${ahead} ahead` : `Push ${st.branch}`);
    const count = kind === "pull" ? behind : ahead;
    // Pull needs an upstream that still exists; Push needs a branch and somewhere to send it.
    const on = Boolean(st.branch) && (kind === "pull" ? Boolean(st.upstream) && !st.gone : st.hasRemote);
    const countColor = kind === "pull" ? t.ansi1 : t.ansi2;
    return div().id(`ws-repo-${kind}-${path}`).h(20).flex_none().flex().items_center().justify_center().px(3).gap(2).rounded(5)
      .text_color(on ? (count > 0 ? countColor : t.muted) : t.dim)
      .when(on, (e) => e.hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer())
      .tooltip(label).accessibility_label(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { if (on) this.syncRepository(path, kind, st, cx); })
      .child(svg(ICON(kind === "pull" ? "fetch" : "push")).size(12))
      .when(count > 0, (e) => e.child(div().text_size(10).text_color(countColor).child(count > 99 ? "99+" : String(count))));
  }

  // The folder a new item goes in: the selected row if it's a folder, else the
  // selected file's parent, else the repository root.
  newItemParent() {
    const root = this.filesRoot;
    if (!root) return null;
    if (this.selected) {
      const full = joinPath(root, this.selected);
      const selectedRow = (this.folders.get(dirOf(full))?.entries ?? []).find((e) => joinPath(dirOf(full), e.name) === full);
      if (selectedRow?.dir) return full;
      return dirOf(full) || root;
    }
    return root;
  }

  openNewItem(action, cx) {
    const parent = this.newItemParent();
    if (!parent) return;
    openOverlay({ mod: "ac-workspace", kind: "dialog", width: 400, height: 230,
      props: { role: "file-name", action, parent, on: this.place().on ?? null, root: this.filesRoot, parentLabel: nameOf(parent) ?? parent } });
  }

  collapseAll(cx) {
    this.expanded = new Set();
    for (const key of this.folders.keys()) if (key !== this.filesRoot) this.folders.delete(key);
    cx.notify();
  }

  fileTree(t, cx) {
    const root = this.filesRoot, key = this.map;
    const trail = h_flex().flex_none().gap(1).items_center()
      .child(this.iconButton("ws-new-file", "file-plus", "New File", (_e, cx) => this.openNewItem("new-file", cx)))
      .child(this.iconButton("ws-new-folder", "folder-plus", "New Folder", (_e, cx) => this.openNewItem("new-folder", cx)))
      .child(this.iconButton("ws-tree-refresh", "refresh", "Refresh", (_e, cx) => { this.folders = new Map(); this.nextAt = 0; this.refresh(cx, true); cx.notify(); }))
      .child(this.iconButton("ws-collapse", "collapse-all", "Collapse Folders", (_e, cx) => this.collapseAll(cx)));
    const head = this.sidebarHead(t, root ? nameOf(root) : "No folder", root ? trail : null);
    if (!root) {
      return v_flex().flex_1().min_h(0).child(head)
        .child(v_flex().flex_1().min_h(0).items_center().justify_center().p(16).gap(6)
          .child(div().text_size(12).text_color(t.muted).child(this.error ?? "Loading…")));
    }
    // The changed files, so a modified one reads as changed in the tree too.
    const changed = new Map(this.changes.map((f) => [f.path, f]));
    const rows = [];
    const walk = (dir, depth) => {
      for (const entry of this.folders.get(dir)?.entries ?? []) {
        const path = joinPath(dir, entry.name), open = entry.dir && this.expanded.has(path);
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
        .when(this.selected === r.rel, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (r.dir) this.toggleFolder(r.path, key, cx);
          else { this.selected = r.rel; this.openFile(r.path, cx); }
        })
        .on_mouse_down("right", (e, cx) => {
          cx.stop_propagation();
          this.selected = r.rel;
          const parent = r.dir ? r.path : dirOf(r.path) || root;
          const target = { path: r.path, rel: r.rel, name: r.name, dir: r.dir, parent, parentLabel: nameOf(parent) ?? parent };
          this.openRowMenu(target, root, cx);
        })
        .child(r.dir ? svg(ICON(`chevron-${r.open ? "down" : "right"}`)).size(10).flex_none().text_color(t.dim) : div().w(10).flex_none())
        .child(svg(ICON(r.dir ? "folder" : "file")).size(12).flex_none().text_color(r.dir ? t.muted : color ?? t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(r.dir ? t.foreground : color ?? t.muted).child(r.name))
        .when(Boolean(r.change), (e) => e.child(div().text_size(10).text_color(color).child(r.change.status)));
    };
    const empty = !rows.length;
    if (this.pendingScroll) {
      const idx = rows.findIndex((r) => r.rel === this.pendingScroll);
      if (idx >= 0) {
        this.treeScroll.scroll_to_item(idx);
        this.pendingScroll = null;
      }
    }
    const tab = this.tab();
    const mdText = tab && tab.kind === "file" && isMarkdown(tab.path) && !tab.preview && !tab.error
      ? (tab.state ? (tab.state.value() ?? "") : (tab.text ?? ""))
      : null;
    const outlineHeadings = mdText !== null ? parseMarkdownOutline(mdText) : [];
    const showOutline = mdText !== null;
    const outlineOpen = showOutline && this.folds?.outline !== false;

    const treePane = div().flex_1().min_h(0).relative()
      .child(v_flex().id("ws-tree").absolute().inset_0().overflow_y_scroll().track_scroll(this.treeScroll).py(4).p(4).children(rows.map(row))
        // A right-click on the empty part of the tree aims at the root, so New File and
        // New Folder are reachable without first finding a row to press.
        .on_mouse_down("right", (e, cx) => {
          const fill = 8 + rows.length * TREE_ROW;
          if ((e.local_position?.y ?? 0) <= fill) return;
          cx.stop_propagation();
          this.selected = null;
          this.openRowMenu({ path: root, rel: "", name: nameOf(root) ?? root, dir: true, parent: root, parentLabel: "" }, root, cx);
        })
        .when(empty, (e) => e.child(div().p(8).text_size(11).text_color(t.dim)
          .child(this.folders.get(root)?.loading ? "Loading…" : this.folders.get(root)?.error ?? "This folder is empty."))))
      .child(Scrollbar.vertical("ws-tree").absolute().inset_0());

    if (!showOutline) return v_flex().flex_1().min_h(0).child(head).child(treePane);

    const outlineTree = buildOutlineTree(outlineHeadings);
    const outlineRows = flattenOutlineTree(outlineTree, this.outlineCollapsed);
    const cursorPos = tab?.state ? (tab.state.selected_range()?.start ?? 0) : 0;
    const activeIdx = activeOutlineIndex(outlineHeadings, cursorPos);
    const activeHeading = activeIdx >= 0 ? outlineHeadings[activeIdx] : null;

    const room = Math.max(90, (this.columnHeight ?? 600) - 34 - 24 - (SPLIT + 1));
    const clampOutline = (h) => Math.round(Math.max(80, Math.min(Math.max(80, room - 80), h)));
    const outlineH = clampOutline(this.outlineHeight || room * 0.36);

    const levelColor = (lvl) => lvl === 1 ? t.accent : lvl === 2 ? t.ansi4 : lvl === 3 ? t.ansi6 : t.dim;
    const outlineBar = h_flex().id("ws-sec-outline").h(24).flex_none().px(10).gap(5).items_center().cursor_pointer()
      .border_t(1).border_color(t.border)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.folds = { ...(this.folds ?? {}), outline: !outlineOpen }; this.keep(); cx.notify(); })
      .child(svg(ICON(`chevron-${outlineOpen ? "down" : "right"}`)).size(10).flex_none().text_color(t.dim))
      .child(div().text_size(11).font_semibold().text_color(t.muted).child(`Outline${outlineHeadings.length ? `  ${outlineHeadings.length}` : ""}`))
      .child(div().flex_1())
      .when(outlineOpen && outlineTree.some((n) => n.children.length > 0), (e) => e
        .child(div().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(this.iconButton("ws-outline-collapse", "collapse-all",
            this.outlineCollapsed.size ? "Expand All Headings" : "Collapse All Headings",
            (_e, cx) => {
              cx.stop_propagation();
              if (this.outlineCollapsed.size) this.outlineCollapsed.clear();
              else for (const h of outlineHeadings) this.outlineCollapsed.add(`${h.line}:${h.offset}`);
              cx.notify();
            }))));

    const outlineRow = (r) => {
      const active = activeHeading && activeHeading.offset === r.offset && activeHeading.line === r.line;
      return h_flex().id(`ws-ol-${r.id}`).h(22).flex_none().pl(8 + r.depth * 12).pr(8).gap(4).items_center().cursor_pointer()
        .when(active, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.jumpToOffset(tab, r.offset, r.endOffset, cx))
        .child(r.hasChildren
          ? div().w(12).h(16).flex_none().flex().items_center().justify_center()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              if (this.outlineCollapsed.has(r.id)) this.outlineCollapsed.delete(r.id);
              else this.outlineCollapsed.add(r.id);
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
      .when(outlineOpen, (e) => e.child(this.divider("ws-split-outline", "y", (dy, cx) => {
        const h = clampOutline((this.drag?.base ?? outlineH) - dy / zoomOf());
        if (h !== this.outlineHeight) { this.outlineHeight = h; cx.notify(); }
      }, t, { base: outlineH })))
      .child(outlineBar)
      .when(outlineOpen, (e) => e.child(outlineBody));
  }

  // The tree row's right-click menu. `target` names the row the menu acts on; the menu
  // refreshes the tree afterwards through ac-workspace.fileevent / filedelete.
  openRowMenu(target, root, cx) {
    const on = this.place().on ?? null;
    openOverlay({ mod: "ac-workspace", kind: "popup", at: "pointer", width: 210,
      height: fileMenuHeight(fileMenuItems(target, on)),
      props: { role: "file-menu", root, on, space: spaceId(), target } });
    cx.notify();
  }

  // A query box with VS Code's three options (Aa / ab / .*), an optional folder scope, then
  // the matches grouped by file: one row per match, the matched characters highlighted. A
  // press opens the file at that line and selects the match.
  searchView(t, cx) {
    const input = div().id("ws-search-input").flex_1().min_w(0).h(29).px(8).flex().items_center().rounded(6).border_1()
      .border_color(this.searchHandle.is_focused() ? t.accent : t.input)
      .track_focus(this.searchHandle).tab_index(0)
      .on_mouse_down("left", (_e, cx) => { this.searchHandle.focus(); this.searchInput.focus(); cx.stop_propagation(); })
      .child(Input.new(this.searchInput).h_full().text_size(11.5).text_color(t.foreground));
    const opt = (o) => {
      const on = Boolean(this.searchOpts[o.id]);
      return div().id("ws-search-" + o.id).size(22).flex_none().flex().items_center().justify_center().rounded(5)
        .cursor_pointer().text_size(o.glyph === "Aa" ? 10 : 11)
        .text_color(on ? t.accent : t.muted).bg(on ? t.selected : t.raised)
        .tooltip(o.tip).accessibility_label(o.label)
        .on_click((_e, cx) => { this.searchOpts = { ...this.searchOpts, [o.id]: !on }; this.runSearch(cx, true); cx.notify(); })
        .child(o.glyph);
    };
    const box = h_flex().flex_none().p(8).gap(5)
      .child(input)
      .children(search.OPTIONS.map(opt));
    // "Find in folder" leaves a scope: name it above the list, with an X to widen back.
    const scope = this.searchScope
      ? h_flex().flex_none().h(24).px(8).gap(5).items_center().bg(t.raised).border_b(1).border_color(t.border)
        .child(svg(ICON("folder")).size(11).text_color(t.accent))
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.muted).tooltip(this.searchScope).child(this.searchScope))
        .child(div().size(16).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
          .text_size(10).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Search the whole repository")
          .on_click((_e, cx) => { this.searchScope = null; this.runSearch(cx, true); cx.notify(); }).child("×"))
      : div();
    // One matched line, its matched characters painted like VS Code's whole-line feel:
    // the runs of plain text keep the row colour, each match gets an accent wash.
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
        .on_click((_e, cx) => this.openSearchResult(hit, cx))
        .child(div().w(34).flex_none().text_right().text_size(10).text_color(t.dim).child(String(hit.line)))
        .child(h_flex().flex_1().min_w(0).overflow_hidden().text_size(11.5).text_color(t.muted).children(shown));
    };
    // A file heading: its name, dimmed folders, and how many matches it holds.
    const fileGroup = (g) => {
      const header = h_flex().h(24).flex_none().px(8).gap(6).items_center()
        .child(svg(ICON("file")).size(12).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).tooltip(g.path).child(g.name))
        .child(div().size(18).flex_none().flex().items_center().justify_center().rounded(9).bg(t.raised).text_size(10).text_color(t.muted).child(String(g.hits.length)));
      return v_flex().flex_none().child(header).children(g.hits.map(lineRow));
    };
    const list = v_flex().absolute().inset_0().overflow_y_scrollbar().py(2);
    if (this.searchGroups.length) {
      list.children(this.searchGroups.map(fileGroup));
    } else {
      list.child(div().p(10).text_size(11).text_color(t.dim).child(
        this.searchError ?? (this.searching ? "Searching…" : this.searchInput.value().trim() ? "No results." : "Search the files under the focused folder.")));
    }
    const summary = this.searchHits
      ? div().flex_none().px(9).py(4).text_size(10.5).text_color(t.dim)
        .child(String(this.searchHits) + " results in " + String(this.searchFiles) + " files")
      : div();
    const body = v_flex().id("ws-search-results").flex_1().min_h(0).relative().child(list)
      .on_size_change((_s, cx) => {
        if (!this.focusSearchPending) return;
        this.focusSearchPending = false;
        this.armFocusSearch(cx);
      });
    return v_flex().flex_1().min_h(0).child(this.sidebarHead(t, "Search", null)).child(box).child(scope).child(summary).child(body);
  }

  // VS Code's find widget: a small floating bar in the editor's top-right corner. It
  // searches the active tab's text (the EditorState for files, the cached rows for diffs),
  // selects the current match (the editor paints the selection) and walks them with Enter.
  findBar(t, cx, top = 69) {
    const count = this.findMatches.length;
    const at = this.findAt < 0 ? 0 : this.findAt + 1;
    const btn = (id, label, action, active) => div().id(id).h(22).px(5).flex_none().flex().items_center().justify_center()
      .rounded(4).text_size(10.5).cursor_pointer().text_color(active ? t.accent : t.muted)
      .when(active, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(action).child(label);
    const opt = (o) => {
      const on = Boolean(this.findOpts[o.id]);
      return btn("ws-find-" + o.id, o.glyph, (_e, cx) => {
        this.findOpts = { ...this.findOpts, [o.id]: !on }; this.runFind(cx); cx.notify();
      }, on).tooltip(o.tip).accessibility_label(o.label);
    };
    return h_flex().absolute().top(top).right(10)
      .h(34).px(8).gap(4).items_center()
      .rounded(8).border_1().border_color(t.border).bg(t.popover).shadow_md()
      .id("ws-findbar").key_context("acFind")
      .on_key_down((e, cx) => {
        // Enter walks forward, Shift+Enter back — the box keeps the keyboard either way.
        if (e.keystroke === "escape") { this.closeFind(cx); cx.stop_propagation(); }
        else if (e.keystroke === "shift-enter") { this.findNext(cx, true); cx.stop_propagation(); }
      })
      .child(div().id("ws-find-input").w(170).h(22).px(6).flex_none().flex().items_center().rounded(4).border_1()
        .border_color(this.findHandle.is_focused() ? t.accent : t.input).track_focus(this.findHandle).tab_index(0)
        .on_mouse_down("left", (_e, cx) => { this.findHandle.focus(); this.findInput.focus(); cx.stop_propagation(); })
        .child(Input.new(this.findInput).h_full().text_size(11.5).text_color(t.foreground)))
      .child(div().text_size(10).text_color(this.findInput.value() && !count ? t.ansi1 : t.dim).flex_none().min_w(30)
        .child(count ? String(at) + "/" + String(count) : (this.findInput.value() ? "0" : "")))
      .children(search.OPTIONS.map(opt))
      .child(btn("ws-find-prev", "↑", (_e, cx) => this.findNext(cx, true)))
      .child(btn("ws-find-next", "↓", (_e, cx) => this.findNext(cx)))
      .child(btn("ws-find-close", "×", (_e, cx) => this.closeFind(cx)));
  }

  // Source control, as VS Code's: the commit box, the changed files, and below them the history
  // in the same column. Changes and history each fold; the graph scrolls inside the room it has.
  // Source control, as VS Code's: the commit box, the changed files, and below them the history
  // in the same column. Changes and History each fold, and the line between them is dragged to
  // give one more room than the other; both scroll when their contents don't fit.
  changesView(t, cx) {
    const files = this.changes ?? [];
    // Pull and Push belong to a repository, so each row of the list carries its own, and the
    // one refresh on the Repositories heading reads the list and the Changes under it.
    const head = this.sidebarHead(t, "Source control", null);
    const fold = (id) => this.folds?.[id] !== false;
    const repoList = this.repositoryList(t, cx);
    const bar = (id, title, extra) => {
      const open = fold(id);
      return h_flex().id(`ws-sec-${id}`).h(24).flex_none().px(10).gap(5).items_center().cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.folds = { ...(this.folds ?? {}), [id]: !open }; this.keep(); cx.notify(); })
        .child(svg(ICON(`chevron-${open ? "down" : "right"}`)).size(10).flex_none().text_color(t.dim))
        .child(div().text_size(11).font_semibold().text_color(t.muted).child(title))
        .child(div().flex_1())
        .when(Boolean(extra), (e) => e.child(extra));
    };

    // Source control lists Merge Changes (unmerged conflicts) first when present, then what is
    // in the index ("staged", a commit would take it) and what is only in the folder ("unstaged").
    const conflictEntries = [], stagedEntries = [], unstagedEntries = [];
    for (const f of files) {
      if (f.status === "U" || f.indexStatus === "U" || f.worktreeStatus === "U") {
        conflictEntries.push({ ...f, side: "conflict", status: "U", ...(f.worktree ?? f.index ?? {}) });
        continue;
      }
      if (f.indexStatus !== null) stagedEntries.push({ ...f, side: "index", status: f.indexStatus, ...(f.index ?? {}) });
      if (f.worktreeStatus !== null) unstagedEntries.push({ ...f, side: "worktree", status: f.worktreeStatus, ...(f.worktree ?? {}) });
    }

    const statusColorOf = (s) => this.statusColor(s, t);
    const rowKey = (e) => `${e.side}:${e.path}`;

    // A row's own buttons, by the side it belongs to. An index row unstages (removing the
    // change from the index, the folder untouched); a worktree row stages it, and either side
    // can be discarded. `group` sets the prefix so a file listed twice keeps distinct ids.
    // The buttons are hidden until the row is hovered (see `rowHover` below).
    // `key` is `side:path`, so a file listed under both groups lights up only where the
    // pointer is. Two 22px buttons with a 2px gap: the slot keeps that width even when hidden,
    // so hovering never shifts the status letter. The buttons only exist while hovered, so an
    // invisible button can never be clicked.
    const rowActions = (e2, id, key) => {
      const show = !this.busy && this.hoverChange === key;
      return h_flex().w(70).flex_none().gap(2).items_center().justify_end()
        .when(show, (el) => el
          .when(e2.status !== "D", (el2) => el2.child(this.iconButton(`${id}-open`, "go-to-file", "Open File", (_e, cx) => { cx.stop_propagation(); this.openRepoFile(this.root, e2.path, cx, this.repoPlace().on ?? null, { conflict: e2.side === "conflict" }); })))
          .when(e2.side !== "conflict", (el2) => el2.child(this.iconButton(`${id}-discard`, "discard", e2.side === "index" ? "Discard staged change…" : "Discard change…", (_e, cx) => { cx.stop_propagation(); this.confirmDiscard(e2); })))
          .when(e2.side === "index", (el2) => el2.child(this.iconButton(`${id}-unstage`, "minus", "Unstage", (_e, cx) => { cx.stop_propagation(); this.unstageEntry(e2, cx); })))
          .when(e2.side === "worktree" || e2.side === "conflict", (el2) => el2.child(this.iconButton(`${id}-stage`, "plus", e2.side === "conflict" ? "Mark as resolved (Stage)" : "Stage change", (_e, cx) => { cx.stop_propagation(); this.stageEntry(e2, cx); }))));
    };
    const rowHover = (key) => (on, cx) => {
      this.hoverChange = on ? key : this.hoverChange === key ? null : this.hoverChange;
      cx.notify();
    };

    const row = (f, group) => {
      const parts = f.path.split("/"), name = parts.pop(), key = rowKey(f);
      // R (renamed) reads like VS Code's: the new path with the old one under it.
      const moved = f.status === "R" && f.from;
      const color = statusColorOf(f.status);
      return h_flex().id(`ws-c-${key}`).h(moved ? 30 : 23).flex_none().px(10).gap(6).items_center().cursor_pointer()
        .when(this.selected === f.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_hover(rowHover(key))
        .on_click((_e, cx) => this.openWorktreeDiff(f, cx))
        .child(div().w(11).flex_none().text_size(10.5).text_color(color).child(f.status))
        .child(v_flex().flex_1().min_w(0).gap(0)
          .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().text_size(11.5).child(parts.length ? parts.join("/") + "/" : ""))
            .child(div().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(name)))
          .when(Boolean(moved), (el) => el.child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(f.from))))
        .when(!this.busy, (e) => e.child(rowActions(f, `ws-${group}-${f.path}`, key)));
    };
    // A file row of the tree: folded under its folders, so it shows its name alone and the
    // folder it lives in is the row above it. The status letter sits at the right, as VS
    // Code's tree does.
    const treeFileRow = (r, group, side) => {
      const f = { ...r.change, side }, moved = f.status === "R" && f.from, key = rowKey(f);
      return h_flex().id(`ws-c-${key}`).h(moved ? 30 : 23).flex_none().pl(10 + r.depth * 14).pr(10).gap(5).items_center().cursor_pointer()
        .when(this.selected === f.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
        .on_hover(rowHover(key))
        .on_click((_e, cx) => this.openWorktreeDiff(f, cx))
        .child(div().w(10).flex_none())
        .child(svg(ICON("file")).size(12).flex_none().text_color(t.dim))
        .child(v_flex().flex_1().min_w(0).gap(0)
          .child(div().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(r.name))
          // A rename keeps the path it came from under the new name, as the flat list shows it.
          .when(Boolean(moved), (el) => el.child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(f.from))))
        .when(!this.busy, (e) => e.child(rowActions(f, `ws-${group}-${f.path}`, key)))
        .child(div().w(11).flex_none().text_right().text_size(10.5).text_color(statusColorOf(f.status)).child(f.status));
    };
    // A folder row: folded, it still counts what is under it and says what kind of change it
    // holds, so a collapsed folder reads as a summary instead of a heading with no content.
    // Its buttons act on every change under it, which is what makes a whole folder one press.
    const dirRow = (r, group, side, entries) => {
      // `r.path` is absolute (changedTree joins it to the repository root) while the entries
      // keep the relative paths Git gave them, so `changesUnder` turns the row's path back
      // before the two can be compared.
      const under = changesUnder(this.root, r.path, entries);
      const rel = relativeTo(this.root, r.path);
      const id = `ws-${group}-dir-${rel}`, key = `dir:${group}:${rel}`;
      const show = !this.busy && under.length > 0 && this.hoverChange === key;
      return h_flex().id(id).h(23).flex_none().pl(10 + r.depth * 14).pr(10).gap(5).items_center().cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover(rowHover(key))
        .on_click((_e, cx) => this.toggleChangeDir(`${group}:${r.path}`, cx))
        .child(svg(ICON(`chevron-${r.open ? "down" : "right"}`)).size(10).flex_none().text_color(t.dim))
        .child(svg(ICON(r.open ? "folder-open" : "folder")).size(12).flex_none().text_color(t.muted))
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(r.name))
        .child(div().text_size(10).text_color(t.dim).child(String(r.count)))
        .child(div().flex_1())
        .child(h_flex().w(46).flex_none().gap(2).items_center().justify_end().when(show, (el) => el
          .when(side !== "conflict", (el2) => el2.child(this.iconButton(`${id}-discard`, "discard", `Discard ${under.length} in this folder…`, (_e, cx) => { cx.stop_propagation(); this.confirmDiscardEntries(under); })))
          .when(side === "index", (el2) => el2.child(this.iconButton(`${id}-unstage`, "minus", `Unstage ${under.length} in this folder`, (_e, cx) => { cx.stop_propagation(); this.unstageEntries(under, cx); })))
          .when(side === "worktree" || side === "conflict", (el2) => el2.child(this.iconButton(`${id}-stage`, "plus", `Stage ${under.length} in this folder`, (_e, cx) => { cx.stop_propagation(); this.stageEntries(under, cx); })))))
        .child(div().w(11).flex_none().text_right().text_size(10.5)
          .text_color(r.status ? statusColorOf(r.status) : t.dim).child(r.status ?? ""));
    };

    // One group's rows: flat rows, or the same changes folded into folders. The tree's own
    // collapsed set is per group, so folding a folder in one group leaves the other open.
    const groupRows = (entries, group, side) => {
      if (!entries.length) return [];
      if (!this.changeTree) return entries.map((f) => row(f, group));
      const collapsed = new Set([...(this.collapsedDirs ?? [])].filter((p) => p.startsWith(group + ":")).map((p) => p.slice(group.length + 1)));
      return changedTree(this.root, entries, collapsed).map((r) => r.dir ? dirRow(r, group, side, entries) : treeFileRow(r, group, side));
    };

    const treeToggle = (tree, icon, label) => div().id(`ws-changes-${tree ? "tree" : "flat"}`).size(18).flex_none()
      .flex().items_center().justify_center().rounded(4).cursor_pointer()
      .when(this.changeTree === tree, (e) => e.bg(t.selected))
      .text_color(this.changeTree === tree ? t.foreground : t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(label).accessibility_label(label)
      // The heading folds Changes on a press: a switch inside it must not fold it too.
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        if (this.changeTree === tree) return;
        this.changeTree = tree; this.keep(); cx.notify();
      }).child(svg(ICON(icon)).size(12));
    const counts = h_flex().flex_none().gap(6).items_center()
      .when(Boolean(files.length), (e) => e
        .child(treeToggle(true, "list-tree", "Show files as a tree"))
        .child(treeToggle(false, "list-flat", "Show every changed file in one list")));

    // A group's heading: its own fold, its count, and the whole group in one press (stage or
    // unstage everything under it), as VS Code's group header does.
    const groupHead = (id, title, entries, side) => {
      const open = fold(id);
      const all = entries.length;
      const id2 = `ws-group-${id}`;
      const key = `group:${id}`;
      const show = !this.busy && all > 0 && this.hoverChange === key;
      return h_flex().id(id2).h(24).flex_none().px(10).gap(5).items_center().cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover(rowHover(key))
        .on_click((_e, cx) => { this.folds = { ...(this.folds ?? {}), [id]: !open }; this.keep(); cx.notify(); })
        .child(svg(ICON(`chevron-${open ? "down" : "right"}`)).size(10).flex_none().text_color(t.dim))
        .child(div().text_size(11).font_semibold().text_color(t.muted).child(`${title}  ${all}`))
        .child(div().flex_1())
        .child(h_flex().w(46).flex_none().gap(2).items_center().justify_end().when(show, (e) => e
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .when(side !== "conflict", (el) => el.child(this.iconButton(`${id2}-discard`, "discard", `Discard all ${all} changes…`, (_e, cx) => { cx.stop_propagation(); this.confirmDiscardEntries(entries); })))
          .when(side === "index", (el) => el.child(this.iconButton(`${id2}-unstage`, "minus", `Unstage all ${all}`, (_e, cx) => { cx.stop_propagation(); this.unstageEntries(entries, cx); })))
          .when(side === "worktree" || side === "conflict", (el) => el.child(this.iconButton(`${id2}-stage`, "plus", `Stage all ${all}`, (_e, cx) => { cx.stop_propagation(); this.stageEntries(entries, cx); })))));
    };

    const groupBody = (entries, group, side) => v_flex().flex_none().children(groupRows(entries, group, side));

    const changesOpen = fold("changes"), historyOpen = fold("history");
    const inProgressBanner = this.inProgressOp ? h_flex().flex_none().px(10).py(6).gap(6).items_center().border_b(1).border_color(t.border).bg(t.raised)
      .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(conflictEntries.length > 0 ? t.ansi1 : t.accent)
        .child(`${this.inProgressOp === "rebase" ? "Rebase" : "Merge"} in progress${conflictEntries.length ? ` (${conflictEntries.length} conflict${conflictEntries.length > 1 ? "s" : ""})` : ""}`))
      .when(!this.busy && conflictEntries.length === 0, (e) => e.child(div().id("ws-op-continue").px(7).py(2).rounded(4).bg(t.solid).text_color(t.solid_foreground).text_size(10.5).cursor_pointer()
        .hover((s) => s.opacity(0.88)).on_click((_e, cx) => this.runInProgressOp("continue", cx)).child("Continue")))
      .when(!this.busy, (e) => e.child(div().id("ws-op-abort").px(7).py(2).rounded(4).border_1().border_color(t.ansi1).text_color(t.ansi1).text_size(10.5).cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.runInProgressOp("abort", cx)).child("Abort"))) : null;
    let commitField = div().id("ws-commit").key_context("acCommit")
      .on_action("ac_workspace_commit_prev", (_e, cx) => { this.stepCommitHistory("up", cx); })
      .on_action("ac_workspace_commit_next", (_e, cx) => { this.stepCommitHistory("down", cx); })
      .flex_1().min_w(0).h(30).px(8).flex().items_center().rounded(6).border_1().border_color(t.input)
      .child(Input.new(this.commitInput).h_full().text_size(11.5).text_color(t.foreground));
    for (const op of EMACS_OPS) {
      if (op !== "p" && op !== "n") {
        commitField = commitField.on_action(`ac_workspace_commit_emacs_${op}`, (_e, cx) => this.runEmacsOnState(this.commitInput, op, cx));
      }
    }
    const commitBox = h_flex().flex_none().p(8).gap(6).border_b(1).border_color(t.border)
      .child(commitField)
      .child(div().id("ws-commit-go").h(30).px(10).flex().items_center().rounded(6)
        .bg(this.commitInput.value().trim() && !this.busy ? t.solid : t.raised)
        .text_color(this.commitInput.value().trim() && !this.busy ? t.solid_foreground : t.dim)
        .text_size(11.5).cursor_pointer().on_click((_e, cx) => this.commit(cx))
        .child(this.busy === "Committing…" ? "…" : "Commit"));
    const changesBody = v_flex().flex_1().min_h(0).relative()
      .child(v_flex().id("ws-changes").absolute().inset_0().overflow_y_scroll().py(2)
        // Merge conflicts first, then staged, then what is still only in the folder.
        .when(Boolean(files.length), (e) => e
          .when(conflictEntries.length > 0, (el) => el
            .child(groupHead("conflicts", "Merge Changes", conflictEntries, "conflict"))
            .when(fold("conflicts"), (el2) => el2.child(groupBody(conflictEntries, "conflicts", "conflict"))))
          .child(groupHead("staged", "Staged Changes", stagedEntries, "index"))
          .when(fold("staged"), (el) => el.child(groupBody(stagedEntries, "staged", "index")))
          .child(groupHead("unstaged", "Changes", unstagedEntries, "worktree"))
          .when(fold("unstaged"), (el) => el.child(groupBody(unstagedEntries, "unstaged", "worktree"))))
        .when(!files.length, (e) => e.child(div().p(10).text_size(11).text_color(t.dim)
          .child(this.error ?? (this.ready ? "No changes. Everything is committed." : "Reading…"))))
        .when(this.limited, (e) => e.child(div().px(8).py(3).text_size(10.5).text_color(t.dim).child("Showing the first 1,000 changed files")))
        .when(Boolean(this.note), (e) => e.child(div().px(8).py(3).text_size(10.5).text_color(t.ansi1).child(this.note))))
      .child(Scrollbar.vertical("ws-changes").absolute().inset_0());

    const openRepoList = this.folds?.repos !== false;
    const room = Math.max(90, (this.columnHeight ?? 600) - 34 - 46 - 24 - 24 - (SPLIT + 1)
      - (openRepoList ? 30 + Math.min(160, (this.repos?.length ?? 0) * 23 + 4) + (this.picked ? 23 : 0) : 0));
    const clampHistory = (h) => Math.round(Math.max(120, Math.min(Math.max(120, room - 24), h)));
    const historyH = clampHistory(this.historyHeight || room * 0.45);
    const historyTree = this.graph?.fileTree !== false;
    const historyToggleBtn = (tree, icon, label) => div().id(`ws-history-${tree ? "tree" : "flat"}`).size(18).flex_none()
      .flex().items_center().justify_center().rounded(4).cursor_pointer()
      .when(historyTree === tree, (e) => e.bg(t.selected))
      .text_color(historyTree === tree ? t.foreground : t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(label).accessibility_label(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.graph?.setFileTree?.(tree, cx))
      .child(svg(ICON(icon)).size(12));
    const historyToggle = historyOpen ? h_flex().flex_none().gap(4).items_center()
      .child(historyToggleBtn(true, "list-tree", "Show commit files as a tree"))
      .child(historyToggleBtn(false, "list-flat", "Show commit files in one list")) : null;
    return v_flex().flex_1().min_h(0).child(head)
      .child(repoList)
      .when(Boolean(inProgressBanner), (e) => e.child(inProgressBanner))
      .when(changesOpen, (e) => e
        .child(commitBox)
        .child(changesBody))
      .when(!changesOpen, (e) => e.child(commitBox).child(bar("changes", `Changes${files.length ? `  ${files.length}` : ""}`, counts)))
      // Horizontal hairline: dragged down to give Changes more room, up for History.
      .when(changesOpen && historyOpen, (e) => e.child(this.divider("ws-split-sections", "y", (dy, cx) => {
        const h = clampHistory((this.drag?.base ?? historyH) - dy / zoomOf());
        if (h !== this.historyHeight) { this.historyHeight = h; cx.notify(); }
      }, t, { base: historyH })))
      .child(bar("history", "History", historyToggle))
      // The graph draws its own heading rows and a scrolling list; the box fixes the height the
      // drag chose (or takes all that is left when Changes is folded).
      .when(historyOpen, (e) => e.child(changesOpen
        ? v_flex().flex_none().h(historyH).min_h(0).overflow_hidden().child(this.graph.pane(t, settings().font_family ?? "JetBrains Mono", cx))
        : v_flex().flex_1().min_h(0).overflow_hidden().child(this.graph.pane(t, settings().font_family ?? "JetBrains Mono", cx))));
  }

  // ---- Source control's per-entry actions

  // An entry carries `side`: "index" (in the index, a commit would take it) or "worktree"
  // (only in the folder). The two sides act differently: staging adds to the index, unstaging
  // takes the path out of it and leaves the folder alone, and discarding throws one side away.
  // `from` is a rename's old path and travels with every command so Git sees both halves.
  entryPaths(entries) {
    const out = [];
    for (const e of entries ?? []) {
      const paths = [e.path];
      if (e.from && e.from !== e.path) paths.push(e.from);
      for (const p of paths) if (p && !out.includes(p)) out.push(p);
    }
    return out;
  }

  // One git call for a whole set of entries, so staging a folder is one command, not N.
  gitEntryCommand(args, entries, label, verb, cx) {
    if (!entries?.length || !this.root || this.busy) return;
    const root = this.root, on = this.repoPlace().on ?? null, paths = this.entryPaths(entries);
    if (!paths.length) return;
    this.busy = `${label} ${paths.length === 1 ? nameOf(paths[0]) : `${paths.length} files`}…`;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", [...args, "--", ...paths], { cwd: root, on });
        if (r.code !== 0) throw new Error(gitError(r));
        // Staging and unstaging leave the folder's text alone, so the tabs need no reload.
        this.refresh(cx, true);
      } catch (e) { this.note = `${verb} failed: ${String(e?.message ?? e)}`; }
      finally { this.busy = ""; cx.notify(); }
    });
  }

  stageEntry(entry, cx) { this.stageEntries([entry], cx); }
  stageEntries(entries, cx) { this.gitEntryCommand(["add", "-A"], entries, "Staging", "Stage", cx); }

  unstageEntry(entry, cx) { this.unstageEntries([entry], cx); }
  unstageEntries(entries, cx) {
    // Before the first commit there is nothing to reset to: `rm --cached` is the same thing.
    if (!this.hasHead) return this.gitEntryCommand(["rm", "--cached", "-r", "-q"], entries, "Unstaging", "Unstage", cx);
    this.gitEntryCommand(["reset", "-q", "HEAD"], entries, "Unstaging", "Unstage", cx);
  }

  // Discarding a staged entry only drops it from the index (the folder keeps the text);
  // discarding an unstaged one restores the file from the index — or from HEAD before there
  // is an index — and deletes it when it was never tracked at all.
  discardEntry(entry, cx) { this.discardEntries([entry], cx); }
  discardEntries(entries, cx) {
    if (!entries?.length || !this.root || this.busy) return;
    const root = this.root, on = this.repoPlace().on ?? null;
    const label = entries.length === 1 ? nameOf(entries[0].path) : `${entries.length} files`;
    this.busy = `Discarding ${label}…`;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const staged = entries.filter((e) => e.side === "index"), unstaged = entries.filter((e) => e.side === "worktree");
        if (staged.length) {
          const args = this.hasHead ? ["reset", "-q", "HEAD"] : ["rm", "--cached", "-r", "-q"];
          const r = await exec("git", [...args, "--", ...this.entryPaths(staged)], { cwd: root, on });
          if (r.code !== 0) throw new Error(gitError(r));
        }
        // Untracked files have nothing to restore from: Git removes them from the folder.
        const untracked = unstaged.filter((e) => e.status === "A" && (e.fresh || !this.hasHead));
        const tracked = unstaged.filter((e) => !untracked.includes(e));
        if (untracked.length) {
          const r = await exec("git", ["clean", "-f", "-d", "-q", "--", ...this.entryPaths(untracked)], { cwd: root, on });
          if (r.code !== 0) throw new Error(gitError(r));
        }
        if (tracked.length) {
          const r = await exec("git", ["restore", "--worktree", "--", ...this.entryPaths(tracked)], { cwd: root, on });
          if (r.code !== 0) throw new Error(gitError(r));
        }
        // The folder's text changed under any tab showing these files: read it again, but keep
        // a tab with unsaved edits and mark it instead (the discard did not consult it).
        this.reloadEntries(root, on, entries, cx);
        this.refresh(cx, true);
      } catch (e) { this.note = `Discard failed: ${String(e?.message ?? e)}`; }
      finally { this.busy = ""; cx.notify(); }
    });
  }

  // A discard is not undoable, so it asks first — one file or a whole folder alike.
  confirmDiscardEntries(entries) {
    if (!entries?.length) return;
    const one = entries.length === 1, e = entries[0];
    const removes = entries.filter((x) => x.side === "worktree" && x.status === "A");
    const detail = one
      ? e.side === "index"
        ? "This takes the change out of the index. The file in the folder stays as it is."
        : removes.length ? "This permanently deletes the untracked file from disk." : "This restores the file from the index, throwing its edits away."
      : removes.length === entries.length
        ? `This permanently deletes ${entries.length} untracked files from disk.`
        : `This throws away the changes of ${entries.length} files.${removes.length ? ` ${removes.length} untracked of them are deleted from disk.` : ""}`;
    openOverlay({ mod: "confirm", kind: "dialog", width: 430, height: 200, props: {
      title: one ? (e.side === "index" ? `Unstage and discard ${nameOf(e.path)}?` : `Discard changes to ${nameOf(e.path)}?`) : `Discard ${entries.length} changes?`,
      detail,
      command: { name: `ac-workspace.git-file:${JSON.stringify({ action: "discard-confirmed", entries })}` },
    } });
  }

  // Kept for the old single-entry call shape.
  confirmDiscard(file) { this.confirmDiscardEntries([file.side ? file : { ...file, side: "worktree" }]); }

  // A changed file's stage and discard actions act on the repository currently shown here.
  openWorktreeDiff(f, cx) {
    if (!this.root) return;
    this.selected = f.path;
    // Unmerged conflicts cannot be edited in a read-only diff tab: open the file directly in
    // the editor (in source mode for Markdown) so the conflict markers can be resolved.
    if (f.status === "U" || f.side === "conflict") {
      this.openRepoFile(this.root, f.path, cx, this.repoPlace().on ?? null, { conflict: true });
      return;
    }
    // `side` is the group the row sits under, and it picks which diff the tab shows: the
    // index's (HEAD → index) or the folder's (index → working tree).
    this.openDiff({ root: this.root, on: this.repoPlace().on, path: f.path, file: f, status: f.status, side: f.side ?? null,
      subject: f.side === "index" ? "Staged changes" : "Uncommitted changes", short: "work" }, cx);
  }

  // A folder in the changes tree, folded or opened again. A folded folder stays in the saved
  // state with the panel's layout, so a big tree comes back the way it was left.
  toggleChangeDir(path, cx) {
    const collapsed = new Set(this.collapsedDirs ?? []);
    if (collapsed.has(path)) collapsed.delete(path); else collapsed.add(path);
    this.collapsedDirs = collapsed;
    this.keep();
    cx.notify();
  }

  // ---- the editor

  // Token colors for a diff row, resolved once per theme using the same VS Code-inspired palette
  // as the file editor so diffs and files share a consistent visual language.
  syntaxColors(t) {
    if (this.syntaxCache?.theme === t) return this.syntaxCache.colors;
    const colors = vscodeSyntaxPalette(t);
    this.syntaxCache = { theme: t, colors };
    return colors;
  }

  // One line's code as spans on a single row. `tokenize` splits a line on its own, so a token
  // never crosses rows and the spans joined are exactly the original text. Drawing the spans as
  // children of one h_flex (not a v_flex, not a list of rows) keeps a token beside the next one:
  // stacking them is what made every token land on its own line over the gutter.
  codeSpans(line, family, t, selRange = null, matchRanges = null) {
    const spans = line.tokens ??= tokenize(line.text, family);
    const colors = this.syntaxColors(t);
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

  selectedDiffQuery(tab) {
    if (!tab?.sel) return null;
    const { side, start, end } = this.normalizeSel(tab.sel);
    if (start.row !== end.row || start.col >= end.col) return null;
    const line = this.diffLineAt(tab, start.row, side);
    if (!line) return null;
    const text = (line.text ?? "").slice(start.col, end.col);
    return text.trim() ? text : null;
  }

  diffSplitEnabled(tab = this.tab()) {
    if ((this.editorWidth ?? 600) < DIFF_SPLIT_MIN_WIDTH) return false;
    // Brand-new files ("A") have nothing on the left, so default them to unified unless toggled.
    const want = tab?.status === "A" ? (tab.split ?? false) : this.split;
    return Boolean(want);
  }

  diffLineAt(tab, rowIdx, side) {
    if (this.diffSplitEnabled(tab)) {
      const r = tab.pairs?.[rowIdx];
      return !r || r.kind === "@" ? null : (side === "left" ? r.left : r.right) ?? null;
    }
    const r = tab.rows?.[rowIdx];
    return !r || r.kind === "@" ? null : r;
  }

  colAtX(text, localX, codeOffsetX, shift, charW, size = charW / 0.6) {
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

  wordBounds(text, col) {
    const isWord = (ch) => /[\w\p{L}\p{N}]/u.test(ch);
    let a = Math.min(col, text.length), b = a;
    if (a > 0 && (a === text.length || !isWord(text[a])) && isWord(text[a - 1])) a--;
    if (!isWord(text[a] ?? "")) return [col, col];
    b = a + 1;
    while (a > 0 && isWord(text[a - 1])) a--;
    while (b < text.length && isWord(text[b])) b++;
    return [a, b];
  }

  normalizeSel(sel) {
    const { anchor, focus } = sel;
    const forward = anchor.row < focus.row || (anchor.row === focus.row && anchor.col <= focus.col);
    return { side: sel.side, start: forward ? anchor : focus, end: forward ? focus : anchor };
  }

  selRangeForRow(tab, rowIdx, side, textLen) {
    const sel = tab.sel;
    if (!sel || sel.side !== side) return null;
    const { start, end } = this.normalizeSel(sel);
    if (start.row === end.row && start.col === end.col) return null;
    if (rowIdx < start.row || rowIdx > end.row) return null;
    const from = rowIdx === start.row ? Math.min(start.col, textLen) : 0;
    const to = rowIdx === end.row ? Math.min(end.col, textLen) : textLen;
    return from <= to ? { from, to } : null;
  }

  diffHit(tab, e, splitX, gw, hxL, hxR, charW, size, panel, forcedSide = null) {
    const local = e.local_position ?? (e.bounds
      ? { x: e.position.x - e.bounds.x, y: e.position.y - e.bounds.y } : null);
    if (!local) return null;
    const split = this.diffSplitEnabled(tab);
    const list = split ? tab.pairs : tab.rows;
    if (!list?.length) return null;
    const lx = (e.bounds?.width > 0 && panel > 0) ? (local.x / e.bounds.width) * panel : (local.x / zoomOf());
    let ly = local.y / zoomOf(), scrollY = 0;
    try {
      const offY = Math.abs(this.diffScroll.offset()?.y ?? 0);
      const contentH = this.diffScroll.content_size()?.height ?? 0;
      const viewH = this.diffScroll.viewport_size()?.height ?? 0;
      const scale = contentH > 0 ? (list.length * DIFF_ROW) / contentH : (1 / zoomOf());
      scrollY = offY * scale;
      if (e.bounds?.height > 0 && viewH > 0) ly = (local.y / e.bounds.height) * (viewH * scale);
    } catch {}
    const rowIdx = Math.max(0, Math.min(list.length - 1, Math.floor((ly + scrollY) / DIFF_ROW)));
    const side = forcedSide ?? (this.diffSplitEnabled(tab) ? (lx >= splitX ? "right" : "left") : "unified");
    const line = this.diffLineAt(tab, rowIdx, side);
    const text = line?.text ?? "";
    const cellX = side === "right" ? lx - splitX : lx;
    const codeOffsetX = this.diffSplitEnabled(tab) ? (4 + gw + 8) : (gw + 8);
    const shift = side === "right" ? hxR : hxL;
    const col = this.colAtX(text, cellX, codeOffsetX, shift, charW, size);
    return { rowIdx, side, text, col };
  }

  copyDiffSelection(cx) {
    const tab = this.tab();
    if (!tab || tab.kind !== "diff" || !tab.sel) return false;
    const { side, start, end } = this.normalizeSel(tab.sel);
    if (start.row === end.row && start.col === end.col) return false;
    const lines = [];
    for (let r = start.row; r <= end.row; r++) {
      const line = this.diffLineAt(tab, r, side);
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

  selectAllDiff(cx) {
    const tab = this.tab();
    if (!tab || tab.kind !== "diff") return false;
    const split = this.diffSplitEnabled(tab);
    const list = split ? tab.pairs : tab.rows;
    if (!list?.length) return false;
    const side = split ? (tab.sel?.side === "left" ? "left" : "right") : "unified";
    let first = -1, last = -1, lastLen = 0;
    for (let i = 0; i < list.length; i++) {
      const line = this.diffLineAt(tab, i, side);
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

  hunkRow(text, t) {
    return div().w_full().px(10).h(DIFF_ROW).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
  }

  // A code row clips to its column and slides by `shift`: the gutter stays put while a long
  // line is reached sideways. Spans are one h_flex (see codeSpans), so a token never stacks.
  diffRow(tab, rowIdx, row, t, size, gutter, family, shift, clipW, matchLine = null) {
    const { kind, number, text } = row;
    if (kind === "@") return div().w(clipW).px(10).h(DIFF_ROW).flex_none().truncate().bg(t.raised).text_color(t.dim).child(text);
    const gw = this.gutterWidth(gutter, size);
    const sel = this.selRangeForRow(tab, rowIdx, "unified", (text ?? "").length);
    const matches = matchLine && text ? matchLine(text) : null;
    return h_flex().w(clipW).h(DIFF_ROW).flex_none().gap(8).overflow_hidden()
      .when(kind === "+", (e) => e.bg(t.ansi2 + "45")).when(kind === "-", (e) => e.bg(t.ansi1 + "45"))
      .child(div().w(gw).flex_none().text_right().text_color(t.dim).child(number === undefined ? "" : String(number)))
      .child(div().flex_none().ml(-shift).child(this.codeSpans(row, family, t, sel, matches)));
  }

  // How wide a line-number column is, in pixels: digits of this font size, and the gap after
  // them. The count is characters, so it is multiplied here rather than handed to w().
  gutterWidth(gutter, size) { return Math.ceil(gutter * size * 0.62) + 3; }

  // One side of a pair: its line number, or blank where that side has no line. The gutter stays
  // fixed; the code slides by its own `shift` inside a clipped cell, like VS Code's split diff.
  sideCell(tab, rowIdx, side, line, t, width, family, shift, matchLine = null) {
    const sel = line ? this.selRangeForRow(tab, rowIdx, side, (line.text ?? "").length) : null;
    const matches = matchLine && line?.text ? matchLine(line.text) : null;
    return h_flex().w_full().h(DIFF_ROW).gap(8).overflow_hidden()
      .child(div().w(width).flex_none().text_right().text_color(t.dim).child(line ? String(line.number) : ""))
      .child(div().flex_none().ml(-shift).child(line ? this.codeSpans(line, family, t, sel, matches) : div()));
  }

  // A row of the aligned view: the old side and the new one, each its own share of the panel.
  // Each side scrolls sideways on its own; one virtual list keeps the rows aligned vertically.
  pairRow(tab, rowIdx, row, t, size, gutter, family, leftW, rightW, leftShift, rightShift, matchLine = null) {
    if (row.kind === "@") return div().w(leftW + rightW).px(10).h(DIFF_ROW).flex_none().truncate().bg(t.raised).text_color(t.dim).child(row.text);
    const removed = row.left?.kind === "-", added = row.right?.kind === "+", width = this.gutterWidth(gutter, size);
    return h_flex().w(leftW + rightW).h(DIFF_ROW).flex_none()
      .child(div().w(leftW).flex_none().h_full().px(4).when(removed, (e) => e.bg(t.ansi1 + "45")).child(this.sideCell(tab, rowIdx, "left", row.left, t, width, family, leftShift, matchLine)))
      .child(div().w(rightW).flex_none().h_full().px(4)
        .when(added, (e) => e.bg(t.ansi2 + "45")).child(this.sideCell(tab, rowIdx, "right", row.right, t, width, family, rightShift, matchLine)));
  }

  // A horizontal scrollbar for one side. Both sides share one progress (0..1), so a wheel
  // gesture or a drag on either bar slides both at once — each by its own pixel distance,
  // because the sides can have different line widths. The thumb width is the visible share.
  hbar(id, x, w, contentW, viewW, progress, t) {
    if (contentW <= viewW + 1) return div();
    const thumbW = Math.max(18, Math.round(w * viewW / contentW));
    const at = x + Math.round((w - thumbW) * Math.min(1, Math.max(0, progress)));
    return div().absolute().left(at).bottom(2).w(thumbW).h(4).rounded(3).bg(t.dim).cursor_pointer()
      .id(id).on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.hbarDrag = { id, from: e.position.x, base: progress, w };
        cx.notify();
      })
      .on_window_mouse_move((e, cx) => {
        const d = this.hbarDrag;
        if (!d || d.id !== id || e.pressed_button !== "left") return;
        this.onHBar(Math.max(0, Math.min(1, d.base + (e.position.x - d.from) / d.w)), cx);
      })
      .on_window_mouse_up("left", (_e, cx) => { if (this.hbarDrag?.id === id) { this.hbarDrag = null; cx.notify(); } });
  }

  onHBar(progress, cx) {
    const tab = this.tab();
    if (!tab?.hx) return;
    tab.hx.progress = progress;
    cx.notify();
  }

  diffMap(tab, list, t) {
    const height = Math.max(1, this.diffViewportHeight ?? 1);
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
      this.diffScroll.scroll_to_item(row, "center");
      cx.notify();
    };
    return div().id(`ws-diff-map-${tab.key}`).absolute().top(0).bottom(0).right(0).w(DIFF_MAP_WIDTH)
      .bg(t.chrome).border_l(1).border_color(t.border).cursor_pointer()
      .tooltip("Changes in this file · click to jump")
      .on_mouse_down("left", (e, cx) => { jump(e, cx); cx.stop_propagation(); })
      .on_mouse_move((e, cx) => { if (e.pressed_button === "left") { jump(e, cx); cx.stop_propagation(); } })
      .children(marks);
  }

  diffBody(tab, t, size, mono, cx) {
    if (tab.error) return div().p(14).text_size(12).text_color(t.ansi1).child(tab.error);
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
    const split = this.diffSplitEnabled(tab);
    const list = split ? tab.pairs : rows;
    // A whole-file diff buries the first edit deep in the file. The same pattern the tab strip
    // uses: call scroll_to_item from render and again from the list's size signal with a notify,
    // because the handle only binds to the list after the first layout. Mark the tab only after
    // that second call so a later git poll never yanks the scroll back. The mark is runtime
    // only — a saved tab.jumped would stick every reopened diff at the top on the next launch.
    const firstChange = () => list.findIndex((r) => r.kind === "-" || r.kind === "+"
      || (r.kind === "pair" && (r.left?.kind === "-" || r.right?.kind === "+")));
    if (this.active === tab.key && !this.jumpedTabs.has(tab.key)) {
      const at = firstChange();
      if (at >= 0) {
        this.diffScroll.scroll_to_item(at, "center");
        // Mark it here, not only in the size signal: render() runs on every notify, and an
        // unmarked tab would re-center on this row after the person scrolled away to read.
        this.jumpedTabs.add(tab.key);
      }
    }
    // Fallback for the first layout, where the handle can still be unbound during render.
    const armJump = (_size, cx) => {
      if (this.jumpedTabs.has(tab.key)) return;
      const at = firstChange();
      if (at >= 0) { this.diffScroll.scroll_to_item(at, "center"); cx.notify(); }
      this.jumpedTabs.add(tab.key);
    };
    // Columns keep the panel's width: a long line must not push the other side out of view.
    // Both sides share one scroll progress (0..1): one gesture moves them together, but each
    // converts that progress to its own pixel shift, so the wider side travels further.
    const charW = size * 0.62, gw = this.gutterWidth(gutter, size), panel = this.editorWidth ?? 600;
    const splitX = Math.round(panel * this.diffSplit);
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
    const selQuery = this.selectedDiffQuery(tab);
    const matchLine = selQuery ? search.compileMatcher(selQuery, { case: true }) : null;
    return div().flex_1().min_w(0).min_h(0).overflow_hidden().relative().font_family(editorFontFamily()).text_size(size).cursor_text().on_scroll_wheel(wheel)
      .on_size_change((box, cx) => {
        const h = box.height / zoomOf();
        if (Math.abs((this.diffViewportHeight ?? 0) - h) > 1) {
          this.diffViewportHeight = h;
          cx.notify();
        }
      })
      .on_mouse_down("left", (e, cx) => {
        if (!this.findOpen) this.handle.focus();
        const hit = this.diffHit(tab, e, splitX, gw, hxL, hxR, selCharW, size, panel);
        if (!hit) return;
        const { rowIdx, side, text, col } = hit;
        if (e.click_count >= 3) {
          tab.sel = { side, anchor: { row: rowIdx, col: 0 }, focus: { row: rowIdx, col: text.length } };
          this.diffDrag = null;
        } else if (e.click_count === 2) {
          const [a, b] = this.wordBounds(text, col);
          tab.sel = { side, anchor: { row: rowIdx, col: a }, focus: { row: rowIdx, col: b } };
          this.diffDrag = null;
        } else if (e.modifiers?.shift && tab.sel && tab.sel.side === side) {
          tab.sel = { side, anchor: tab.sel.anchor, focus: { row: rowIdx, col } };
          this.diffDrag = { tabKey: tab.key, side };
        } else {
          tab.sel = { side, anchor: { row: rowIdx, col }, focus: { row: rowIdx, col } };
          this.diffDrag = { tabKey: tab.key, side };
        }
        cx.notify();
      })
      .on_mouse_move((e, cx) => {
        if (!this.diffDrag || this.diffDrag.tabKey !== tab.key) return;
        if (e.pressed_button !== "left") { this.diffDrag = null; return; }
        const hit = this.diffHit(tab, e, splitX, gw, hxL, hxR, selCharW, size, panel, this.diffDrag.side);
        if (!hit) return;
        tab.sel = { side: hit.side, anchor: tab.sel?.anchor ?? { row: hit.rowIdx, col: hit.col }, focus: { row: hit.rowIdx, col: hit.col } };
        cx.notify();
      })
      .child(v_virtual_list(`ws-diff-${tab.key}`, list.length, DIFF_ROW, (i) => String(i),
        (range) => list.slice(range.start, range.end)
          .map((r, offset) => split ? this.pairRow(tab, range.start + offset, r, t, size, gutter, family, leftW, rightW, hxL, hxR, matchLine)
            : this.diffRow(tab, range.start + offset, r, t, size, gutter, family, hxL, leftW, matchLine)))
        .size_full().track_scroll(this.diffScroll).on_size_change(armJump))
      .when(list.length > 0, (e) => e.child(this.diffMap(tab, list, t)))
      .child(Scrollbar.vertical(`ws-diff-${tab.key}`).viewport_from_layout().absolute().inset_0())
      // The divider and both bars are drawn over the list, so they stay put while code slides.
      .when(split, (e) => e.child(this.divider("ws-split-diff", "x", (dx, cx) => {
        const ratio = Math.round(Math.max(panel * DIFF_MIN, Math.min(panel * DIFF_MAX, (this.drag?.base ?? splitX) + dx)) / panel * 1000) / 1000;
        if (ratio !== this.diffSplit) { this.diffSplit = ratio; cx.notify(); }
      }, t, { at: splitX, base: splitX, reset: (cx) => { this.diffSplit = DIFF_DEFAULT; cx.notify(); } })))
      .child(this.hbar("left", 0, leftW, split ? leftContent : unifiedContent, leftW, progress, t))
      .when(split, (e) => e.child(this.hbar("right", splitX, rightW, rightContent, rightW, progress, t)));
  }

  diffHeader(tab, t, cx) {
    const parts = tab.path.split("/"), name = parts.pop(), dir = parts.join("/");
    const color = tab.kind === "file" ? t.foreground : tab.status === "A" ? t.ansi2 : tab.status === "D" || tab.status === "U" ? t.ansi1 : t.blocked;
    const split = this.diffSplitEnabled(tab);
    const wantSplit = tab.status === "A" ? Boolean(tab.split) : this.split;
    return h_flex().h(30).flex_none().min_w(0).overflow_hidden().px(10).gap(6).items_center().border_b(1).border_color(t.border).bg(t.background)
      .on_mouse_down("left", () => { if (!this.findOpen) this.handle.focus(); })
      .when(tab.kind === "diff", (e) => e
        .child(div().text_size(10.5).px(5).py(1).rounded(4).bg(t.raised).text_color(color).child(tab.status ?? "M"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5)
          .child(div().text_color(t.dim).child(dir ? dir + "/" : "")).child(div().text_color(t.foreground).child(name)))
        .child(div().text_size(10.5).text_color(t.dim).child(tab.source ?? ""))
        .when(tab.status !== "D" && Boolean(tab.root), (el) => el.child(this.iconButton("ws-diff-open", "go-to-file", "Open File", (_e, cx) => { cx.stop_propagation(); this.openRepoFile(tab.root, tab.path, cx, tab.on ?? null); })))
        .child(div().id("ws-split").px(6).py(1).rounded(4).border_1().border_color(split ? t.accent : t.border).cursor_pointer()
          .text_size(10).text_color(split ? t.accent : t.muted)
          .tooltip(split ? "Showing both sides · click for one" : wantSplit ? `Split view needs ${DIFF_SPLIT_MIN_WIDTH}px` : "Showing one side · click for both")
          .on_click((_e, cx) => {
            if (tab.status === "A") tab.split = !(tab.split ?? false);
            else this.split = !this.split;
            this.keep();
            cx.notify();
          })
          .child(split ? "◫ Split" : "▤ Unified")))
      .when(tab.kind === "file", (e) => e
        .child(svg(ICON("file")).size(12).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).child(div().text_color(t.dim).child(dir ? dir + "/" : "")).child(div().text_color(t.foreground).child(name)))
        .when(Boolean(tab.dirty), (e) => e.child(div().size(6).rounded(3).bg(t.accent)))
        // The disk moved away from what this tab holds (a discard, a pull, another editor).
        // A tab with unsaved edits says so rather than picking a side for the person.
        .when(tab.stale === "disk" && Boolean(tab.dirty), (e) => e
          .child(div().id("ws-stale-note").px(7).py(1).rounded(4).border_1().border_color(t.ansi3).text_size(10)
            .text_color(t.ansi3).tooltip("This file changed on disk, and this tab has edits that aren't saved.")
            .child("Changed on disk"))
          .child(div().id("ws-reload").px(7).py(1).rounded(4).border_1().border_color(t.border).text_size(10)
            .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Reload: take the disk's text and throw this tab's edits away (⌘⇧R)")
            .on_click((_e, cx) => this.reloadTab(tab, cx)).child("Reload"))
          .child(div().id("ws-overwrite").px(7).py(1).rounded(4).border_1().border_color(t.border).text_size(10)
            .text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Overwrite: write this tab's text over the file on disk")
            .on_click((_e, cx) => this.overwrite(tab, cx)).child("Overwrite")))
        // A clean tab whose disk text moved is already showing the disk, but a tab that was
        // hidden could not be read: its Reload takes the text now.
        .when(Boolean(tab.stale) && !tab.dirty, (e) => e.child(div().id("ws-reload").px(7).py(1).rounded(4).border_1()
          .border_color(t.ansi3).text_size(10).text_color(t.ansi3).cursor_pointer()
          .tooltip(tab.stale === "gone" ? "This file is gone from disk" : "Reload from disk (⌘⇧R)")
          .on_click((_e, cx) => this.reloadTab(tab, cx)).child(tab.stale === "gone" ? "File is gone" : "Reload")))
        // A Markdown page reads as a page; the press shows the source (editable) instead.
        .when(isMarkdown(tab.path) && !tab.preview && !tab.error, (e) => e.child(div().id("ws-md-mode").px(7).py(1).rounded(4).border_1()
          .border_color(renderedMd(tab) ? t.accent : t.border).text_size(10).cursor_pointer()
          .text_color(renderedMd(tab) ? t.accent : t.muted)
          .tooltip(renderedMd(tab) ? "Showing the rendered page · double-click the page for the Markdown source" : "Showing the Markdown source · click for the rendered page")
          .on_click((_e, cx) => { tab.rendered = !renderedMd(tab); cx.notify(); })
          .child(renderedMd(tab) ? "Preview" : "Source")))
        .when(!tab.preview && !tab.error && !renderedMd(tab), (e) => e.child(div().id("ws-wrap").px(7).py(1).rounded(4).border_1()
          .border_color(this.softWrap ? t.accent : t.border).text_size(10).cursor_pointer()
          .text_color(this.softWrap ? t.accent : t.muted)
          .hover((s) => s.bg(t.hover).text_color(this.softWrap ? t.accent : t.foreground))
          .tooltip(this.softWrap ? "Word wrap: on · click for horizontal scroll" : "Word wrap: off · click to wrap long lines")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.toggleSoftWrap(cx); })
          .child("Wrap")))
        .child(div().id("ws-save").px(7).py(1).rounded(4).border_1().border_color(tab.dirty ? t.accent : t.border).text_size(10)
          .text_color(tab.dirty ? t.accent : t.dim).cursor_pointer().tooltip(tab.dirty ? "Save (⌘S)" : "Saved · Reload reads the disk again (⌘⇧R)")
          .on_click((_e, cx) => tab.dirty ? this.write(tab, cx) : this.reloadTab(tab, cx))
          .child(tab.readonly ? (tab.reading ? "Reading…" : "Reload") : tab.dirty ? "Save" : "Saved")));
  }

  mdToolbar(tab, t, cx) {
    if (tab.readonly) return null;
    const item = (id, label, tip, fn) => div().id(id).px(6).py(1).rounded(4).text_size(10.5)
      .text_color(t.muted).cursor_pointer().tooltip(tip)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => fn(cx))
      .child(label);
    const sel = tab?.state ? tab.state.selected_range() : null;
    const altHit = this.mdAltHeld && tab?.state && sel ? parseMarkdownLinkAt(tab.state.value() ?? "", sel.start) : null;
    return h_flex().id("ws-md-bar").h(26).flex_none().px(8).gap(4).items_center()
      .bg(t.chrome).border_b(1).border_color(t.border)
      .child(item("ws-md-bold", "B", "Bold (**text**)", (cx) => this.runMarkdownFormat((txt, r) => toggleMarkdownWrap(txt, r, "**"), cx)))
      .child(item("ws-md-italic", "I", "Italic (*text*)", (cx) => this.runMarkdownFormat((txt, r) => toggleMarkdownWrap(txt, r, "*"), cx)))
      .child(item("ws-md-strike", "S", "Strikethrough (~~text~~)", (cx) => this.runMarkdownFormat((txt, r) => toggleMarkdownWrap(txt, r, "~~"), cx)))
      .child(item("ws-md-code", "</>", "Inline Code (`code`)", (cx) => this.runMarkdownFormat((txt, r) => toggleMarkdownWrap(txt, r, "`"), cx)))
      .child(item("ws-md-link", "Link", "Insert Link ([text](url))", (cx) => this.runMarkdownFormat((txt, r) => insertMarkdownLink(txt, r), cx)))
      .child(item("ws-md-task", "☑ Task", "Toggle Task Checkbox (⌥C)", (cx) => this.runMarkdownFormat((txt, r) => toggleTaskCheckbox(txt, r), cx)))
      .child(div().w(1).h(12).bg(t.border).mx(2))
      .child(item("ws-md-follow", "Follow Link", "Follow Link / Jump to File at Cursor (F12 / ⌥Click)", (cx) => this.followLinkAtCursor(cx))
        .when(this.mdAltHeld, (el) => el.bg(t.selected).text_color(t.accent)))
      .child(div().flex_1())
      .when(this.mdAltHeld, (el) => el.child(div().px(6).py(1).rounded(4).bg(t.selected).text_size(10).text_color(t.accent).max_w(260).truncate()
        .child(altHit ? `⌥ Click → ${altHit.target}` : "⌥ Click link to jump")))
      .when(!this.mdAltHeld, (el) => el.child(div().text_size(10).text_color(t.dim).child("Alt+Click: jump · Enter: auto-list · ⌘⇧V: preview")));
  }

  goToolbar(tab, t) {
    if (tab.on || !isGoPath(tab.path)) return null;
    const info = this.goToolchains.get(tab.path);
    const hasBack = this.goNavHistory.length > 0;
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
      .child(item("ws-go-back", "← Back", "Back to previous location (⌃⇧X)", !hasBack, (cx) => this.goBackInHistory(cx)))
      .child(div().w(1).h(12).bg(t.border).mx(2))
      .child(item("ws-go-def", this.goBusy ? "Jumping…" : "Go to Def", "Go to Definition at cursor (F12 / ⌘Click)", this.goBusy, (cx) => this.goToDefinitionAtCursor(cx)))
      .child(div().flex_1())
      .child(div().text_size(10).text_color(info?.status === "error" ? t.ansi1 : t.dim).max_w(320).truncate().child(verLabel));
  }

  isConflictedPath(absPath) {
    if (!absPath || !this.root || !Array.isArray(this.changes)) return null;
    const rel = relativeTo(this.root, absPath);
    return this.changes.find((f) => (f.status === "U" || f.indexStatus === "U" || f.worktreeStatus === "U") && f.path === rel) ?? null;
  }

  jumpToConflict(tab, conflict, cx) {
    if (!tab?.state || !conflict) return;
    tab.state.set_selected_range({ start: conflict.startOffset, end: conflict.endOffset });
    tab.state.focus();
    cx.notify();
  }

  applyConflictChoice(tab, conflict, choice, cx) {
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

  applyAllConflicts(tab, choice, cx) {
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

  saveAndStageConflict(tab, cx) {
    const entry = this.isConflictedPath(tab?.path);
    if (!tab || !entry || !this.root || tab.readonly || !tab.state) return;
    const rel = entry.path;
    const on = this.repoPlace().on ?? null;
    const root = this.root;
    this.busy = `Staging ${nameOf(tab.path)}…`;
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
        this.note = null;
        this.refreshAll(cx);
      } catch (e) {
        this.note = String(e?.message ?? e);
      } finally {
        this.busy = "";
        cx.notify();
      }
    });
    cx.notify();
  }

  conflictBar(tab, t, cx) {
    if (!tab?.state || tab.readonly) return null;
    const text = tab.state.value() ?? "";
    const conflicts = parseConflicts(text);
    const entry = this.isConflictedPath(tab.path);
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
          .on_click((_e, cx) => this.saveAndStageConflict(tab, cx))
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
        .child(btn("ws-conflict-prev", "↑", "Previous conflict", (cx) => this.jumpToConflict(tab, conflicts[(idx - 1 + conflicts.length) % conflicts.length], cx)))
        .child(btn("ws-conflict-next", "↓", "Next conflict", (cx) => this.jumpToConflict(tab, conflicts[(idx + 1) % conflicts.length], cx))))
      .when(conflicts.length === 1, (el) => el
        .child(btn("ws-conflict-jump", "Jump", "Jump to conflict", (cx) => this.jumpToConflict(tab, active, cx))))
      .child(div().w(1).h(12).bg(t.border).mx(1))
      .child(btn("ws-conflict-ours", "Current", `Accept Current (${active.oursLabel || "HEAD"})`, (cx) => this.applyConflictChoice(tab, active, "ours", cx), true))
      .child(btn("ws-conflict-theirs", "Incoming", `Accept Incoming (${active.theirsLabel || "incoming"})`, (cx) => this.applyConflictChoice(tab, active, "theirs", cx)))
      .child(btn("ws-conflict-both", "Both", "Accept Both Changes", (cx) => this.applyConflictChoice(tab, active, "both", cx)))
      .child(div().flex_1())
      .when(conflicts.length > 1, (el) => el
        .child(btn("ws-conflict-all-ours", "All Current", "Accept Current for all conflicts", (cx) => this.applyAllConflicts(tab, "ours", cx)))
        .child(btn("ws-conflict-all-theirs", "All Incoming", "Accept Incoming for all conflicts", (cx) => this.applyAllConflicts(tab, "theirs", cx))));
  }

  fileBody(tab, t, size, mono, cx) {
    if (tab.error) return div().p(14).text_size(12).text_color(t.ansi1).child(tab.error);
    if (tab.preview === "image") return v_flex().flex_1().min_h(0).items_center().justify_center().gap(8)
      .child(div().text_size(11.5).text_color(t.dim).child("Images open in the terminal; this is the path:"))
      .child(div().font_family(mono).text_size(11.5).text_color(t.muted).child(tab.path));
    if (tab.preview === "binary") return div().p(14).text_size(12).text_color(t.dim).child("This is a binary file, so there's no text to show.");
    if (!tab.state) return div().p(14).text_size(12).text_color(t.dim).child("Reading the file…");
    // A rendered page reads at the prose size, not at the code size the editor uses.
    if (renderedMd(tab)) {
      const mdText = linkifyMarkdownBareUrls(String(tab.state.value() ?? ""));
      let tv = TextView.markdown(`ws-md-${tab.key}`, mdText).selectable(true).scrollable(false).text_size(13.5)
        .on_link_click((url, cx) => this.followMarkdownLink(tab, url, cx))
        .on_selection_change((sel, cx) => {
          const next = sel?.text && !sel.text.includes("\n") && sel.text.trim() ? sel.text : null;
          if (tab.mdSelText !== next) { tab.mdSelText = next; cx.notify(); }
        });
      if (tab.mdSelText) {
        const hlBg = t.accent + "2e";
        for (const m of search.findAll(mdText, tab.mdSelText, { case: true })) {
          tv = tv.highlight_range(m.start, m.end, hlBg);
        }
      }
      return div().id("ws-md").flex_1().min_w(0).min_h(0).overflow_y_scrollbar().px(18).py(14)
        // A double-click on the page is the press a reader reaches for: show the source, which
        // is the editor, so the page can be changed where it is read.
        .on_mouse_down("left", (e, cx) => {
          if (!this.findOpen) this.handle.focus();
          if (e.click_count >= 2 && renderedMd(tab)) { tab.rendered = false; cx.notify(); }
        })
        .child(tv);
    }
    let ed = div().id("ws-md-editor-wrap").flex_1().min_w(0).min_h(0).relative().overflow_hidden().p(4)
      .key_context("acFileEditor")
      .when(isMarkdown(tab.path) && this.mdAltHeld, (el) => el.cursor_pointer())
      .on_size_change((box) => { this.mdEditorBox = box; })
      .on_action("ac_workspace_escape", (_e, cx) => this.dismissGoHover(cx))
      .on_mouse_up("left", (e, cx) => {
        const jumpMod = (e.modifiers?.alt && !e.modifiers?.platform && !e.modifiers?.control)
          || (e.modifiers?.platform && !e.modifiers?.alt && !e.modifiers?.control && !e.modifiers?.shift);
        if (!jumpMod && e.local_position) {
          this.goClickPos = { x: e.local_position.x, y: e.local_position.y };
        }
        if ((isMarkdown(tab.path) || (!tab.on && isGoPath(tab.path))) && jumpMod) {
          this.mdAltHandledAt = Date.now();
          cx.timer.after(10, (cx) => this.followLinkAtCursor(cx, { silent: true }));
        }
      })
      .child(Editor.new(tab.state).font_family(editorFontFamily()).text_size(size).size_full())
      .when(Boolean(this.goHoverCard) && tab.path === this.goHoverCard?.path, (el) => el.child(this.goHoverCardView(t, cx)));
    for (const op of EMACS_OPS) {
      ed = ed.on_action(`ac_workspace_emacs_${op}`, (_e, cx) => this.runEmacsAction(op, cx));
    }
    const cBar = this.conflictBar(tab, t, cx);
    if (isMarkdown(tab.path)) {
      const bar = this.mdToolbar(tab, t);
      return v_flex().flex_1().min_w(0).min_h(0)
        .when(Boolean(cBar), (e) => e.child(cBar))
        .when(Boolean(bar), (e) => e.child(bar))
        .child(ed);
    }
    const goBar = this.goToolbar(tab, t);
    if (cBar || goBar) {
      return v_flex().flex_1().min_w(0).min_h(0)
        .when(Boolean(cBar), (e) => e.child(cBar))
        .when(Boolean(goBar), (e) => e.child(goBar))
        .child(ed);
    }
    return ed;
  }

  // The editor's own width in layout units, for a side-by-side diff to halve.
  measureEditor(box, cx) {
    const width = box.width / zoomOf();
    if (Math.abs((this.editorWidth ?? 0) - width) > 1) { this.editorWidth = width; cx.notify(); }
  }

  editorPane(t, size, mono, cx) {
    const tab = this.tab(), shown = this.tabs;
    if (!shown.length) {
      return v_flex().flex_1().h_full().min_w(0).min_h(0).items_center().justify_center().gap(8).px(24)
        .child(svg(ICON("file")).size(26).text_color(t.dim))
        .child(div().text_size(12).text_color(t.muted).child("Open a file from Files, or a diff from Source control."));
    }
    // min_w(0): without it a strip of tabs holds the whole page as wide as its content, and a
    // scrolling child may never be narrower than that.
    // Pinned tabs lead, in the order they were pinned; the rest keep the order they were
    // opened (store.js's tabOrder).
    const ordered = tabOrder(shown);
    const tabBar = h_flex().id("ws-tabs").h(33).flex_none().min_w(0).items_stretch().bg(t.chrome).border_b(1).border_color(t.border).overflow_x_scrollbar()
      .children(ordered.flatMap((x, i) => {
        const on = x.key === this.active, parts = x.path.split("/"), name = parts.pop();
        const pinned = typeof x.pinned === "number";
        const row = h_flex().id(`ws-tab-${x.key}`).flex_none().max_w(200).h_full().px(9).gap(6).items_center().cursor_pointer()
          .bg(on ? t.background : t.chrome).when(on, (e) => e.border_t(1).border_color(t.accent))
          .border_r(1).border_color(t.border).text_size(11.5).text_color(on ? t.foreground : t.muted)
          .hover((s) => s.bg(on ? t.background : t.hover))
          .on_click((_e, cx) => this.pickTab(x.key, cx))
          // The tab's own menu: Pin / Unpin, Close, Close Others.
          .on_mouse_down("right", (_e, cx) => {
            cx.stop_propagation();
            openOverlay({ mod: "ac-workspace", kind: "popup", at: "pointer", width: 190,
              height: 10 + tabMenuItems(x).reduce((n, it) => n + (it.sep ? 9 : 30), 0),
              props: { role: "tab-menu", id: x.key, tab: { pinned: x.pinned }, space: spaceId() } });
          })
          .when(pinned, (e) => e.child(svg(ICON("pin")).size(10).flex_none().text_color(t.accent)))
          .child(svg(ICON(x.kind === "diff" ? "branch" : "file")).size(11).flex_none().text_color(x.kind === "diff" ? t.ansi2 : t.dim))
          .child(div().flex_1().min_w(0).truncate().tooltip(x.path).child(name))
          .when(Boolean(x.dirty), (e) => e.child(div().size(6).rounded(3).bg(t.accent)))
          // A pinned tab has no ×: pinning is how it is kept (VS Code's), and its menu closes it.
          .when(!pinned, (e) => e.child(div().id(`ws-tab-close-${x.key}`).w(14).h(14).flex_none().flex().items_center().justify_center().rounded(3)
            .text_size(11).text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { cx.stop_propagation(); this.maybeClose(x.key, cx); }).child("×")));
        // A hairline between the pinned tabs and the rest, when there are both.
        const afterPins = pinned && !(typeof ordered[i + 1]?.pinned === "number");
        return afterPins ? [row, div().id("ws-tabs-divider").w(1).h(18).flex_none().mx(3).bg(t.border)] : [row];
      }));
    const body = !tab ? div().flex_1().min_h(0)
      : tab.kind === "diff" ? this.diffBody(tab, t, size, mono, cx) : this.fileBody(tab, t, size, mono, cx);
    // The editor column is the positioning context so the find widget can float over its
    // top-right corner. `body` stays a direct flex child (flex_1 fills the rest); wrapping
    // it would collapse the editor to a fraction of the height.
    return v_flex().id("ws-editor").flex_1().h_full().min_w(0).min_h(0).relative()
      .key_context("acEditor")
      .on_action("ac_workspace_find", (_e, cx) => this.openFind(cx))
      .child(tabBar)
      .when(Boolean(tab), (e) => e.child(this.diffHeader(tab, t, cx)))
      .child(body)
      .when(this.findOpen && Boolean(tab), (e) => e.child(this.findBar(t, cx, 69)));
  }

  goHoverCardView(t, cx) {
    const card = this.goHoverCard;
    if (!card) return null;
    const z = zoomOf();
    const box = this.mdEditorBox;
    const edW = box?.width ? box.width / z : 900;
    const edH = box?.height ? box.height / z : 600;
    const maxW = Math.min(440, Math.max(240, edW - 24));
    const cardMaxH = 190;
    // Estimate compact width from longest line so short hovers stay tight like VS Code.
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
        this.goHoverHovered = hovered;
        this.goHoverLeaveAt = hovered ? 0 : Date.now();
      })
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().px(10).py(6).children(children));
  }

  // ---- the whole thing

  // A hairline between two columns or two sections, dragged: `axis` is the way it moves (a
  // vertical line drags sideways, a horizontal one up and down). Both are reported to the
  // window, so a drag that leaves the line keeps following the pointer.
  divider(id, axis, onDrag, t, opts = {}) {
    const dragging = () => this.dragging === id;
    const base = () => opts.base !== undefined
      ? (typeof opts.base === "function" ? opts.base() : opts.base)
      : (axis === "x" ? this.sidebar : (this.historyHeight ?? 0));
    const hit = (el) => el.id(id).cursor_col_resize()
      .when(axis === "y", (e) => e.cursor_row_resize())
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.dragging = id;
        // Where the line is now, so the drag measures from the press and not from each frame.
        this.drag = { id, axis, from: axis === "x" ? e.position.x : e.position.y, base: base() };
        if (e.click_count >= 2 && opts.reset) opts.reset(cx);
        cx.notify();
      })
      .on_window_mouse_move((e, cx) => {
        const d = this.drag;
        if (!d || d.id !== id) return;
        if (e.pressed_button !== "left") { this.dragging = null; this.drag = null; cx.notify(); return; }
        onDrag(axis === "x" ? e.position.x - d.from : e.position.y - d.from, cx);
      })
      .on_window_mouse_up("left", (_e, cx) => { this.dragging = null; this.drag = null; this.keep(); cx.notify(); });
    if (opts.at === undefined) {
      return hit(div().flex_none()
        .when(axis === "y", (e) => e.h(SPLIT + 1).w_full())
        .when(axis === "x", (e) => e.w(SPLIT + 1).h_full())
        .bg(dragging() ? t.accent : t.border).hover((s) => s.bg(t.accent)));
    }
    // A line over a diff floats above the rows: a 9px grab area, a thin hairline at its centre.
    return hit(div().absolute().top(0).bottom(0).left(opts.at - 4).w(9).flex().justify_center())
      .child(div().w(SPLIT).h_full().bg(dragging() ? t.accent : t.border).hover((s) => s.bg(t.accent)));
  }

  syncMdAlt(modifiers, cx) {
    const next = Boolean(modifiers?.alt && !modifiers?.platform && !modifiers?.control && !modifiers?.shift);
    if (next === this.mdAltHeld) return;
    this.mdAltHeld = next;
    const tab = this.tab();
    if (tab && tab.kind === "file" && isMarkdown(tab.path) && !renderedMd(tab)) cx.notify();
  }

  render(cx) {
    const t = theme(), size = settings().font_size ?? 14, mono = settings().font_family ?? "JetBrains Mono";
    this.placeState(cx);
    const sidebarW = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, this.sidebar));
    // The sidebar's own height, for the sections that take a share of it.
    const body = this.view === "files" ? this.fileTree(t, cx)
      : this.view === "search" ? this.searchView(t, cx)
      : this.view === "services" ? this.services.render(cx)
      : this.changesView(t, cx);
    return h_flex().id("ws").size_full().min_w(0).min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground)
      .track_focus(this.view === "search" ? this.searchHandle : this.handle)
      .on_modifiers_changed((e, cx) => this.syncMdAlt(e.modifiers, cx))
      .on_window_mouse_up("left", (e, cx) => {
        this.diffDrag = null;
        this.syncMdAlt(e.modifiers, cx);
        const jumpMod = (e.modifiers?.alt && !e.modifiers?.platform && !e.modifiers?.control)
          || (e.modifiers?.platform && !e.modifiers?.alt && !e.modifiers?.control && !e.modifiers?.shift);
        if (jumpMod && Date.now() - (this.mdAltHandledAt ?? 0) > 80) {
          const tab = this.tab(), box = this.mdEditorBox, pos = e.position;
          if (tab && tab.kind === "file" && isMarkdown(tab.path) && !renderedMd(tab) && tab.state && box && pos) {
            const z = zoomOf();
            const inRaw = pos.x >= box.x && pos.x <= box.x + box.width && pos.y >= box.y && pos.y <= box.y + box.height;
            const inScaled = pos.x * z >= box.x && pos.x * z <= box.x + box.width && pos.y * z >= box.y && pos.y * z <= box.y + box.height;
            if (inRaw || inScaled) cx.timer.after(10, (cx) => this.followLinkAtCursor(cx, { silent: true }));
          }
        }
      })
      // Esc closes the file's find widget even when the keyboard drifted back to the editor
      // (the widget's own handler stops propagation when it has focus, so no double close).
      .on_key_down((e, cx) => {
        if (this.findOpen && e.keystroke === "escape") { this.closeFind(cx); cx.stop_propagation(); }
        else if ((e.keystroke === "cmd-c" || e.keystroke === "ctrl-c") && this.copyDiffSelection(cx)) { cx.stop_propagation(); }
        else if ((e.keystroke === "cmd-a" || e.keystroke === "ctrl-a") && this.selectAllDiff(cx)) { cx.stop_propagation(); }
      })
      // Each column says its own size: the sidebar keeps the width it was dragged to, and the
      // editor takes what is left (min_w(0)), or a strip of tabs would hold the page wider.
      .child(v_flex().w(sidebarW).h_full().flex_none().flex_shrink_0().min_w(sidebarW).overflow_hidden()
        .on_size_change((box, cx) => {
          const h = box.height / zoomOf();
          if (Math.abs((this.columnHeight ?? 0) - h) > 1) { this.columnHeight = h; cx.notify(); }
        }).child(body))
      // The line between them: drag it to give the tree or the graph more room.
      .child(this.divider("ws-split-side", "x", (dx, cx) => {
        const width = Math.round(Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, (this.drag?.base ?? sidebarW) + dx / zoomOf())));
        if (width !== this.sidebar) { this.sidebar = width; cx.notify(); }
      }, t))
      .child(div().flex_1().h_full().min_w(0)
        .on_size_change((box, cx) => this.measureEditor(box, cx))
        .child(this.editorPane(t, size, mono, cx)));
  }
}

// One mod, two roles: the workspace itself, and the graph's own overlays (its menus, the
// dialogs its actions ask, its update window and settings) opened with props { role }.
// The copy that draws the workspace keeps the graph's hooks and the commit, diff and pick
// callbacks the vendored column reaches back through.
export default class WorkspaceMod extends View {
  // `_props`: the first argument shadows the `props()` import, so it is left unread.
  init(_props, cx) {
    const role = props()?.role;
    // The Files view's own overlays: the name dialog and the row's right-click menu.
    if (role === "file-name") { this.role = new FileName(); this.role.init(cx); return; }
    if (role === "file-menu") { this.role = new FileMenu(); this.role.init(cx); return; }
    if (role === "tab-menu") { this.role = new TabMenu(); this.role.init(cx); return; }
    // The graph's own overlays (its menus, the dialogs its actions ask, its update window and
    // its settings).
    if (role) { this.role = new GraphRole(); this.role.init(_props, cx); return; }
    this.workspace = new Workspace();
    this.workspace.init(_props, cx);
  }

  // A render that throws used to leave Herdr's red "could not be re-rendered" banner with no
  // way to learn what broke: Herdr keeps only the message, and the throw never reached a log.
  // This writes the failure where it can be read afterwards — shared state as
  // `ac-workspace.error`, and the last line of `<appHome>/ac-workspace-error.log` — then draws
  // the panel's place with the message and stack, so the next one names its own line.
  // Reach the record without touching the window:
  //   herdr-app do mod.open --name ac-workspace  (the panel shows it), or
  //   python3 -c 'import json;print(json.load(open("shared.json"))["ac-workspace.error"])',
  syncMdAlt(modifiers, cx) {
    const next = Boolean(modifiers?.alt && !modifiers?.platform && !modifiers?.control && !modifiers?.shift);
    if (next === this.mdAltHeld) return;
    this.mdAltHeld = next;
    const tab = this.tab();
    if (tab && tab.kind === "file" && isMarkdown(tab.path) && !renderedMd(tab)) cx.notify();
  }

  render(cx) {
    if (this.role) return this.role.render(cx);
    try { return this.workspace.render(cx); }
    catch (e) {
      const stack = String(e?.stack ?? e);
      const record = { at: new Date().toISOString(), message: String(e?.message ?? e), stack };
      if (!checking()) {
        try { setShared("ac-workspace.error", record); } catch {}
        // A file too: shared state is easy to overwrite, a log's last line is not.
        try { writeTextFile(`${appHome()}/ac-workspace-error.log`, `${record.at}\n${record.message}\n${stack}\n`, null).catch(() => {}); } catch {}
      }
      return v_flex().size_full().p(12).gap(8).bg(theme().background).text_color(theme().foreground)
        .child(div().text_size(12.5).font_semibold().text_color(theme().ansi1).child("ac-workspace could not render"))
        .child(div().text_size(12).child(record.message))
        .child(div().flex_1().min_h(0).overflow_y_scrollbar()
          .child(TextView.markdown("ac-workspace-error", "```\n" + stack + "\n```").selectable(true).scrollable(false).text_size(11)))
        .child(div().text_size(10.5).text_color(theme().dim)
          .child(`Also in shared state as ac-workspace.error, and appended to ${appHome()}/ac-workspace-error.log`));
    }
  }

  async close(cx) {
    if (this.role) return;
    // The hooks point at this copy: drop them, then let go of every editor it kept.
    if (graphHooks.state === this.workspace) graphHooks.state = null;
    graphHooks.onDiff = graphHooks.onOpenFile = graphHooks.showChanges = null;
    this.workspace.graph.dismissHover();
    this.workspace.keep();
    for (const tab of this.workspace.tabs) this.workspace.closeState(tab);
    // Its folder watches go with it: clearing the map is enough, since each loop stops as soon
    // as it no longer owns its folder. The next copy starts its own from the restored tabs.
    this.workspace.fileWatches?.clear();
  }
}