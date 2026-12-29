// One editor for the tab's repository, as VS Code lays one out: a bar of views (files, and one
// source control that holds the commit box, the changed files and the history) beside one
// editor that keeps every file and every diff it was given, each in its own tab. The history
// is the vendored git-graph column in graph/, whose pressed commit spreads its files out under it.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Editor, EditorState, TextView, Scrollbar, ScrollHandle, VirtualListScrollHandle, v_virtual_list } from "gpui-base";
import { exec, readTextFile, writeTextFile, watchFolder, theme, settings, notify, run, focused, nextCommand, checking, props, shared, setShared, openOverlay, spaces, appHome, home } from "herdr";
import { location, placeKey, shouldReloadTab, shouldReloadDiffTab, shouldCloseDiffTab, changedPaths, gitError, needsEditor, emacsEdit, familyOf, isMarkdownPath, markdownRow, tokenize } from "./model.js";
import { markdownEnterEdit, parseMarkdownOutline, parseMarkdownLinkAt, resolveMarkdownTarget, linkifyMarkdownBareUrls } from "./markdown.js";
import { isGoPath, offsetToLineCol, lineColToOffset, warmupGopls, goDefinition, goImplementation, goReferences, goHover } from "./gopls.js";
import { STORE, readBuckets, loadBucket, saveBucket, tabOrder, nextPinPlace } from "./store.js";
import * as git from "./git.js";
import { syncOf, ignoredRepositoriesFromSettings, isRepoIgnored } from "./graph/repos.js";
import { listFolder, joinPath, nameOf, dirOf, ancestorsOf, relativeTo } from "./tree.js";
import { FileName, FileMenu, TabMenu, tabMenuItems, EditorMenu, editorMenuItems, ChangeMenu, menuHeight } from "./file-overlays.js";
import { RepoPicker } from "./repo-picker.js";
import { removeEntry } from "./file-actions.js";
import { Graph, graphHooks, KEYS } from "./graph/graph.js";
import { executeAction } from "./graph/execute.js";
import { silentValues } from "./graph/act.js";
import * as search from "./search.js";
import { diffSplitEnabled, copyDiffSelection, selectAllDiff, diffBody, vscodeSyntaxPalette, DIFF_SPLIT_MIN_WIDTH, codeSpans, DIFF_ROW } from "./diff-view.js";
import { isImagePath, extOf, clearImageCache, uncacheImage, uncacheTabImages, cacheDiskImage, loadDiffImages } from "./image-cache.js";
import { changesView, commit, stageEntries, unstageEntries, discardEntries, confirmDiscardEntries, openWorktreeDiff, ignoreEntries, syncRepository } from "./changes-view.js";
import { fileTree } from "./file-tree-view.js";
import { searchView, findBar } from "./search-view.js";
import { mdToolbar, goToolbar, conflictBar, goHoverCardView, goRefsPanelView } from "./editor-bars.js";
import { parseConflicts } from "./conflicts.js";
import { Services } from "./services.js";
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
const SIDEBAR = 268, SIDEBAR_MIN = 140, SIDEBAR_MAX = 640, SPLIT = 1, TREE_ROW = 23, MAX_TEXT = 800000;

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
// A Markdown tab opens as a rendered page, with the source a press away. A tab saved before
// this existed has no `rendered` yet, so it reads the extension until it is toggled.
const isMarkdown = (path) => ["md", "markdown", "mdx"].includes(extOf(path));
const renderedMd = (tab) => isMarkdown(tab?.path) && tab.rendered !== false;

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
    this.repos = []; this.repoStatus = {}; this.repoRemotes = {}; this.scanning = false;
    // The rows' own auto-refresh: one timer and one <repo>/.git watch per scan.
    this.rowsWatched = new Set(); this.rowWatchHandles = new Map(); this.readingRows = false;
    this.pendingRowPaths = new Set(); this.pendingRowAll = false;
    this.watchDirtyRepos = new Set(); this.watchRowSeq = 0;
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
    this.findScroll = VirtualListScrollHandle.new();
    this.treeScroll = ScrollHandle.new();
    this.pendingScroll = null;
    this.findLinesCache = null;
    this.findPendingScroll = null;
    this.findHShift = 0;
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
    this.fetchRun = 0;
    this.fetchingRepos = false;
    this.lastFetchAt = 0;
    this.autoPulling = new Set();
    this.autoPullCooldown = new Map();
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
    this.findOpen = false; this.findMatches = []; this.findAt = 0; this.findAnchorOffset = 0;
    this.emacsGoalCol = null; this.emacsLastPos = null; this.emacsKillRing = "";
    this.goNavHistory = [];
    this.goToolchains = new Map();
    this.goBusy = false;
    this.goImplBusy = false;
    this.goRefsBusy = false;
    this.goRefsPanel = null;
    this.goRefsHeight = 220;
    this.goHoverCard = null;
    this.goHoverBusy = false;
    this.goCursorTrack = null;
    this.goClickPos = null;
    this.goHoverHovered = false;
    this.goHoverLeaveAt = 0;
    cx.timer.every(100, (cx) => this.pollGoHover(cx));
    clearImageCache();
    bindEditorKeys(cx);
    this.commitInput = InputState.new({ placeholder: "Message (⌘Enter commits what is staged)" });
    this.commitHistory = { index: -1, draft: "", root: null, applied: null };
    this.commitInputProgrammatic = false;
    this.commitInput.on("submit", (_e, cx) => commit(this, cx));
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
    // them. 15 s, paused while the window is in the background or not viewing Changes.
    cx.timer.every(15000, (cx) => {
      if (!this.scannedKey || this.view !== "changes") return;
      if (typeof window !== "undefined" && window.is_window_active && !window.is_window_active()) return;
      this.triggerRepoRows(cx);
    });
    // Periodically fetch remotes in the background so clean behind repos can auto-pull.
    cx.timer.every(60000, (cx) => {
      if (!this.scannedKey || this.fetchingRepos || this.busy) return;
      if (Date.now() - this.lastFetchAt < 60000) return;
      this.fetchRepoRemotes(cx, this.scannedKey);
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
        else if (what === "commit") commit(this, cx);
        else if (what === "git-pull") this.gitSyncCommand("pull", cx);
        else if (what === "git-push") this.gitSyncCommand("push", cx);
        else if (what === "git-pull-all") this.gitSyncAllCommand("pull", cx);
        else if (what === "git-push-all") this.gitSyncAllCommand("push", cx);
        else if (what === "switch-repo") this.openRepoPicker(cx);
        else if (what === "pick-repo") { try { this.pickRepo(JSON.parse(arg), cx); } catch {} }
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
        else if (what === "go-impl") this.goToImplementationAtCursor(cx);
        else if (what === "go-refs") this.findReferencesAtCursor(cx);
        else if (what === "go-refs-close") this.dismissGoRefs(cx);
        else if (what === "go-back") this.goBackInHistory(cx);
        else if (what === "md-outline") {
          this.view = "files";
          this.folds = { ...(this.folds ?? {}), outline: this.folds?.outline === false };
          this.keep();
          cx.notify();
        }
        else if (what === "open") {
          if (arg) {
            let path = arg, jump = null;
            if (arg.startsWith("{")) {
              try {
                const v = JSON.parse(arg);
                if (v?.path) {
                  path = v.path;
                  if (v.line) jump = { line: v.line, ...(v.column ? { col: v.column } : {}) };
                }
              } catch {}
            }
            if (this.view === "search" || this.view === "services") this.show("files", cx);
            this.openFile(path, cx, this.place().on, jump);
          }
        }
        // A file under a commit in the history, opened as a diff tab in the editor.
        else if (what === "diff") { try { this.openDiff(JSON.parse(arg), cx); } catch { /* a malformed press */ } }
        else if (what === "fileevent") { try { this.fileEvent(JSON.parse(arg), cx); } catch { /* a malformed press */ } }
        else if (what === "filedelete") { try { this.deleteEntry(JSON.parse(arg), cx); } catch { /* a malformed press */ } }
        else if (what === "git-file") {
          try {
            const v = JSON.parse(arg);
            const entries = v.entries ?? (v.file ? [{ ...v.file, side: v.file.side ?? "worktree" }] : []);
            if (v.action === "stage") stageEntries(this, entries, cx);
            else if (v.action === "unstage") unstageEntries(this, entries, cx);
            else if (v.action === "discard-confirmed") discardEntries(this, entries, cx);
            else if (v.action === "discard") confirmDiscardEntries(entries);
            else if (v.action === "ignore") ignoreEntries(this, entries, cx);
            else if (v.action === "open-file" && entries[0]?.path) this.openRepoFile(this.root, entries[0].path, cx, this.repoPlace().on ?? null, { conflict: entries[0].side === "conflict" });
            else if (v.action === "open-diff" && entries[0]?.path) openWorktreeDiff(this, entries[0], cx);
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

  openRepoPicker(_cx) {
    const p = this.place();
    openOverlay({
      mod: "ac-workspace",
      kind: "popup",
      at: "top",
      offset: 48,
      width: 480,
      height: 340,
      props: {
        role: "repo-picker",
        space: this.space,
        repos: this.repos ?? [],
        repoStatus: this.repoStatus ?? {},
        current: this.picked?.cwd ?? this.root,
        picked: Boolean(this.picked),
        cwd: p.cwd,
        on: p.on ?? null,
      },
    });
  }

    gitSyncCommand(kind, cx) {
    if (this.busy) {
      notify({ title: "Git is busy", body: "Wait for the current Git operation to finish.", level: "warning", timeout: 2500 });
      return;
    }
    cx.spawn(async (cx) => {
      const p = this.repoPlace();
      let path = this.root;
      if (!path && p?.cwd) {
        const repo = await git.repository(p.cwd, p.on);
        path = repo?.root ?? null;
      }
      if (!path) {
        notify({ title: "Not a git repository", body: p?.cwd || "Focus a terminal in a repository first.", level: "warning", timeout: 3000 });
        return;
      }
      const repoOn = (this.repos ?? []).find((r) => r.path === path)?.on;
      const on = repoOn !== undefined ? repoOn : p?.on ?? null;
      let st = this.repoStatus?.[path];
      if (!st || st.error) {
        const rows = await git.readRepositoryRows([path], on, { remotesByPath: this.repoRemotes });
        st = rows?.[path];
      }
      if (!st || st.error) {
        notify({ title: "Couldn't check repository", body: st?.error || "Failed to read repository status.", level: "error" });
        return;
      }
      if (st.detached) {
        notify({ title: "Detached HEAD", body: "Checkout a branch before pulling or pushing.", level: "warning", timeout: 3500 });
        return;
      }
      if (kind === "pull" && (!st.upstream || st.gone)) {
        notify({ title: "No upstream branch", body: st.gone ? "Upstream branch is gone." : `Branch ${st.branch} has no upstream configured.`, level: "warning", timeout: 3500 });
        return;
      }
      if (kind === "push" && !st.remotes?.length) {
        notify({ title: "No remote configured", body: "Add a remote before pushing.", level: "warning", timeout: 3500 });
        return;
      }
      syncRepository(this, path, kind, st, cx);
    });
  }

  gitSyncAllCommand(kind, cx) {
    if (this.busy) {
      notify({ title: "Git is busy", body: "Wait for the current Git operation to finish.", level: "warning", timeout: 2500 });
      return;
    }
    cx.spawn(async () => {
      const p = this.place();
      let repos = this.repos ?? [];
      if (!repos.length && p?.cwd && git.shouldScan(p.cwd, p.on)) {
        repos = await git.scanRepositories(p.cwd, p.on);
      }
      if (!repos.length) {
        notify({ title: "No repositories found", body: p?.cwd || "Focus a terminal in a repository first.", level: "warning", timeout: 3000 });
        return;
      }
      const missing = repos.filter((r) => !this.repoStatus?.[r.path] || this.repoStatus[r.path].error).map((r) => r.path);
      const fresh = {};
      if (missing.length) {
        const buckets = new Map();
        for (const r of repos) {
          if (!missing.includes(r.path)) continue;
          const on = (r.on !== undefined ? r.on : p?.on) ?? null;
          const k = on ?? "";
          if (!buckets.has(k)) buckets.set(k, { on, paths: [] });
          buckets.get(k).paths.push(r.path);
        }
        for (const b of buckets.values()) {
          Object.assign(fresh, await git.readRepositoryRows(b.paths, b.on, { remotesByPath: this.repoRemotes }));
        }
      }
      let okCount = 0, skipped = 0;
      const failures = [];
      for (const r of repos) {
        const st = fresh[r.path] ?? this.repoStatus?.[r.path];
        if (!st || st.error || st.detached || !st.branch) { skipped++; continue; }
        if (kind === "pull" ? (!st.upstream || st.gone) : !st.remotes?.length) { skipped++; continue; }
        const repoOn = r.on !== undefined ? r.on : p?.on ?? null;
        const ctx = { root: r.path, on: repoOn, current: st.branch, head: st.head, upstream: st.upstream ?? null, branches: [st.branch], remotes: st.remotes ?? [] };
        const action = kind === "pull" ? { type: "pull", upstream: st.upstream } : { type: "push", name: st.branch };
        const values = silentValues(action, ctx);
        const res = await executeAction(action, values, ctx, exec);
        if (res.ok) okCount++;
        else failures.push(`${r.name || r.path}: ${res.message}`);
      }
      setShared("git-graph.changed", Date.now());
      const verb = kind === "pull" ? "Pulled" : "Pushed";
      const verbTitle = kind === "pull" ? "Pull All" : "Push All";
      if (failures.length) {
        notify({ title: `${verbTitle}: ${okCount} ok, ${failures.length} failed`, body: failures.slice(0, 4).join("\n"), level: "error" });
      } else if (okCount > 0) {
        notify({ title: `${verb} ${okCount} ${okCount === 1 ? "repository" : "repositories"}`, body: skipped ? `${skipped} skipped` : undefined, level: "success", timeout: 3500 });
      } else {
        notify({ title: `No repositories to ${kind}`, body: skipped ? `${skipped} skipped (no upstream/remote or detached)` : undefined, level: "warning", timeout: 3500 });
      }
    });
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
    this.repos = []; this.repoStatus = {}; this.repoRemotes = {}; this.scannedKey = null; this.repoSkipped = false;
    this.clearRepoWatches();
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
    } else {
      this.poll(cx);
      if (view === "changes" && this.scannedKey) this.triggerRepoRows(cx);
    }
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
      this.repos = []; this.repoStatus = {}; this.repoRemotes = {};
      this.clearRepoWatches();
    }
    return p;
  }

  // Pick a repository from the Source control list (or "Follow folder" to clear it).
  // Changes and History read from here; Files does not. The choice is kept per space.
  pickRepo(picked, cx) {
    this.picked = picked && typeof picked.cwd === "string" ? { cwd: picked.cwd, on: picked.on ?? null } : null;
    this.keep();
    setShared("ac-workspace.picked", { ...(shared("ac-workspace.picked") ?? {}), [this.space]: this.picked });
    // Files keeps its tree: only what Source control reads comes back empty.
    this.root = null; this.changes = []; this.hasHead = false; this.error = null; this.limited = false; this.inProgressOp = null;
    this.selected = null; this.ready = false; this.nextAt = 0;
    this.scannedKey = null; this.repos = []; this.repoStatus = {}; this.repoRemotes = {};
    this.clearRepoWatches();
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
  refreshAll(cx, { fetch = true } = {}) {
    this.repos = []; this.repoStatus = {}; this.repoRemotes = {}; this.scannedKey = null;
    if (fetch) this.autoPullCooldown.clear();
    this.clearRepoWatches();
    this.scanRepos(cx, true, { fetch });
    this.nextAt = 0;
    this.refresh(cx, true);
    this.graph.refresh(cx, true);
    cx.notify();
  }

  // The repository list: the focused folder itself and its Git children, three levels down.
  // Read one status per found repository; rows arrive as each call finishes.
  scanRepos(cx, force = false, { fetch = false } = {}) {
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
        this.repos = repos;
        setShared("ac-workspace.repos", { ...(shared("ac-workspace.repos") ?? {}), [this.space]: repos.map((r) => ({ path: r.path, on: r.on ?? null })) }); this.scannedKey = key; this.repoError = null;
        cx.notify();
        await this.readRepoRows(cx);
        if (this.scannedKey === key) {
          this.watchRepoDirs(cx);
          if (fetch) this.fetchRepoRemotes(cx, key);
        }
      } catch (e) {
        if (this.scanning === key) this.repoError = String(e?.message ?? e);
      } finally {
        if (this.scanning === key) this.scanning = null;
        cx.notify();
      }
    });
  }

  triggerRepoRows(cx, onlyPaths = null) {
    if (!this.scannedKey) return;
    if (Array.isArray(onlyPaths) && onlyPaths.length) {
      for (const path of onlyPaths) this.pendingRowPaths.add(path);
    } else {
      this.pendingRowAll = true;
    }
    if (this.readingRows) return;
    this.readingRows = true;
    cx.spawn(async (cx) => {
      try {
        while (this.pendingRowAll || this.pendingRowPaths.size) {
          const all = this.pendingRowAll;
          const batch = all ? null : [...this.pendingRowPaths];
          this.pendingRowAll = false;
          this.pendingRowPaths.clear();
          await this.readRepoRows(cx, batch);
        }
      } finally {
        this.readingRows = false;
      }
    });
  }

  // Every row's status, one `git status` each, on the machine its folder is on. Kept in one
  // place so the scan, the timer and the .git watchers all read the same way.
  async readRepoRows(cx, onlyPaths = null) {
    const p = this.place(), allRepos = this.repos ?? [], key = placeKey(p);
    const wanted = onlyPaths ? new Set(onlyPaths) : null;
    const repos = wanted ? allRepos.filter((r) => wanted.has(r.path)) : allRepos;
    if (!repos.length) return;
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
      Object.assign(statuses, await git.readRepositoryRows(bucket.paths, bucket.on, { remotesByPath: this.repoRemotes }));
    }
    if (placeKey(this.place()) !== key) return;
    for (const [path, st] of Object.entries(statuses)) {
      if (!st.error && Array.isArray(st.remotes)) this.repoRemotes[path] = st.remotes;
    }
    this.repoStatus = wanted ? { ...this.repoStatus, ...statuses } : statuses;
    cx.notify();
    if (this.scannedKey === key) this.autoPullRepos(cx, key);
  }

  // Auto-pull clean, non-diverged repositories that are behind their upstream.
  autoPullRepos(cx, key) {
    if (this.busy || !this.scannedKey || placeKey(this.place()) !== key) return;
    const p = this.place(), now = Date.now();
    const candidates = (this.repos ?? []).filter((r) => {
      if (this.autoPulling.has(r.path)) return false;
      const failedAt = this.autoPullCooldown.get(r.path);
      if (failedAt && now - failedAt < 300000) return false;
      const st = this.repoStatus?.[r.path];
      return Boolean(
        st && !st.error && !st.detached && st.branch && st.upstream && !st.gone
        && (st.behind ?? 0) > 0 && (st.ahead ?? 0) === 0 && (st.dirty ?? 0) === 0
      );
    });
    if (!candidates.length) return;
    for (const r of candidates) {
      this.autoPulling.add(r.path);
      const st = this.repoStatus[r.path];
      const on = (r.on !== undefined ? r.on : (r.pinned ? this.picked?.on : p.on)) ?? null;
      cx.spawn(async (cx) => {
        try {
          const out = await git.pullRepository(r.path, on);
          if (placeKey(this.place()) !== key) return;
          if (out?.code === 0) {
            this.autoPullCooldown.delete(r.path);
            this.triggerRepoRows(cx, [r.path]);
            if (r.path === this.root) {
              this.refresh(cx, true);
              this.graph.refresh(cx, true);
            }
            notify({
              title: `Auto-pulled ${nameOf(r.path) ?? r.path}`,
              body: `${st.branch} (↓${st.behind})`,
              level: "info",
              timeout: 2500,
            });
          } else {
            this.autoPullCooldown.set(r.path, Date.now());
          }
        } finally {
          this.autoPulling.delete(r.path);
          cx.notify();
        }
      });
    }
  }

  // Fetch remote refs in the background after a manual Refresh so behind counts (↓N) update
  // when remote has new commits, without blocking the initial local scan.
  fetchRepoRemotes(cx, key) {
    this.lastFetchAt = Date.now();
    const p = this.place();
    const repos = (this.repos ?? []).filter((r) => {
      const st = this.repoStatus?.[r.path];
      return st && !st.error && (st.upstream || st.hasRemote);
    });
    const run = ++this.fetchRun;
    if (!repos.length) {
      this.fetchingRepos = false;
      cx.notify();
      return;
    }
    this.fetchingRepos = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let next = 0;
        const worker = async () => {
          while (next < repos.length) {
            if (this.fetchRun !== run || placeKey(this.place()) !== key) return;
            const r = repos[next++];
            const on = (r.on !== undefined ? r.on : (r.pinned ? this.picked?.on : p.on)) ?? null;
            const out = await git.fetchRepository(r.path, on);
            if (this.fetchRun !== run || placeKey(this.place()) !== key) return;
            if (out?.code === 0) {
              this.triggerRepoRows(cx, [r.path]);
              if (r.path === this.root) this.graph.refresh(cx, true);
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(8, repos.length) }, worker));
      } finally {
        if (this.fetchRun === run) {
          this.fetchingRepos = false;
          cx.notify();
        }
      }
    });
  }

  clearRepoWatches() {
    for (const h of this.rowWatchHandles?.values() ?? []) {
      try { h?.cancel?.(); } catch {}
    }
    this.rowWatchHandles?.clear();
    this.rowsWatched?.clear();
  }

  // Resolve a local repository's real git directory. For a normal repo this is `<repo>/.git`;
  // for a worktree or submodule `.git` is a file containing `gitdir: <path>`.
  async resolveLocalGitDir(repoPath) {
    const dotGit = `${repoPath}/.git`;
    try {
      const raw = await readTextFile(dotGit, { on: null });
      const m = /^gitdir:\s*(.+)$/m.exec(raw ?? "");
      if (m) {
        const target = m[1].trim().replace(/\\/g, "/");
        if (target.startsWith("/")) return target;
        const parts = `${repoPath.replace(/\\/g, "/")}/${target}`.split("/");
        const norm = [];
        for (const seg of parts) {
          if (!seg || seg === ".") continue;
          if (seg === "..") norm.pop();
          else norm.push(seg);
        }
        return `/${norm.join("/")}`;
      }
    } catch { /* `.git` is a directory, not a readable file */ }
    return dotGit;
  }

  // The rows' dirty counts and ahead/behind read on their own: a 15 s timer, plus a
  // <repo>/.git (or worktree gitdir) watch on this machine so a commit or checkout shows at once,
  // plus debounced working-tree events from watch(). Reads skip when the window is in the background.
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
          const gitDir = await this.resolveLocalGitDir(repo.path);
          for (;;) {
            if (this.scannedKey !== key) break;
            if (!(this.repos ?? []).some((r) => r.path === repo.path)) break;
            const handle = watchFolder(gitDir);
            this.rowWatchHandles.set(repo.path, handle);
            const changed = await handle;
            if (this.rowWatchHandles.get(repo.path) === handle) this.rowWatchHandles.delete(repo.path);
            if (this.scannedKey !== key) break;
            if (!(this.repos ?? []).some((r) => r.path === repo.path)) break;
            if (!Array.isArray(changed) || !changed.length) continue;
            if (changed.some((f) => f === gitDir || f.endsWith("/config"))) {
              delete this.repoRemotes[repo.path];
            }
            this.triggerRepoRows(cx, [repo.path]);
            if (this.root === repo.path) {
              this.nextAt = 0;
              this.refresh(cx, true);
            }
          }
        } catch { /* unreadable or unwatchable gitdir: the timer covers it */ }
        this.rowWatchHandles.delete(repo.path);
        this.rowsWatched.delete(repo.path);
      });
    }
  }

  // Map working-tree watchFolder paths to the deepest matching local repository and
  // debounce rapid bursts (builds, agent writes) before refreshing only those rows.
  scheduleWatchedRepoRows(paths, rootFolder, key, cx) {
    if (this.view !== "changes" || !this.repos?.length) return;
    const normRoot = rootFolder.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
    let matchedAny = false;
    for (const raw of paths) {
      const f = String(raw).replace(/\\/g, "/");
      if (f === normRoot) {
        for (const r of this.repos) this.watchDirtyRepos.add(r.path);
        matchedAny = true;
        break;
      }
      if (/\/(?:\.git|node_modules|target|dist|\.next|\.cache|build)(?:\/|$)/.test(f)) continue;
      let best = null;
      for (const r of this.repos) {
        const rp = r.path.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
        if (f === rp || f.startsWith(`${rp}/`)) {
          if (!best || rp.length > best.length) best = r.path;
        }
      }
      if (best) { this.watchDirtyRepos.add(best); matchedAny = true; }
    }
    if (!matchedAny) return;
    const seq = ++this.watchRowSeq;
    cx.timer.after(350, (cx) => {
      if (this.map !== key || seq !== this.watchRowSeq || !this.watchDirtyRepos.size) return;
      const dirty = [...this.watchDirtyRepos];
      this.watchDirtyRepos.clear();
      this.triggerRepoRows(cx, dirty);
    });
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
      this.repos = []; this.repoStatus = {}; this.repoRemotes = {}; this.scannedKey = null; this.repoSkipped = false;
      this.clearRepoWatches();
      this.watch(p, filesKey, cx);
    }
    if (this.repoKey !== key) { this.repoKey = key; this.root = null; this.changes = []; this.ready = false; }
    if (this.reading) return;
    this.reading = true;
    this.nextAt = Date.now() + 10000;
    const on = used.on, map = this.map;
    cx.spawn(async (cx) => {
      try {
        // Files reads the focused folder's repository, falling back to the focused folder
        // itself when outside any Git repository (e.g. a multi-repo workspace root).
        // Source control reads the picked repository, or that same repository when unpicked.
        const folderRoot = await git.repository(p.cwd, on);
        if (map !== this.map || placeKey(this.repoPlace()) !== key) return;
        const filesRoot = folderRoot || p.cwd;
        this.filesRoot = filesRoot;
        if (this.pendingReveal) {
          const pending = this.pendingReveal;
          this.pendingReveal = null;
          if (filesRoot && this.view === "files") this.reveal(pending, cx);
        }
        if (map === this.map && this.view === "files" && filesRoot) this.loadFolder(filesRoot, map, cx);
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
        this.pruneDiffTabs(root, on ?? null, read.files, cx);
        if (moved.length) this.reloadChangedTabs(cx, moved, on ?? null);
        this.ready = true;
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
            this.scheduleWatchedRepoRows(paths, folder, key, cx);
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
  closeState(tab) {
    if (tab?.state) { tab.state.release(); tab.state = null; }
    uncacheTabImages(tab);
  }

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

  pruneDiffTabs(root, on, files, cx) {
    if (!root) return;
    const gone = this.tabs.filter((t) => shouldCloseDiffTab(t, root, on ?? null, files));
    for (const t of gone) this.closeTab(t.key, cx);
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
    if (tab.kind === "diff" && tab.rows === null && !tab.imageDiff && !tab.error) this.loadDiff(tab, cx);
    if (tab.pendingJump && tab.text !== null) this.applyPendingJump(tab, cx);
    else if (focus) this.focusTab(tab, cx);
    if (this.findOpen) this.runFind(cx);
    if (this.view === "files" && tab.kind === "file" && tab.path) this.reveal(tab.path, cx);
  }

  loadFile(tab, cx, { focus = true } = {}) {
    const key = tab.key;
    cx.spawn(async (cx) => {
      try {
        if (isImagePath(tab.path)) {
          const res = await cacheDiskImage(tab.path, { on: tab.on ?? null });
          if (!this.tabs.includes(tab)) { uncacheImage(res?.path); return; }
          if (res.error) throw new Error(res.error);
          const prev = tab.image;
          tab.image = res.path;
          if (prev && prev !== res.path) uncacheImage(prev);
          tab.preview = "image"; tab.text = ""; tab.saved = ""; tab.error = null;
          return cx.notify();
        }
        const text = await readTextFile(tab.path, { on: tab.on ?? null });
        if (text === null) throw new Error("This file is gone.");
        if (text.includes("\0")) { tab.preview = "binary"; tab.text = ""; tab.saved = ""; return cx.notify(); }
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
        this.jumpToGoLocation(loc, cx, tab.on ?? null);
      } finally {
        this.goBusy = false;
        cx.notify();
      }
    });
  }

  jumpToGoLocation(loc, cx, on = null) {
    if (!loc?.file) return;
    const tab = this.tab();
    if (tab && tab.kind === "file" && tab.state) {
      const sel = tab.state.selected_range();
      if (sel) {
        this.goNavHistory = [...this.goNavHistory.slice(-29), { path: tab.path, on: tab.on ?? null, offset: sel.start }];
      }
    }
    if (tab && tab.kind === "file" && tab.state && tab.path === loc.file && (tab.on ?? null) === (on ?? null)) {
      const text = tab.state.value() ?? "";
      const { start, end } = lineColToOffset(text, loc.line, loc.col, loc.endLine, loc.endCol);
      this.jumpToOffset(tab, start, end, cx, { center: true });
      return;
    }
    const jump = { line: loc.line, col: loc.col, endLine: loc.endLine, endCol: loc.endCol };
    const key = `file:${on ?? ""}:${loc.file}`;
    const existing = this.tabs.find((t) => t.key === key);
    if (existing) {
      existing.pendingJump = jump;
      this.pickTab(key, cx);
    } else {
      this.openFile(loc.file, cx, on ?? null, jump);
    }
  }

  dismissGoRefs(cx) {
    if (!this.goRefsPanel) return;
    this.goRefsPanel = null;
    cx?.notify();
  }

  buildGoResultsPanel(kind, rawLocations, tab, root, text, sel, line, character) {
    const symbolMatch = text.slice(0, sel.start).match(/[A-Za-z0-9_]+$/);
    const symbolTail = text.slice(sel.start).match(/^[A-Za-z0-9_]+/);
    const symbol = ((symbolMatch?.[0] ?? "") + (symbolTail?.[0] ?? "")) || null;
    const groupMap = new Map();
    const locations = rawLocations.map((loc, index) => {
      const item = { ...loc, index };
      let g = groupMap.get(loc.file);
      if (!g) {
        const relFile = relativeTo(root, loc.file);
        const relDir = dirOf(relFile);
        g = {
          file: loc.file,
          name: nameOf(loc.file),
          relDir: relDir === "." || relDir === loc.file ? "" : relDir,
          hits: [],
        };
        groupMap.set(loc.file, g);
      }
      g.hits.push(item);
      return item;
    });
    const activeIndex = locations.findIndex((loc) =>
      loc.file === tab.path && loc.line === line + 1 && (character + 1) >= loc.col && (character + 1) <= Math.max(loc.col, loc.endCol));
    return {
      kind,
      source: { path: tab.path, on: tab.on ?? null, offset: sel.start, line: line + 1, col: character + 1, symbol },
      root,
      locations,
      groups: [...groupMap.values()],
      activeIndex,
    };
  }

  goToImplementationAtCursor(cx, { silent = false } = {}) {
    const tab = this.tab();
    if (!tab || tab.kind !== "file" || !tab.state || tab.on || !isGoPath(tab.path)) return;
    this.goHoverCard = null;
    const text = tab.state.value() ?? "";
    const sel = tab.state.selected_range();
    if (!sel) return;
    const { line, character } = offsetToLineCol(text, sel.start);
    const root = this.filesRoot || this.root || dirOf(tab.path);
    this.goImplBusy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await goImplementation(tab.path, root, line, character, tab.dirty ? text : null, cx);
        if (res?.toolchain) {
          this.goToolchains.set(tab.path, { status: "ready", ...res.toolchain });
        }
        if (!res?.ok) {
          if (!silent) notify({ title: "Go to Implementation failed", body: res?.error || "gopls error", level: "warn" });
          return;
        }
        const rawLocations = Array.isArray(res.locations) ? res.locations : [];
        if (!rawLocations.length) {
          this.goRefsPanel = null;
          if (!silent) notify({ title: "No implementation found", body: `${nameOf(tab.path)}:${line + 1}:${character + 1}`, level: "info" });
          return;
        }
        if (rawLocations.length === 1) {
          this.goRefsPanel = null;
          this.jumpToGoLocation(rawLocations[0], cx, tab.on ?? null);
          return;
        }
        this.goRefsPanel = this.buildGoResultsPanel("implementations", rawLocations, tab, root, text, sel, line, character);
      } finally {
        this.goImplBusy = false;
        cx.notify();
      }
    });
  }

  findReferencesAtCursor(cx, { silent = false } = {}) {
    const tab = this.tab();
    if (!tab || tab.kind !== "file" || !tab.state || tab.on || !isGoPath(tab.path)) return;
    this.goHoverCard = null;
    const text = tab.state.value() ?? "";
    const sel = tab.state.selected_range();
    if (!sel) return;
    const { line, character } = offsetToLineCol(text, sel.start);
    const root = this.filesRoot || this.root || dirOf(tab.path);
    this.goRefsBusy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await goReferences(tab.path, root, line, character, tab.dirty ? text : null, cx, true);
        if (res?.toolchain) {
          this.goToolchains.set(tab.path, { status: "ready", ...res.toolchain });
        }
        if (!res?.ok) {
          if (!silent) notify({ title: "Find References failed", body: res?.error || "gopls error", level: "warn" });
          return;
        }
        const rawLocations = Array.isArray(res.locations) ? res.locations : [];
        if (!rawLocations.length) {
          this.goRefsPanel = null;
          if (!silent) notify({ title: "No references found", body: `${nameOf(tab.path)}:${line + 1}:${character + 1}`, level: "info" });
          return;
        }
        this.goRefsPanel = this.buildGoResultsPanel("references", rawLocations, tab, root, text, sel, line, character);
      } finally {
        this.goRefsBusy = false;
        cx.notify();
      }
    });
  }

  openGoReference(loc, idx, cx) {
    if (!loc?.file) return;
    if (this.goRefsPanel) {
      this.goRefsPanel = { ...this.goRefsPanel, activeIndex: idx };
    }
    this.jumpToGoLocation(loc, cx, this.goRefsPanel?.source?.on ?? null);
    cx?.notify();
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
          if (isImagePath(tab.path)) {
            const res = await cacheDiskImage(tab.path, { on: tab.on ?? null });
            if (!this.tabs.includes(tab)) { uncacheImage(res?.path); return; }
            if (res.error) { if (tab.stale !== "gone") touched = true; tab.stale = "gone"; }
            else {
              if (tab.state) { tab.state.release(); tab.state = null; }
              const prev = tab.image;
              tab.image = res.path;
              if (prev && prev !== res.path) uncacheImage(prev);
              tab.preview = "image"; tab.text = ""; tab.saved = ""; tab.dirty = false; tab.stale = null; tab.error = null;
              touched = true;
            }
            tab.reading = false;
            if (touched) cx.notify();
            return;
          }
          const text = await readTextFile(tab.path, { on: tab.on ?? null });
          if (text === null) {
            const wasGone = tab.stale === "gone";
            if (!wasGone) {
              touched = true;
              tab.stale = "gone";
              // Atomic saves (write temp + rename) can leave the path briefly absent when
              // watchFolder fires; re-check once shortly after so transient "gone" clears itself.
              cx.timer?.after?.(150, () => {
                if (this.tabs.includes(tab) && tab.stale === "gone" && !tab.reading) {
                  this.reloadChangedTabs(cx, [tab.path], tab.on ?? null);
                }
              });
            }
          }
          // Unsaved edits stay. If the disk moved away from what the tab was opened with, the
          // tab says so; a save will then be refused rather than overwrite the other writer.
          else if (tab.dirty) { if (text !== tab.saved && tab.stale !== "disk") { tab.stale = "disk"; touched = true; } }
          else if (text !== tab.saved) {
            if (text.includes("\0")) {
              // It turned into something the editor cannot show: say that instead of drawing junk.
              if (tab.state) { tab.state.release(); tab.state = null; }
              tab.preview = "binary";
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
    const diffHits = this.tabs.filter((t) => shouldReloadDiffTab(t, paths, on) && (t.rows !== null || t.imageDiff));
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
        if (isImagePath(tab.path)) {
          const res = await cacheDiskImage(tab.path, { on: tab.on ?? null });
          if (!this.tabs.includes(tab)) { uncacheImage(res?.path); return; }
          if (res.error) throw new Error(res.error);
          if (tab.state) { tab.state.release(); tab.state = null; }
          const prev = tab.image;
          tab.image = res.path;
          if (prev && prev !== res.path) uncacheImage(prev);
          tab.preview = "image"; tab.text = ""; tab.saved = ""; tab.dirty = false; tab.stale = null; tab.error = null;
          return;
        }
        const text = await readTextFile(tab.path, { on: tab.on ?? null });
        if (text === null) throw new Error("This file is gone. It was deleted, or moved away from this path.");
        if (text.includes("\0")) {
          if (tab.state) { tab.state.release(); tab.state = null; }
          tab.preview = "binary";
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
        if (isImagePath(tab.path) && tab.diffMode !== "text") {
          const imgDiff = await loadDiffImages(tab);
          if (!this.tabs.includes(tab) || tab.diffGen !== gen) {
            uncacheImage(imgDiff.before?.path);
            uncacheImage(imgDiff.after?.path);
            return;
          }
          if (tab.imageDiff) {
            uncacheImage(tab.imageDiff.before?.path);
            uncacheImage(tab.imageDiff.after?.path);
          }
          tab.imageDiff = imgDiff;
          tab.rows = []; tab.pairs = [];
          if (this.error) this.error = null;
          cx.notify();
          return;
        }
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
    const curSel = tab.kind === "file" && tab.state ? tab.state.selected_range() : null;
    this.findAnchorOffset = curSel ? curSel.start : 0;
    const clip = cx?.read_from_clipboard?.();
    if (typeof clip === "string") {
      const firstLine = clip.split(/\r?\n/)[0];
      if (firstLine && firstLine.trim() && firstLine.length <= 200) {
        this.findInput.set_value(firstLine);
        this.findInput.set_selected_range({ start: 0, end: firstLine.length });
      }
    }
    this.findOpen = true;
    this.runFind(cx, false, { preserveCursor: true });
    // Give up the editor's keyboard so the box can take it (an open Editor holds focus).
    if (tab.state) tab.state.blur();
    cx.notify();
    this.grabText(this.findInput, cx, this.findHandle, [80, 220, 500, 800]);
  }

  closeFind(cx) {
    const tab = this.tab(), m = this.findMatches[this.findAt];
    if (tab?.kind === "file" && tab.state && m) {
      tab.state.set_selected_range({ start: m.start, end: m.end });
    }
    this.findOpen = false; this.findMatches = []; this.findAt = 0; this.findAnchorOffset = 0;
    this.findPendingScroll = null; this.findHShift = 0;
    bindEditorKeys(cx);
    this.focusTab(this.tab(), cx);
    cx.notify();
  }

  findLines(tab, text) {
    if (this.findLinesCache && this.findLinesCache.key === tab.key && this.findLinesCache.text === text) {
      return this.findLinesCache;
    }
    const raw = String(text ?? "").split("\n");
    const lines = new Array(raw.length);
    const lineStarts = new Array(raw.length);
    const md = isMarkdownPath(tab.path);
    const family = md ? null : familyOf(tab.path);
    const commentState = family ? { inComment: false, inBacktick: false } : null;
    let inFence = null;
    let at = 0;
    for (let i = 0; i < raw.length; i++) {
      const t = raw[i];
      lineStarts[i] = at;
      let tokens = null;
      if (md) {
        const res = markdownRow(t, inFence);
        tokens = res.spans;
        inFence = res.inFence;
      } else if (family) {
        tokens = tokenize(t, family, commentState);
      }
      lines[i] = { text: t, start: at, end: at + t.length, tokens };
      at += t.length + 1;
    }
    this.findLinesCache = { key: tab.key, text, lines, lineStarts };
    return this.findLinesCache;
  }

  findLineIndex(lineStarts, offset) {
    let lo = 0, hi = lineStarts.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= offset) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return ans;
  }

  findText() {
    const tab = this.tab();
    if (!tab) return null;
    if (tab.kind === "file") return tab.state ? tab.state.value() : (tab.text ?? null);
    if (tab.kind === "diff" && tab.rows) return tab.rows.map((r) => r.text ?? "").join("\n");
    return null;
  }

  runFind(cx, focusEditor = false, { preserveCursor = false } = {}) {
    const query = this.findInput.value();
    const text = this.findText();
    this.findMatches = query && text ? search.findAll(text, query, { ...this.findOpts }) : [];
    if (preserveCursor) {
      const anchor = this.findAnchorOffset ?? 0;
      this.findAt = this.findMatches.findIndex((m) => anchor >= m.start && anchor <= m.end);
      const tab = this.tab();
      if (tab?.kind === "file" && tab.state) {
        const { lineStarts } = this.findLines(tab, text ?? "");
        const anchorLine = this.findLineIndex(lineStarts, anchor);
        this.findPendingScroll = anchorLine;
        this.findScroll.scroll_to_item(anchorLine, "center");
      }
      cx.notify();
      return;
    }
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
      const text = tab.state.value() ?? "";
      const { lines, lineStarts } = this.findLines(tab, text);
      const lineIdx = this.findLineIndex(lineStarts, m.start);
      this.findPendingScroll = lineIdx;
      this.findScroll.scroll_to_item(lineIdx, "center");
      const col = m.start - lines[lineIdx].start;
      const charW = (Number(settings().font_size) || 12) * 0.6;
      const viewW = Math.max(200, (this.editorWidth ?? 600) - 80);
      const matchX = col * charW;
      if (matchX < this.findHShift || matchX > this.findHShift + viewW - 80) {
        this.findHShift = Math.max(0, Math.round(matchX - viewW * 0.3));
      }
    } else if (tab.kind === "diff") {
      const where = search.offsetLine(this.findText() ?? "", m.start).line - 1;
      if (where >= 0) this.diffScroll.scroll_to_item(where, "center");
    }
    cx.notify();
  }

  findNext(cx, back = false) {
    if (!this.findMatches.length) return;
    if (this.findAt < 0) {
      const anchor = this.findAnchorOffset ?? 0;
      if (back) {
        let idx = -1;
        for (let i = this.findMatches.length - 1; i >= 0; i--) {
          if (this.findMatches[i].start < anchor) { idx = i; break; }
        }
        this.findAt = idx >= 0 ? idx : this.findMatches.length - 1;
      } else {
        const idx = this.findMatches.findIndex((m) => m.start >= anchor);
        this.findAt = idx >= 0 ? idx : 0;
      }
    } else {
      this.findAt = (this.findAt + (back ? -1 : 1) + this.findMatches.length) % this.findMatches.length;
    }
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
  // ---- the editor

  diffHeader(tab, t, cx) {
    const parts = tab.path.split("/"), name = parts.pop(), dir = parts.join("/");
    const color = tab.kind === "file" ? t.foreground : tab.status === "A" ? t.ansi2 : tab.status === "D" || tab.status === "U" ? t.ansi1 : t.blocked;
    const split = diffSplitEnabled(this, tab);
    const wantSplit = tab.status === "A" ? Boolean(tab.split) : this.split;
    return h_flex().h(30).flex_none().min_w(0).overflow_hidden().px(10).gap(6).items_center().border_b(1).border_color(t.border).bg(t.background)
      .on_mouse_down("left", () => { if (!this.findOpen) this.handle.focus(); })
      .when(tab.kind === "diff", (e) => e
        .child(div().text_size(10.5).px(5).py(1).rounded(4).bg(t.raised).text_color(color).child(tab.status ?? "M"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5)
          .child(div().text_color(t.dim).child(dir ? dir + "/" : "")).child(div().text_color(t.foreground).child(name)))
        .child(div().text_size(10.5).text_color(t.dim).child(tab.source ?? ""))
        .when(tab.status !== "D" && Boolean(tab.root), (el) => el.child(this.iconButton("ws-diff-open", "go-to-file", "Open File", (_e, cx) => { cx.stop_propagation(); this.openRepoFile(tab.root, tab.path, cx, tab.on ?? null); })))
        .when(extOf(tab.path) === "svg", (el) => el.child(div().id("ws-diff-mode").px(6).py(1).rounded(4).border_1()
          .border_color(tab.diffMode === "text" ? t.accent : t.border).cursor_pointer()
          .text_size(10).text_color(tab.diffMode === "text" ? t.accent : t.muted)
          .tooltip(tab.diffMode === "text" ? "Showing XML text diff · click for image comparison" : "Showing image comparison · click for XML text diff")
          .on_click((_e, cx) => {
            tab.diffMode = tab.diffMode === "text" ? "image" : "text";
            if (tab.diffMode === "text" && (!tab.rows || !tab.rows.length)) this.loadDiff(tab, cx);
            else if (tab.diffMode !== "text" && !tab.imageDiff) this.loadDiff(tab, cx);
            cx.notify();
          })
          .child(tab.diffMode === "text" ? "Text" : "Image")))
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
          .tooltip(tab.stale === "gone" ? "File was not found on disk · click to reload (⌘⇧R)" : "Reload from disk (⌘⇧R)")
          .on_click((_e, cx) => this.reloadTab(tab, cx)).child(tab.stale === "gone" ? "File is gone · Reload" : "Reload")))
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

  fileFindBody(tab, t, size) {
    const text = String(tab.state.value() ?? "");
    const { lines, lineStarts } = this.findLines(tab, text);
    const family = familyOf(tab.path);
    const gutter = Math.max(2, String(lines.length).length);
    const gw = Math.ceil(gutter * size * 0.62) + 8;
    const active = this.findMatches[this.findAt] ?? null;
    const activeLineIdx = active
      ? this.findLineIndex(lineStarts, active.start)
      : this.findLineIndex(lineStarts, this.findAnchorOffset ?? 0);
    const byLine = new Map();
    for (let i = 0; i < this.findMatches.length; i++) {
      const m = this.findMatches[i];
      const li = this.findLineIndex(lineStarts, m.start);
      const lineStart = lineStarts[li];
      let arr = byLine.get(li);
      if (!arr) { arr = []; byLine.set(li, arr); }
      arr.push({ start: m.start - lineStart, end: m.end - lineStart, active: i === this.findAt });
    }
    const shift = this.findHShift ?? 0;
    const clipW = Math.max(200, Math.round(this.editorWidth ?? 600));
    const rowH = Math.max(DIFF_ROW, Math.round(size * 1.42));
    const armScroll = (_box, cx) => {
      if (this.findPendingScroll === null) return;
      const idx = this.findPendingScroll;
      this.findPendingScroll = null;
      this.findScroll.scroll_to_item(idx, "center");
      cx.notify();
    };
    return div().flex_1().min_w(0).min_h(0).relative().overflow_hidden().p(4)
      .bg(t.background).font_family(editorFontFamily()).text_size(size).text_color(t.foreground).cursor_text()
      .on_size_change((box, cx) => this.measureEditor(box, cx))
      .on_mouse_down("left", (e, cx) => {
        if (!e.local_position) return;
        cx.stop_propagation();
        const offY = Math.abs(this.findScroll.offset()?.y ?? 0);
        const rowIdx = Math.max(0, Math.min(lines.length - 1, Math.floor((e.local_position.y / zoomOf() + offY) / rowH)));
        const line = lines[rowIdx];
        const hits = byLine.get(rowIdx);
        const actHit = hits?.find((h) => h.active);
        const targetOffset = actHit ? line.start + actHit.start : (hits?.[0] ? line.start + hits[0].start : line.start);
        const targetEnd = actHit ? line.start + actHit.end : (hits?.[0] ? line.start + hits[0].end : line.start);
        this.findOpen = false; this.findMatches = []; this.findAt = 0;
        this.findPendingScroll = null; this.findHShift = 0;
        bindEditorKeys(cx);
        tab.state.set_selected_range({ start: targetOffset, end: targetEnd });
        this.focusTab(tab, cx);
        cx.notify();
      })
      .on_scroll_wheel((e, cx) => {
        const dx = e.delta?.x ?? 0, dy = e.delta?.y ?? 0;
        const horizontal = Math.abs(dx) > Math.abs(dy);
        if (!horizontal && !e.modifiers?.shift) return;
        cx.stop_propagation();
        const d = (horizontal ? dx : dy) / zoomOf();
        const next = Math.max(0, Math.round((this.findHShift ?? 0) - d));
        if (next !== this.findHShift) { this.findHShift = next; cx.notify(); }
      })
      .child(v_virtual_list(`ws-file-find-${tab.key}`, lines.length, rowH, (i) => String(i),
        (range) => lines.slice(range.start, range.end).map((line, offset) => {
          const i = range.start + offset;
          const hits = byLine.get(i);
          const actHit = hits?.find((h) => h.active);
          const selRange = actHit ? { from: actHit.start, to: actHit.end } : null;
          const matchRanges = hits ? hits.filter((h) => !h.active) : null;
          return h_flex().w(clipW).h(rowH).flex_none().gap(8).overflow_hidden()
            .when(i === activeLineIdx, (e) => e.bg(t.accent + "14"))
            .child(div().w(gw).flex_none().text_right().text_color(i === activeLineIdx ? t.foreground : t.dim).child(String(i + 1)))
            .child(div().flex_none().ml(-shift).child(codeSpans(this, line, family, t, selRange, matchRanges)));
        }))
        .size_full().track_scroll(this.findScroll).on_size_change(armScroll))
      .child(Scrollbar.vertical(`ws-file-find-${tab.key}`).viewport_from_layout().absolute().inset_0());
  }

  fileBody(tab, t, size, mono, cx) {
    if (tab.error) return v_flex().flex_1().min_h(0).p(14).gap(10).items_start()
      .child(div().text_size(12).text_color(t.ansi1).child(tab.error))
      .child(div().id("ws-error-reload").px(10).py(4).rounded(4).border_1().border_color(t.border)
        .text_size(11).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Reload from disk (⌘⇧R)")
        .on_click((_e, cx) => this.reloadTab(tab, cx))
        .child(tab.reading ? "Reading…" : "Reload"));
    if (tab.preview === "image") {
      if (!tab.image) return div().p(14).text_size(12).text_color(t.dim).child("Loading image…");
      return v_flex().flex_1().min_h(0).p(16).gap(10).items_center().justify_center()
        .child(v_flex().flex_1().min_h(0).w_full().p(12).rounded(6).border_1().border_color(t.border).bg(t.surface).items_center().justify_center()
          .child(image(tab.image).max_w_full().max_h_full()))
        .child(div().font_family(mono).text_size(11).text_color(t.dim).child(nameOf(tab.path)));
    }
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
      if (this.findOpen && this.findInput.value()) {
        const all = search.findAll(mdText, this.findInput.value(), { ...this.findOpts });
        const active = this.findMatches[this.findAt];
        for (let i = 0; i < all.length; i++) {
          const m = all[i];
          const isCur = active && i === this.findAt;
          tv = tv.highlight_range(m.start, m.end, isCur ? t.accent + "55" : t.accent + "28");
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
    let ed = (this.findOpen && this.findMatches.length > 0)
      ? this.fileFindBody(tab, t, size)
      : div().id("ws-md-editor-wrap").flex_1().min_w(0).min_h(0).relative().overflow_hidden().p(4)
        .key_context("acFileEditor")
        .when(isMarkdown(tab.path) && this.mdAltHeld, (el) => el.cursor_pointer())
        .on_size_change((box) => { this.mdEditorBox = box; })
        .on_action("ac_workspace_escape", (_e, cx) => {
          if (this.goHoverCard) this.dismissGoHover(cx);
          else if (this.goRefsPanel) this.dismissGoRefs(cx);
        })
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
        .on_mouse_up("right", (_e, cx) => {
          this.dismissGoHover(cx);
          const sel = tab.state?.selected_range?.();
          if (sel && sel.start === sel.end) {
            this.goCursorTrack = { key: `${tab.path}:${sel.start}`, offset: sel.start, at: Date.now(), triggered: true };
          }
          const isGo = !tab.on && isGoPath(tab.path);
          const isMd = isMarkdown(tab.path);
          const opts = { isGo, isMd, hasBack: this.goNavHistory.length > 0 };
          const items = editorMenuItems(opts);
          if (!items.length) return;
          cx.stop_propagation();
          openOverlay({
            mod: "ac-workspace", kind: "popup", at: "pointer", width: 235,
            height: menuHeight(items),
            props: { role: "editor-menu", editor: opts, space: spaceId() },
          });
        })
        .child(Editor.new(tab.state).font_family(editorFontFamily()).text_size(size).size_full())
        .when(Boolean(this.goHoverCard) && tab.path === this.goHoverCard?.path, (el) => el.child(goHoverCardView(this, t, cx)));
    if (!(this.findOpen && this.findMatches.length > 0)) {
      for (const op of EMACS_OPS) {
        ed = ed.on_action(`ac_workspace_emacs_${op}`, (_e, cx) => this.runEmacsAction(op, cx));
      }
    }
    const cBar = conflictBar(this, tab, t, cx);
    if (isMarkdown(tab.path)) {
      const bar = mdToolbar(this, tab, t);
      return v_flex().flex_1().min_w(0).min_h(0)
        .when(Boolean(cBar), (e) => e.child(cBar))
        .when(Boolean(bar), (e) => e.child(bar))
        .child(ed);
    }
    const goBar = goToolbar(this, tab, t);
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
          // The tab's own menu: Pin / Unpin, Close, Close Others, Copy Path / Relative Path.
          .on_mouse_down("right", (_e, cx) => {
            cx.stop_propagation();
            const tabInfo = { pinned: x.pinned, kind: x.kind, path: x.path, root: x.root ?? null };
            openOverlay({ mod: "ac-workspace", kind: "popup", at: "pointer", width: 210,
              height: menuHeight(tabMenuItems(tabInfo)),
              props: { role: "tab-menu", id: x.key, tab: tabInfo, roots: [this.filesRoot, this.root].filter(Boolean), space: spaceId() } });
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
      : tab.kind === "diff" ? diffBody(this, tab, t, size, mono, cx) : this.fileBody(tab, t, size, mono, cx);
    // The editor column is the positioning context so the find widget can float over its
    // top-right corner. `body` stays a direct flex child (flex_1 fills the rest); wrapping
    // it would collapse the editor to a fraction of the height.
    return v_flex().id("ws-editor").flex_1().h_full().min_w(0).min_h(0).relative()
      .key_context("acEditor")
      .on_action("ac_workspace_find", (_e, cx) => this.openFind(cx))
      .child(tabBar)
      .when(Boolean(tab), (e) => e.child(this.diffHeader(tab, t, cx)))
      .child(body)
      .when(Boolean(this.goRefsPanel), (e) => e.child(goRefsPanelView(this, t, cx)))
      .when(this.findOpen && Boolean(tab), (e) => e.child(findBar(this, t, cx, 69)));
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
    const body = this.view === "files" ? fileTree(this, t, cx)
      : this.view === "search" ? searchView(this, t, cx)
      : this.view === "services" ? this.services.render(cx)
      : changesView(this, t, cx);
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
        else if ((e.keystroke === "cmd-c" || e.keystroke === "ctrl-c") && copyDiffSelection(this, cx)) { cx.stop_propagation(); }
        else if ((e.keystroke === "cmd-a" || e.keystroke === "ctrl-a") && selectAllDiff(this, cx)) { cx.stop_propagation(); }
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
    if (role === "editor-menu") { this.role = new EditorMenu(); this.role.init(cx); return; }
    if (role === "change-menu") { this.role = new ChangeMenu(); this.role.init(cx); return; }
    if (role === "repo-picker") { this.role = new RepoPicker(); this.role.init(cx); return; }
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