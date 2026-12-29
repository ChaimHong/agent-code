import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Input, Scrollbar } from "gpui-base";
import { exec, notify, settings, shared, setShared, openOverlay, pickFolder, knownAgents, readTextFile, writeTextFile } from "herdr";
import { changeMenuItems, menuHeight as changeMenuHeight } from "./file-overlays.js";
import { COMMIT_HISTORY_STORE, gitError, placeKey, readCommitHistoryMap, recordCommitMessage, stepCommitHistory } from "./model.js";
import * as git from "./git.js";
import { REMOTES, parseRemotes, webUrl } from "./graph/repos.js";
import { READ, menuFor, menuHeight } from "./graph/gitgraph.js";
import { nameOf, changedTree, relativeTo, changesUnder } from "./tree.js";
import { KEYS } from "./graph/graph.js";
import { perform, performInteractive, openDialog, silentValues } from "./graph/act.js";

const ICON = (name) => `mods/ac-workspace/icons/${name}.svg`;
const EMACS_OPS = ["b", "f", "a", "e", "p", "n", "d", "h", "k", "u", "w", "y", "t"];
const SPLIT = 1;
const zoomOf = () => Number(settings()?.zoom) || 1;

function statusColor(status, t) {
  return status === "A" ? t.ansi2 : status === "D" || status === "U" ? t.ansi1
    : status === "R" || status === "C" ? t.accent : t.blocked;
}

function commitRepoKey(ws) {
  const p = typeof ws.repoPlace === "function" ? ws.repoPlace() : { cwd: ws.root ?? null, on: null };
  return placeKey(p);
}

function loadCommitHistoryMap() {
  try { return readCommitHistoryMap(localStorage.getItem(COMMIT_HISTORY_STORE)); }
  catch { return {}; }
}

function commitHistoryMessages(ws) {
  if (!ws.root) return [];
  return loadCommitHistoryMap()[commitRepoKey(ws)] ?? [];
}

function saveCommittedMessage(root, on, message) {
  const key = placeKey({ cwd: root, on: on ?? null });
  const map = loadCommitHistoryMap();
  map[key] = recordCommitMessage(map[key], message);
  try { localStorage.setItem(COMMIT_HISTORY_STORE, JSON.stringify(map)); } catch {}
}

function stepCommitHistoryCmd(ws, direction, cx) {
  const key = commitRepoKey(ws);
  if (ws.commitHistory.root !== key) {
    ws.commitHistory = { index: -1, draft: "", root: key, applied: null };
  }
  const next = stepCommitHistory(ws.commitHistory, direction, commitHistoryMessages(ws), ws.commitInput.value());
  if (!next) return false;
  ws.commitHistory = { index: next.index, draft: next.draft, root: key, applied: next.text };
  ws.commitInputProgrammatic = true;
  try {
    ws.commitInput.set_value(next.text);
    ws.commitInput.set_selected_range({ start: next.text.length, end: next.text.length });
  } finally {
    ws.commitInputProgrammatic = false;
  }
  cx.notify();
  return true;
}

export async function commit(ws, cx) {
  const message = ws.commitInput.value().trim(), root = ws.root, on = ws.repoPlace().on;
  if (!message || !root || ws.busy) return;
  // With something staged, the commit takes exactly the index — the Staged Changes group —
  // as VS Code does. With nothing staged there is no index to honour, so every change goes
  // in (the box's own promise: it commits every change).
  const staged = (ws.changes ?? []).some((f) => f.indexStatus !== null);
  ws.busy = "Committing…";
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      if (!staged) {
        const added = await exec("git", ["add", "-A"], { cwd: root, on });
        if (added.code !== 0) throw new Error(gitError(added));
      }
      const r = await exec("git", ["commit", "-m", message], { cwd: root, on });
      if (r.code !== 0) throw new Error(gitError(r));
      saveCommittedMessage(root, on, message);
      ws.commitInputProgrammatic = true;
      try { ws.commitInput.set_value(""); } finally { ws.commitInputProgrammatic = false; }
      ws.commitHistory = { index: -1, draft: "", root: commitRepoKey(ws), applied: null };
      notify({ title: "Committed", body: message, level: "success", timeout: 2500 });
      const remaining = staged
        ? (ws.changes ?? []).filter((f) => f.worktreeStatus).map((f) => ({ ...f, indexStatus: null }))
        : [];
      ws.pruneDiffTabs?.(root, on ?? null, remaining, cx);
      // A commit leaves the folder as it was; the tabs have nothing to re-read.
      // The history column reads again (its change stamp), and this view's own files after it.
      setShared(KEYS.changed, Date.now());
      ws.nextAt = 0;
      ws.refresh(cx, true);
    } catch (e) {
      ws.note = `Commit failed: ${String(e?.message ?? e)}`;
    } finally {
      ws.busy = "";
      cx.notify();
    }
  });
}

// A repository row's Pull / Push, for that row's repository (`path`), which may not be the
// one the panel has pinned. Both go through the graph's own action chain: Pull runs at once,
// Push asks the first time (picking a remote) and then remembers per repository. Either way
// there are stale-repo checks, a toast, and a refresh of the history and this view. Pull
// stays fast-forward-only, as the graph's menu does.
export function syncRepository(ws, path, kind, st, _cx) {
  if (!path || ws.busy) return;
  const remotes = st?.remotes ?? [];
  if (!st || !st.branch || st.error || st.detached) return;
  if (kind === "pull" ? (!st.upstream || st.gone) : !remotes.length) return;
  const repoOn = (ws.repos ?? []).find((r) => r.path === path)?.on;
  const on = repoOn !== undefined ? repoOn : ws.repoPlace().on;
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
  _cx.spawn(async () => { await performInteractive(action, values, ctx); });
}

function openRepoMenu(ws, r, st, cx) {
  const on = (r.on !== undefined ? r.on : ws.repoPlace().on) ?? null, where = on ?? "";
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

function runInProgressOp(ws, kind, cx) {
  if (!ws.root || !ws.inProgressOp || ws.busy) return;
  const root = ws.root, on = ws.repoPlace().on ?? null;
  const op = ws.inProgressOp;
  const type = op === "rebase"
    ? (kind === "continue" ? "rebaseContinue" : "rebaseAbort")
    : (kind === "continue" ? "mergeContinue" : "mergeAbort");
  const st = ws.repoStatus?.[root] ?? {};
  ws.busy = kind === "continue" ? "Continuing…" : "Aborting…";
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
    ws.busy = null;
    ws.refresh(cx, true);
    cx.notify();
  });
}

// A folder picked from the system's picker joins the list (and is remembered per space),
// pinned as the repository in use.
function pickRepositoryFolder(ws, cx) {
  cx.spawn(async (cx) => {
    const folder = await pickFolder({ prompt: "Open a Git repository" }).catch(() => null);
    if (!folder) return;
    const on = ws.place().on ?? null;
    const root = await git.repository(folder, on);
    if (!root) { ws.note = `${nameOf(folder) ?? folder} isn't a Git repository.`; cx.notify(); return; }
    if (!ws.addedRepos.some((r) => r.cwd === root && (r.on ?? null) === on)) {
      ws.addedRepos = [...ws.addedRepos, { cwd: root, on }];
    }
    if (!ws.repos.some((r) => r.path === root)) ws.repos = [...ws.repos, { path: root, name: nameOf(root) ?? root, group: "", added: true, on }];
    const statuses = await git.readRepositoryRows([root], on);
    ws.repoStatus = { ...ws.repoStatus, ...statuses };
    ws.pickRepo({ cwd: root, on }, cx);
  });
}

function removeAddedRepo(ws, path, on, cx) {
  ws.addedRepos = (ws.addedRepos ?? []).filter((r) => !(r.cwd === path && (r.on ?? null) === (on ?? null)));
  if (ws.picked?.cwd === path && (ws.picked?.on ?? null) === (on ?? null)) {
    ws.pickRepo(null, cx);
    return;
  }
  ws.keep();
  ws.scannedKey = null;
  ws.scanRepos(cx, true);
  cx.notify();
}

function rowRemoveButton(ws, path, on, t) {
  return div().id(`ws-repo-remove-${path}`).h(20).flex_none().flex().items_center().justify_center().px(3).rounded(5)
    .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
    .tooltip("Remove from list").accessibility_label("Remove from list")
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => removeAddedRepo(ws, path, on, cx))
    .child(svg(ICON("minus")).size(12));
}

// A repository row's own Pull / Push. `path` names the repository, so a press never depends
// on which one the panel happens to have pinned: the row's repository is what moves.
function rowSyncButton(ws, path, kind, st, t) {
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
    .on_click((_e, cx) => { if (on) syncRepository(ws, path, kind, st, cx); })
    .child(svg(ICON(kind === "pull" ? "fetch" : "push")).size(12))
    .when(count > 0, (e) => e.child(div().text_size(10).text_color(countColor).child(count > 99 ? "99+" : String(count))));
}

// Source control's repository list, above the commit box: the focused folder and every Git
// repository up to three levels below it, each row its branch and what is uncommitted. A
// press pins Changes and History to that repository; "Follow folder" lets go of it again.
function repositoryList(ws, t, _cx) {
  const open = ws.folds?.repos !== false;
  const p = ws.place(), picked = ws.picked, repos = ws.repos ?? [];
  const current = picked?.cwd ?? ws.root;
  const trail = h_flex().flex_none().gap(1).items_center()
    .child(ws.iconButton("ws-repo-add", "folder-plus", "Open folder…", (_e, cx) => pickRepositoryFolder(ws, cx)))
    .child(ws.iconButton("ws-repo-refresh", "refresh", ws.fetchingRepos ? "Fetching remotes…" : "Refresh", (_e, cx) => ws.refreshAll(cx)));
  const heading = h_flex().id("ws-sec-repos").h(24).flex_none().px(10).gap(5).items_center()
    .child(svg(ICON(`chevron-${open ? "down" : "right"}`)).size(10).flex_none().text_color(t.dim))
    .child(div().text_size(11).font_semibold().text_color(t.muted).child(`Repositories${repos.length ? `  ${repos.length}` : ""}`))
    .child(div().flex_1())
    .child(trail);
  const row = (r) => {
    const here = r.path === current, label = r.path === p.cwd ? "." : (r.group ? `${r.group}/${r.name}` : r.name);
    const st = ws.repoStatus?.[r.path];
    // A repository whose status hasn't been read yet says so, rather than showing nothing.
    const detail = !st ? "…" : st.error ? "!" : st.detached ? "detached" : (st.branch ?? "no commits");
    return h_flex().id(`ws-repo-${r.path}`).h(23).flex_none().pl(14).pr(8).gap(6).items_center().cursor_pointer()
      .when(here, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .tooltip(r.path).on_click((_e, cx) => ws.pickRepo({ cwd: r.path, on: (r.on !== undefined ? r.on : p.on) ?? null }, cx))
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); if (st && !st.error) openRepoMenu(ws, r, st, cx); })
      .child(svg(ICON("folder")).size(12).flex_none().text_color(here ? t.accent : t.muted))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(here ? t.accent : t.foreground).child(label))
      .when(Boolean(st?.dirty), (e) => e.child(div().size(6).rounded(3).flex_none().bg(t.blocked)).child(div().text_size(10.5).text_color(t.blocked).child(String(st.dirty))))
      .child(div().flex_none().max_w(140).truncate().text_size(10.5).text_color(st?.error ? t.ansi1 : t.muted).child(detail))
      // A row whose status hasn't been read (or errored, or is detached) has no Pull/Push
      // to offer: rowSyncButton answers null there, and children() rejects a null child.
      .when(Boolean(open), (e) => e.children([
        rowSyncButton(ws, r.path, "pull", st, t),
        rowSyncButton(ws, r.path, "push", st, t),
        r.added ? rowRemoveButton(ws, r.path, r.on ?? null, t) : null,
      ].filter(Boolean)));
  };
  const follow = h_flex().id("ws-repo-follow").h(23).flex_none().pl(14).pr(8).gap(6).items_center().cursor_pointer()
    .hover((s) => s.bg(t.hover)).on_click((_e, cx) => ws.pickRepo(null, cx))
    .child(svg(ICON("refresh")).size(11).flex_none().text_color(t.muted))
    .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.muted).child("Follow the focused folder"));
  const empty = !repos.length;
  return v_flex().flex_none().border_b(1).border_color(t.border)
    .child(heading)
    .when(open, (e) => e
      .child(v_flex().id("ws-repos").flex_none().h(Math.min(160, repos.length * 23 + 4)).overflow_y_scrollbar().pb(2)
        .children(repos.map(row))
        .when(empty, (el) => el.child(div().px(14).py(6).text_size(11).text_color(t.dim).child(ws.scanning
          ? "Searching for repositories…"
          : ws.repoSkipped ? "This folder is too big to search. Open a repository below."
          : "No Git repository here, up to three folders down.")))))
    .when(open && Boolean(picked), (e) => e.child(follow));
}

// ---- Source control's per-entry actions

function entryPaths(entries) {
  const out = [];
  for (const e of entries ?? []) {
    const paths = [e.path];
    if (e.from && e.from !== e.path) paths.push(e.from);
    for (const p of paths) if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

// One git call for a whole set of entries, so staging a folder is one command, not N.
function gitEntryCommand(ws, args, entries, label, verb, cx) {
  if (!entries?.length || !ws.root || ws.busy) return;
  const root = ws.root, on = ws.repoPlace().on ?? null, paths = entryPaths(entries);
  if (!paths.length) return;
  ws.busy = `${label} ${paths.length === 1 ? nameOf(paths[0]) : `${paths.length} files`}…`;
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      const r = await exec("git", [...args, "--", ...paths], { cwd: root, on });
      if (r.code !== 0) throw new Error(gitError(r));
      // Staging and unstaging leave the folder's text alone, so the tabs need no reload.
      ws.refresh(cx, true);
    } catch (e) { ws.note = `${verb} failed: ${String(e?.message ?? e)}`; }
    finally { ws.busy = ""; cx.notify(); }
  });
}

/** Stage one or more changed entries into the Git index. */
export function stageEntries(ws, entries, cx) { gitEntryCommand(ws, ["add", "-A"], entries, "Staging", "Stage", cx); }

/** Unstage one or more entries from the Git index without altering the working tree. */
export function unstageEntries(ws, entries, cx) {
  // Before the first commit there is nothing to reset to: `rm --cached` is the same thing.
  if (!ws.hasHead) return gitEntryCommand(ws, ["rm", "--cached", "-r", "-q"], entries, "Unstaging", "Unstage", cx);
  gitEntryCommand(ws, ["reset", "-q", "HEAD"], entries, "Unstaging", "Unstage", cx);
}

/** Discard staged or unstaged changes for the given entries. */
export function discardEntries(ws, entries, cx) {
  if (!entries?.length || !ws.root || ws.busy) return;
  const root = ws.root, on = ws.repoPlace().on ?? null;
  const label = entries.length === 1 ? nameOf(entries[0].path) : `${entries.length} files`;
  ws.busy = `Discarding ${label}…`;
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      const staged = entries.filter((e) => e.side === "index"), unstaged = entries.filter((e) => e.side === "worktree");
      if (staged.length) {
        const args = ws.hasHead ? ["reset", "-q", "HEAD"] : ["rm", "--cached", "-r", "-q"];
        const r = await exec("git", [...args, "--", ...entryPaths(staged)], { cwd: root, on });
        if (r.code !== 0) throw new Error(gitError(r));
      }
      // Untracked files have nothing to restore from: Git removes them from the folder.
      const untracked = unstaged.filter((e) => e.status === "A" && (e.fresh || !ws.hasHead));
      const tracked = unstaged.filter((e) => !untracked.includes(e));
      if (untracked.length) {
        const r = await exec("git", ["clean", "-f", "-d", "-q", "--", ...entryPaths(untracked)], { cwd: root, on });
        if (r.code !== 0) throw new Error(gitError(r));
      }
      if (tracked.length) {
        const r = await exec("git", ["restore", "--worktree", "--", ...entryPaths(tracked)], { cwd: root, on });
        if (r.code !== 0) throw new Error(gitError(r));
      }
      // The folder's text changed under any tab showing these files: read it again, but keep
      // a tab with unsaved edits and mark it instead (the discard did not consult it).
      ws.reloadEntries(root, on, entries, cx);
      ws.refresh(cx, true);
    } catch (e) { ws.note = `Discard failed: ${String(e?.message ?? e)}`; }
    finally { ws.busy = ""; cx.notify(); }
  });
}

export function confirmDiscardEntries(entries) {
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

export function openWorktreeDiff(ws, f, cx) {
  if (!ws.root) return;
  ws.selected = f.path;
  // Unmerged conflicts cannot be edited in a read-only diff tab: open the file directly in
  // the editor (in source mode for Markdown) so the conflict markers can be resolved.
  if (f.status === "U" || f.side === "conflict") {
    ws.openRepoFile(ws.root, f.path, cx, ws.repoPlace().on ?? null, { conflict: true });
    return;
  }
  // `side` is the group the row sits under, and it picks which diff the tab shows: the
  // index's (HEAD → index) or the folder's (index → working tree).
  ws.openDiff({ root: ws.root, on: ws.repoPlace().on, path: f.path, file: f, status: f.status, side: f.side ?? null,
    subject: f.side === "index" ? "Staged changes" : "Uncommitted changes", short: "work" }, cx);
}

/** Append changed file/folder paths to the repository's `.gitignore` (skipping duplicates). */
export function ignoreEntries(ws, entries, cx) {
  if (!entries?.length || !ws.root || ws.busy) return;
  const root = ws.root, on = ws.repoPlace().on ?? null;
  const gitignorePath = `${root.replace(/[/\\]+$/, "")}/.gitignore`;
  const candidates = [];
  for (const e of entries) {
    const rel = String(e.path ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!rel) continue;
    const pattern = e.dir ? `/${rel}/` : `/${rel}`;
    const aliases = e.dir ? [`/${rel}/`, `/${rel}`, `${rel}/`, rel] : [`/${rel}`, rel];
    if (!candidates.some((c) => c.pattern === pattern)) candidates.push({ pattern, aliases, tracked: !e.dir && !e.fresh && e.status !== "A" });
  }
  if (!candidates.length) return;
  ws.busy = "Updating .gitignore…";
  cx.notify();
  cx.spawn(async (cx) => {
    try {
      const existing = await readTextFile(gitignorePath, { on });
      const lines = new Set((existing ?? "").split(/\r?\n/).map((l) => l.trim()));
      const toAdd = candidates.filter((c) => !c.aliases.some((a) => lines.has(a)));
      if (!toAdd.length) {
        notify({ title: "Already in .gitignore", body: candidates.map((c) => c.pattern).join(", "), level: "info", timeout: 2500 });
        return;
      }
      const base = existing ?? "";
      const prefix = !base || base.endsWith("\n") ? base : `${base}\n`;
      const nextText = `${prefix}${toAdd.map((c) => c.pattern).join("\n")}\n`;
      if (!on) {
        await writeTextFile(gitignorePath, nextText, existing);
      } else {
        const r = await exec("sh", ["-c", 'printf "%s" "$2" > "$1"', "ac-workspace", gitignorePath, nextText], { cwd: root, on });
        if (r.code !== 0) throw new Error(r.stderr?.trim() || r.stdout?.trim() || "Couldn't write .gitignore");
      }
      ws.reloadEntries(root, on, [{ path: ".gitignore" }], cx);
      ws.refresh(cx, true);
      const patterns = toAdd.map((c) => c.pattern).join(", ");
      const hasTracked = toAdd.some((c) => c.tracked);
      notify({
        title: "Added to .gitignore",
        body: hasTracked ? `${patterns} (already tracked by Git)` : patterns,
        level: "success",
        timeout: 2500,
      });
    } catch (e) { ws.note = `Add to .gitignore failed: ${String(e?.message ?? e)}`; }
    finally { ws.busy = ""; cx.notify(); }
  });
}

function openChangeMenu(ws, target) {
  if (!ws.root) return;
  const fullTarget = { ...target, root: ws.root, on: ws.repoPlace().on ?? null };
  const list = changeMenuItems(fullTarget);
  openOverlay({
    mod: "ac-workspace",
    kind: "popup",
    at: "pointer",
    width: 224,
    height: changeMenuHeight(list),
    props: { role: "change-menu", target: fullTarget },
  });
}

function toggleChangeDir(ws, path, cx) {
  const collapsed = new Set(ws.collapsedDirs ?? []);
  if (collapsed.has(path)) collapsed.delete(path); else collapsed.add(path);
  ws.collapsedDirs = collapsed;
  ws.keep();
  cx.notify();
}

/** Render the Source Control sidebar view (repositories, commit box, changes tree, and history). */
export function changesView(ws, t, cx) {
  const files = ws.changes ?? [];
  const head = ws.sidebarHead(t, "Source control", null);
  const fold = (id) => ws.folds?.[id] !== false;
  const repoList = repositoryList(ws, t, cx);
  const bar = (id, title, extra) => {
    const open = fold(id);
    return h_flex().id(`ws-sec-${id}`).h(24).flex_none().px(10).gap(5).items_center().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { ws.folds = { ...(ws.folds ?? {}), [id]: !open }; ws.keep(); cx.notify(); })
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

  const statusColorOf = (s) => statusColor(s, t);
  const rowKey = (e) => `${e.side}:${e.path}`;

  const rowActions = (e2, id, key) => {
    const show = !ws.busy && ws.hoverChange === key;
    return h_flex().w(70).flex_none().gap(2).items_center().justify_end()
      .when(show, (el) => el
        .when(e2.status !== "D", (el2) => el2.child(ws.iconButton(`${id}-open`, "go-to-file", "Open File", (_e, cx) => { cx.stop_propagation(); ws.openRepoFile(ws.root, e2.path, cx, ws.repoPlace().on ?? null, { conflict: e2.side === "conflict" }); })))
        .when(e2.side !== "conflict", (el2) => el2.child(ws.iconButton(`${id}-discard`, "discard", e2.side === "index" ? "Discard staged change…" : "Discard change…", (_e, cx) => { cx.stop_propagation(); confirmDiscardEntries([e2.side ? e2 : { ...e2, side: "worktree" }]); })))
        .when(e2.side === "index", (el2) => el2.child(ws.iconButton(`${id}-unstage`, "minus", "Unstage", (_e, cx) => { cx.stop_propagation(); unstageEntries(ws, [e2], cx); })))
        .when(e2.side === "worktree" || e2.side === "conflict", (el2) => el2.child(ws.iconButton(`${id}-stage`, "plus", e2.side === "conflict" ? "Mark as resolved (Stage)" : "Stage change", (_e, cx) => { cx.stop_propagation(); stageEntries(ws, [e2], cx); }))));
  };
  const rowHover = (key) => (on, cx) => {
    ws.hoverChange = on ? key : ws.hoverChange === key ? null : ws.hoverChange;
    cx.notify();
  };

  const row = (f, group) => {
    const parts = f.path.split("/"), name = parts.pop(), key = rowKey(f);
    const moved = f.status === "R" && f.from;
    const color = statusColorOf(f.status);
    return h_flex().id(`ws-c-${key}`).h(moved ? 30 : 23).flex_none().px(10).gap(6).items_center().cursor_pointer()
      .when(ws.selected === f.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_hover(rowHover(key))
      .on_click((_e, cx) => openWorktreeDiff(ws, f, cx))
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); ws.selected = f.path; openChangeMenu(ws, { kind: "file", path: f.path, from: f.from ?? null, side: f.side ?? "worktree", status: f.status, fresh: Boolean(f.fresh) }); cx.notify(); })
      .child(div().w(11).flex_none().text_size(10.5).text_color(color).child(f.status))
      .child(v_flex().flex_1().min_w(0).gap(0)
        .child(h_flex().flex_1().min_w(0).child(div().text_color(t.dim).truncate().text_size(11.5).child(parts.length ? parts.join("/") + "/" : ""))
          .child(div().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(name)))
        .when(Boolean(moved), (el) => el.child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(f.from))))
      .when(!ws.busy, (e) => e.child(rowActions(f, `ws-${group}-${f.path}`, key)));
  };

  const treeFileRow = (r, group, side) => {
    const f = { ...r.change, side }, moved = f.status === "R" && f.from, key = rowKey(f);
    return h_flex().id(`ws-c-${key}`).h(moved ? 30 : 23).flex_none().pl(10 + r.depth * 14).pr(10).gap(5).items_center().cursor_pointer()
      .when(ws.selected === f.path, (e) => e.bg(t.selected)).hover((s) => s.bg(t.hover))
      .on_hover(rowHover(key))
      .on_click((_e, cx) => openWorktreeDiff(ws, f, cx))
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); ws.selected = f.path; openChangeMenu(ws, { kind: "file", path: f.path, from: f.from ?? null, side: f.side ?? "worktree", status: f.status, fresh: Boolean(f.fresh) }); cx.notify(); })
      .child(div().w(10).flex_none())
      .child(svg(ICON("file")).size(12).flex_none().text_color(t.dim))
      .child(v_flex().flex_1().min_w(0).gap(0)
        .child(div().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(r.name))
        .when(Boolean(moved), (el) => el.child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(f.from))))
      .when(!ws.busy, (e) => e.child(rowActions(f, `ws-${group}-${f.path}`, key)))
      .child(div().w(11).flex_none().text_right().text_size(10.5).text_color(statusColorOf(f.status)).child(f.status));
  };

  const dirRow = (r, group, side, entries) => {
    const under = changesUnder(ws.root, r.path, entries);
    const rel = relativeTo(ws.root, r.path);
    const id = `ws-${group}-dir-${rel}`, key = `dir:${group}:${rel}`;
    const show = !ws.busy && under.length > 0 && ws.hoverChange === key;
    return h_flex().id(id).h(23).flex_none().pl(10 + r.depth * 14).pr(10).gap(5).items_center().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_hover(rowHover(key))
      .on_click((_e, cx) => toggleChangeDir(ws, `${group}:${r.path}`, cx))
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openChangeMenu(ws, { kind: "dir", path: rel, side, entries: under }); })
      .child(svg(ICON(`chevron-${r.open ? "down" : "right"}`)).size(10).flex_none().text_color(t.dim))
      .child(svg(ICON(r.open ? "folder-open" : "folder")).size(12).flex_none().text_color(t.muted))
      .child(div().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(r.name))
      .child(div().text_size(10).text_color(t.dim).child(String(r.count)))
      .child(div().flex_1())
      .child(h_flex().w(46).flex_none().gap(2).items_center().justify_end().when(show, (el) => el
        .when(side !== "conflict", (el2) => el2.child(ws.iconButton(`${id}-discard`, "discard", `Discard ${under.length} in this folder…`, (_e, cx) => { cx.stop_propagation(); confirmDiscardEntries(under); })))
        .when(side === "index", (el2) => el2.child(ws.iconButton(`${id}-unstage`, "minus", `Unstage ${under.length} in this folder`, (_e, cx) => { cx.stop_propagation(); unstageEntries(ws, under, cx); })))
        .when(side === "worktree" || side === "conflict", (el2) => el2.child(ws.iconButton(`${id}-stage`, "plus", `Stage ${under.length} in this folder`, (_e, cx) => { cx.stop_propagation(); stageEntries(ws, under, cx); })))))
      .child(div().w(11).flex_none().text_right().text_size(10.5)
        .text_color(r.status ? statusColorOf(r.status) : t.dim).child(r.status ?? ""));
  };

  const groupRows = (entries, group, side) => {
    if (!entries.length) return [];
    if (!ws.changeTree) return entries.map((f) => row(f, group));
    const collapsed = new Set([...(ws.collapsedDirs ?? [])].filter((p) => p.startsWith(group + ":")).map((p) => p.slice(group.length + 1)));
    return changedTree(ws.root, entries, collapsed).map((r) => r.dir ? dirRow(r, group, side, entries) : treeFileRow(r, group, side));
  };

  const treeToggle = (tree, icon, label) => div().id(`ws-changes-${tree ? "tree" : "flat"}`).size(18).flex_none()
    .flex().items_center().justify_center().rounded(4).cursor_pointer()
    .when(ws.changeTree === tree, (e) => e.bg(t.selected))
    .text_color(ws.changeTree === tree ? t.foreground : t.dim)
    .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(label).accessibility_label(label)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => {
      if (ws.changeTree === tree) return;
      ws.changeTree = tree; ws.keep(); cx.notify();
    }).child(svg(ICON(icon)).size(12));
  const counts = h_flex().flex_none().gap(6).items_center()
    .when(Boolean(files.length), (e) => e
      .child(treeToggle(true, "list-tree", "Show files as a tree"))
      .child(treeToggle(false, "list-flat", "Show every changed file in one list")));

  const groupHead = (id, title, entries, side) => {
    const open = fold(id);
    const all = entries.length;
    const id2 = `ws-group-${id}`;
    const key = `group:${id}`;
    const show = !ws.busy && all > 0 && ws.hoverChange === key;
    return h_flex().id(id2).h(24).flex_none().px(10).gap(5).items_center().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_hover(rowHover(key))
      .on_click((_e, cx) => { ws.folds = { ...(ws.folds ?? {}), [id]: !open }; ws.keep(); cx.notify(); })
      .child(svg(ICON(`chevron-${open ? "down" : "right"}`)).size(10).flex_none().text_color(t.dim))
      .child(div().text_size(11).font_semibold().text_color(t.muted).child(`${title}  ${all}`))
      .child(div().flex_1())
      .child(h_flex().w(46).flex_none().gap(2).items_center().justify_end().when(show, (e) => e
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .when(side !== "conflict", (el) => el.child(ws.iconButton(`${id2}-discard`, "discard", `Discard all ${all} changes…`, (_e, cx) => { cx.stop_propagation(); confirmDiscardEntries(entries); })))
        .when(side === "index", (el) => el.child(ws.iconButton(`${id2}-unstage`, "minus", `Unstage all ${all}`, (_e, cx) => { cx.stop_propagation(); unstageEntries(ws, entries, cx); })))
        .when(side === "worktree" || side === "conflict", (el) => el.child(ws.iconButton(`${id2}-stage`, "plus", `Stage all ${all}`, (_e, cx) => { cx.stop_propagation(); stageEntries(ws, entries, cx); })))));
  };

  const groupBody = (entries, group, side) => v_flex().flex_none().children(groupRows(entries, group, side));

  const changesOpen = fold("changes"), historyOpen = fold("history");
  const inProgressBanner = ws.inProgressOp ? h_flex().flex_none().px(10).py(6).gap(6).items_center().border_b(1).border_color(t.border).bg(t.raised)
    .child(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(conflictEntries.length > 0 ? t.ansi1 : t.accent)
      .child(`${ws.inProgressOp === "rebase" ? "Rebase" : "Merge"} in progress${conflictEntries.length ? ` (${conflictEntries.length} conflict${conflictEntries.length > 1 ? "s" : ""})` : ""}`))
    .when(!ws.busy && conflictEntries.length === 0, (e) => e.child(div().id("ws-op-continue").px(7).py(2).rounded(4).bg(t.solid).text_color(t.solid_foreground).text_size(10.5).cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click((_e, cx) => runInProgressOp(ws, "continue", cx)).child("Continue")))
    .when(!ws.busy, (e) => e.child(div().id("ws-op-abort").px(7).py(2).rounded(4).border_1().border_color(t.ansi1).text_color(t.ansi1).text_size(10.5).cursor_pointer()
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => runInProgressOp(ws, "abort", cx)).child("Abort"))) : null;
  let commitField = div().id("ws-commit").key_context("acCommit")
    .on_action("ac_workspace_commit_prev", (_e, cx) => { stepCommitHistoryCmd(ws, "up", cx); })
    .on_action("ac_workspace_commit_next", (_e, cx) => { stepCommitHistoryCmd(ws, "down", cx); })
    .flex_1().min_w(0).h(30).px(8).flex().items_center().rounded(6).border_1().border_color(t.input)
    .child(Input.new(ws.commitInput).h_full().text_size(11.5).text_color(t.foreground));
  for (const op of EMACS_OPS) {
    if (op !== "p" && op !== "n") {
      commitField = commitField.on_action(`ac_workspace_commit_emacs_${op}`, (_e, cx) => ws.runEmacsOnState(ws.commitInput, op, cx));
    }
  }
  const commitBox = h_flex().flex_none().p(8).gap(6).border_b(1).border_color(t.border)
    .child(commitField)
    .child(div().id("ws-commit-go").h(30).px(10).flex().items_center().rounded(6)
      .bg(ws.commitInput.value().trim() && !ws.busy ? t.solid : t.raised)
      .text_color(ws.commitInput.value().trim() && !ws.busy ? t.solid_foreground : t.dim)
      .text_size(11.5).cursor_pointer().on_click((_e, cx) => commit(ws, cx))
      .child(ws.busy === "Committing…" ? "…" : "Commit"));
  const changesBody = v_flex().flex_1().min_h(0).relative()
    .child(v_flex().id("ws-changes").absolute().inset_0().overflow_y_scroll().py(2)
      .when(Boolean(files.length), (e) => e
        .when(conflictEntries.length > 0, (el) => el
          .child(groupHead("conflicts", "Merge Changes", conflictEntries, "conflict"))
          .when(fold("conflicts"), (el2) => el2.child(groupBody(conflictEntries, "conflicts", "conflict"))))
        .child(groupHead("staged", "Staged Changes", stagedEntries, "index"))
        .when(fold("staged"), (el) => el.child(groupBody(stagedEntries, "staged", "index")))
        .child(groupHead("unstaged", "Changes", unstagedEntries, "worktree"))
        .when(fold("unstaged"), (el) => el.child(groupBody(unstagedEntries, "unstaged", "worktree"))))
      .when(!files.length, (e) => e.child(div().p(10).text_size(11).text_color(t.dim)
        .child(ws.error ?? (ws.ready ? "No changes. Everything is committed." : "Reading…"))))
      .when(ws.limited, (e) => e.child(div().px(8).py(3).text_size(10.5).text_color(t.dim).child("Showing the first 1,000 changed files")))
      .when(Boolean(ws.note), (e) => e.child(div().px(8).py(3).text_size(10.5).text_color(t.ansi1).child(ws.note))))
    .child(Scrollbar.vertical("ws-changes").absolute().inset_0());

  const openRepoList = ws.folds?.repos !== false;
  const room = Math.max(90, (ws.columnHeight ?? 600) - 34 - 46 - 24 - 24 - (SPLIT + 1)
    - (openRepoList ? 30 + Math.min(160, (ws.repos?.length ?? 0) * 23 + 4) + (ws.picked ? 23 : 0) : 0));
  const clampHistory = (h) => Math.round(Math.max(120, Math.min(Math.max(120, room - 24), h)));
  const historyH = clampHistory(ws.historyHeight || room * 0.45);
  const historyTree = ws.graph?.fileTree !== false;
  const historyToggleBtn = (tree, icon, label) => div().id(`ws-history-${tree ? "tree" : "flat"}`).size(18).flex_none()
    .flex().items_center().justify_center().rounded(4).cursor_pointer()
    .when(historyTree === tree, (e) => e.bg(t.selected))
    .text_color(historyTree === tree ? t.foreground : t.dim)
    .hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip(label).accessibility_label(label)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => ws.graph?.setFileTree?.(tree, cx))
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
    .when(changesOpen && historyOpen, (e) => e.child(ws.divider("ws-split-sections", "y", (dy, cx) => {
      const h = clampHistory((ws.drag?.base ?? historyH) - dy / zoomOf());
      if (h !== ws.historyHeight) { ws.historyHeight = h; cx.notify(); }
    }, t, { base: historyH })))
    .child(bar("history", "History", historyToggle))
    .when(historyOpen, (e) => e.child(changesOpen
      ? v_flex().flex_none().h(historyH).min_h(0).overflow_hidden().child(ws.graph.pane(t, settings().font_family ?? "JetBrains Mono", cx))
      : v_flex().flex_1().min_h(0).overflow_hidden().child(ws.graph.pane(t, settings().font_family ?? "JetBrains Mono", cx))));
}
