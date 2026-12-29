// Git reading for the workspace: the changed files of a repository, a commit's
// files and message, and one file's diff text. No drawing; main.js execs it.
import { exec, readTextFile, home } from "herdr";
import { UNCOMMITTED, displayColumns, diffRows, sideBySide, untab } from "./model.js";
import { findArgs, symlinkFindArgs, parseFound, insideAnyRoot, unsearched, isRepoIgnored, REPO_STATUS, FETCH, REMOTES, parseRepoStatus, parseRemotes } from "./graph/repos.js";

// Reads write nothing under .git (no index refresh or lock, no fsmonitor cookie),
// so a folder watch never wakes for the workspace's own reads.
export const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "-c", "core.quotePath=false"];
// v2, not v1: a rename is one record with its own "2 XY ... path\0origPath" shape (v1 -z
// gives "R  new\0old\0", a bare second field), and v2 names the rename score. Without
// --no-renames Git pairs a moved or renamed file, which is what VS Code's R row shows.
const STATUS = ["status", "--porcelain=v2", "-z", "--untracked-files=all"];
const MAX_FILES = 1000, MAX_ROWS = 20000;
// Ask Git for the whole file as context, not the three lines around a change: the tab shows
// the complete file with the changed rows highlighted, so the edit can be read in its place.
const CONTEXT = ["--unified=1000000"];

const countLines = (text) => text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;

/** The repository of `cwd`, or null. */
export async function repository(cwd, on) {
  if (!cwd) return null;
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
  return top?.code === 0 ? top.stdout.trim() : null;
}

// Source control's repository list: the folder itself and every Git repository up to
// three folders below it. `findArgs` prunes node_modules, hidden folders and the like;
// a worktree's `.git` is a file and still matches -name.
export const SCAN_DEPTH = 3;

export function shouldScan(cwd, on) {
  return Boolean(cwd) && !unsearched(cwd, on ? null : home());
}

export async function scanRepositories(cwd, on, ignored = []) {
  if (!shouldScan(cwd, on)) return [];
  const homeDir = on ? null : home();
  const [found, linksOut] = await Promise.all([
    exec("find", findArgs(cwd, SCAN_DEPTH), { on }).catch(() => ({ stdout: "" })),
    exec("find", symlinkFindArgs(cwd), { on }).catch(() => ({ stdout: "" })),
  ]);
  const repos = parseFound(cwd, found.stdout)
    .filter((r) => !isRepoIgnored(r.path, ignored, homeDir))
    .map((r) => ({ path: r.path, name: r.name, group: r.group }));
  const links = linksOut.stdout.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 50);
  if (!links.length) return repos;
  const resolved = await exec("sh", [
    "-c",
    'for p in "$@"; do r=$(realpath "$p" 2>/dev/null) || continue; if [ -d "$r" ]; then printf "%s\\n" "$r"; else dirname "$r"; fi; done',
    "_",
    ...links,
  ], { on }).catch(() => ({ stdout: "" }));
  const dirs = [...new Set(resolved.stdout.split("\n").map((s) => s.trim()).filter(Boolean))];
  const known = new Set(repos.map((r) => r.path));
  for (const dir of dirs) {
    if (insideAnyRoot(dir, known)) continue;
    const top = await repository(dir, on);
    if (!top || known.has(top) || isRepoIgnored(top, ignored, homeDir)) continue;
    known.add(top);
    const name = top.split(/[/\\]/).filter(Boolean).pop() ?? top;
    repos.push({ path: top, name, group: "" });
  }
  return repos;
}

// One status call per repository, eight at a time, for the list's branch, dirty count
// and ahead/behind. A repository whose upstream is gone has no branch.ab, as in Manygit.
// Remotes rarely change, so callers may pass `remotesByPath` to skip re-reading `git config`.
export async function readRepositoryRows(paths, on, { remotesByPath = null } = {}) {
  const rows = {};
  let next = 0;
  const read = async (path) => {
    const cached = remotesByPath && Object.prototype.hasOwnProperty.call(remotesByPath, path) ? remotesByPath[path] : null;
    const [status, remotes] = await Promise.all([
      exec("git", REPO_STATUS, { cwd: path, on }).catch(() => ({ code: 1, stdout: "" })),
      cached ? Promise.resolve(null) : exec("git", REMOTES, { cwd: path, on }).catch(() => ({ code: 1, stdout: "" })),
    ]);
    const st = status.code === 0 ? parseRepoStatus(status.stdout) : { error: "git status failed" };
    const names = cached ?? (remotes.code === 0 ? parseRemotes(remotes.stdout).map((r) => r.name) : []);
    st.hasRemote = names.length > 0;
    // The row's own Pull/Push need to know where a push goes.
    st.remotes = names;
    rows[path] = st;
  };
  await Promise.all(Array.from({ length: Math.min(8, paths.length) }, async () => {
    while (next < paths.length) await read(paths[next++]);
  }));
  return rows;
}

/** Fetch remote updates non-interactively so behind counts reflect new remote commits. */
export async function fetchRepository(path, on) {
  return exec("env", FETCH, { cwd: path, on }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
}

/** Fast-forward pull non-interactively for clean repositories that are behind upstream. */
export async function pullRepository(path, on) {
  return exec("env", ["GCM_INTERACTIVE=0", "GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=", "git", "pull", "--ff-only", "--quiet"], { cwd: path, on })
    .catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
}

/** A repository's changed files against HEAD (or the index, before the first commit),
 *  with their line counts: what the Source control view lists. */
/** `git status --porcelain=v2 -z` as rows, in the order Git printed them.
 *  One record per line/field, except a rename or copy (`2 ...`) which carries the path it
 *  came from as the very next NUL-terminated field, and a conflict (`u ...`) which is one
 *  line. Everything else (`# branch.*`) is skipped here: readRepositoryRows reads those. */
export function parseStatusV2(stdout) {
  const fields = stdout.split("\0");
  const out = [];
  for (let i = 0; i < fields.length; i++) {
    const line = fields[i];
    if (!line || line.startsWith("# ")) continue;
    if (line.startsWith("? ")) { out.push({ path: line.slice(2), status: "A", indexStatus: null, worktreeStatus: "A", from: null, fresh: true, staged: false }); continue; }
    if (line.startsWith("! ")) continue; // ignored
    const kind = line[0], parts = line.split(" ");
    // "1 XY sub mH mI mW hH hI path": the path starts at field 8 (a path may hold spaces).
    // "2 XY sub mH mI mW hH hI Xscore path": one field more, the score before the path.
    // "u XY sub m1 m2 m3 mW h1 h2 h3 path": three modes and hashes more before the path.
    const at = kind === "2" ? 9 : kind === "u" ? 10 : 8;
    const xy = parts[1] ?? "", path = parts.slice(at).join(" ");
    if (kind === "u") { out.push({ path, status: "U", indexStatus: "U", worktreeStatus: "U", from: null, fresh: false, staged: false }); continue; }
    if (kind !== "1" && kind !== "2") continue;
    // A rename or copy carries the path it came from as the next NUL field.
    const from = kind === "2" ? fields[++i] ?? null : null;
    // X is the index's letter, Y the worktree's. Each side is its own row in Source control:
    // a staged edit and a later worktree edit of the same file are two changes, as in VS Code.
    const x = xy[0] ?? ".", y = xy[1] ?? ".";
    const indexStatus = x === "." ? null : x === "?" ? "A" : x;
    const worktreeStatus = y === "." ? null : y === "?" ? "A" : y;
    out.push({ path, status: indexStatus ?? worktreeStatus ?? "M", indexStatus, worktreeStatus, from, fresh: false, staged: indexStatus !== null });
  }
  return out;
}

/** `--numstat -z` as { path: {add, del, binary} }. A rename's entry is "1\t0\t" with the
 *  old path and the new one as their own NUL fields; a plain one keeps its path inline. */
function parseNumstat(stdout, stats = {}) {
  const fields = stdout.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const parts = fields[i].split("\t");
    if (parts.length < 3) continue;
    const [a, d] = parts;
    let path;
    if (parts[2] === "") { path = fields[i + 2]; i += 2; } else path = parts.slice(2).join("\t");
    if (!path) continue;
    const prev = stats[path] ?? { add: 0, del: 0 };
    stats[path] = { add: prev.add + (Number(a) || 0), del: prev.del + (Number(d) || 0), binary: a === "-" };
  }
  return stats;
}

const REBASE_CHECK_SH = [
  'm=$(git --no-optional-locks rev-parse --git-path rebase-merge 2>/dev/null)',
  'a=$(git --no-optional-locks rev-parse --git-path rebase-apply 2>/dev/null)',
  'if [ -d "$m" ] || [ -d "$a" ]; then printf active; else',
  '  r=$(git --no-optional-locks rev-parse --git-path REBASE_HEAD 2>/dev/null)',
  '  [ -f "$r" ] && rm -f "$r"',
  '  printf stale',
  'fi',
].join("\n");

// Git can leave a stale REBASE_HEAD behind after `git pull -r` or `rebase --continue`
// finishes (without rebase-merge/rebase-apply). Verify an active rebase dir exists;
// otherwise clean up the stale pseudo-ref so Source Control doesn't falsely show "Rebase in progress".
async function verifyActiveRebase(root, on) {
  const res = await exec("sh", ["-c", REBASE_CHECK_SH], { cwd: root, on }).catch(() => null);
  return res?.code === 0 && res.stdout.trim() === "active";
}

export async function readChanges(root, on) {
  const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
  const status = await git(STATUS);
  if (status.code !== 0) throw new Error(status.stderr || "git status failed");
  const all = parseStatusV2(status.stdout), shown = all.slice(0, MAX_FILES);
  const tracked = shown.some((f) => !f.fresh);
  const hasHead = tracked && (await git(["rev-parse", "--verify", "HEAD"])).code === 0;
  // -M so a renamed file is two paths with one score rather than a delete plus an add.
  // The index's numbers (what a commit would take) and the worktree's are read apart: each
  // side of a file is a row of its own, with the lines that side holds.
  const [staged, unstaged, mergeHead, rebaseHead] = await Promise.all([
    tracked ? git(["diff", "--cached", "--numstat", "-z", "-M"]) : Promise.resolve({ code: 1, stdout: "" }),
    tracked ? git(["diff", "--numstat", "-z", "-M"]) : Promise.resolve({ code: 1, stdout: "" }),
    git(["rev-parse", "--verify", "-q", "MERGE_HEAD"]).catch(() => ({ code: 1 })),
    git(["rev-parse", "--verify", "-q", "REBASE_HEAD"]).catch(() => ({ code: 1 })),
  ]);
  const stagedStats = staged.code === 0 ? parseNumstat(staged.stdout) : {};
  const worktreeStats = unstaged.code === 0 ? parseNumstat(unstaged.stdout) : {};
  const files = shown.map((f) => {
    const index = f.indexStatus !== null ? (stagedStats[f.path] ?? { add: 0, del: 0 }) : null;
    const worktree = f.worktreeStatus !== null ? (worktreeStats[f.path] ?? { add: 0, del: 0 }) : null;
    // The row's own numbers are the side it is listed under; a file with both sides shows
    // the index's here and the worktree's as its own row.
    const own = index ?? worktree ?? { add: 0, del: 0 };
    return { ...f, ...own, index: index ? { ...index } : null, worktree: worktree ? { ...worktree } : null };
  });
  const rebaseActive = rebaseHead.code === 0 && await verifyActiveRebase(root, on);
  const inProgress = rebaseActive ? "rebase" : mergeHead.code === 0 ? "merge" : null;
  return { files, hasHead, limited: all.length > MAX_FILES, inProgress };
}

/** One file against one side of the index: `side` is "index" (what a commit would take,
 *  `HEAD` against the index), "worktree" (the index against the folder), or omitted for
 *  `HEAD` against the folder. A new file is read as all added when there is no HEAD. */
export async function worktreeDiff(root, on, file, hasHead, side = null) {
  const added = file.fresh || (side !== "index" ? file.worktreeStatus === "A" && !file.indexStatus : false)
    || (!hasHead && (file.status === "A"));
  if (side !== "index" && added) {
    const text = await readTextFile(`${root}/${file.path}`, { on }).catch(() => null);
    if (text === null) return { lines: ["Cannot preview this file (binary, too large, or unreadable)"], truncated: false };
    if (text.includes("\0")) return { lines: ["Binary file · no text diff"], truncated: false };
    const lines = text.slice(0, 400000).replace(/\n$/, "").split("\n"), body = lines.slice(0, MAX_ROWS);
    return { lines: [`@@ -0,0 +1,${countLines(text)} @@`, ...body.map((l) => `+${l}`)], truncated: lines.length > MAX_ROWS, add: body.length };
  }
  // A renamed file is asked for as both paths, with -M so Git pairs them: naming only the new
  // one would compare it against nothing and come back as an all-added file.
  const paths = file.from && file.from !== file.path ? ["--", file.from, file.path] : ["--", file.path];
  const base = side === "index" ? ["--cached"] : side === "worktree" ? [] : (hasHead ? ["HEAD"] : []);
  const r = await exec("git", [...READ, "diff", ...base, "-M", ...CONTEXT, "--no-ext-diff", "--no-textconv", "--no-color", ...paths], { cwd: root, on });
  if (r.code !== 0) throw new Error(r.stderr);
  const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
  if (first < 0) return { lines: [file.binary ? "Binary file changed" : "No text diff available"], truncated: false };
  const body = all.slice(first);
  return { lines: body.slice(0, MAX_ROWS), truncated: body.length > MAX_ROWS };
}

/** What `git show` gives a commit: its message, and the files it changed against its first parent. */
export async function commitDetails(root, on, commit) {
  const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
  const body = await git(["show", "-s", "--format=%an%x1f%ae%x1f%cn%x1f%ct%x1f%B", commit.hash]);
  if (body.code !== 0) throw new Error(body.stderr.trim());
  const [author, email, committer, committed, message] = body.stdout.split("\x1f");
  // -M: a commit that only moved a file shows one R row, not a delete and an add.
  const base = commit.parents.length
    ? ["diff", "-M", "--no-ext-diff", commit.parents[0], commit.hash]
    : ["diff-tree", "--root", "--no-commit-id", "-r", "-M", commit.hash];
  const [status, numstat] = await Promise.all([git([...base, "--name-status"]), git([...base, "--numstat"])]);
  const stats = new Map();
  for (const line of numstat.stdout.split("\n").filter(Boolean)) {
    const [a, d, ...path] = line.split("\t");
    stats.set(path.join("\t"), { add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" });
  }
  // A rename's name-status line is "R100\told\tnew": the new path is the one to open.
  const files = status.stdout.split("\n").filter(Boolean).map((line) => {
    const [s, ...path] = line.split("\t");
    const moved = s[0] === "R" || s[0] === "C";
    const p = moved ? path[1] : path.join("\t");
    return { path: p, status: s[0], ...(moved ? { from: path[0] } : {}), ...(stats.get(p) ?? { add: 0, del: 0 }) };
  });
  return { author, email, committer, committed: Number(committed), message: (message ?? "").trim(), files: files.slice(0, 500), more: Math.max(0, files.length - 500) };
}

/** One file of a commit against its first parent. */
export async function commitDiff(root, on, commit, path) {
  const opts = ["--no-color", "--no-ext-diff", "--no-textconv", ...CONTEXT];
  const args = !commit.parents.length
    ? ["show", ...opts, "--format=", commit.hash, "--", path]
    : ["diff", ...opts, commit.parents[0], commit.hash, "--", path];
  const r = await exec("git", [...READ, ...args], { cwd: root, on });
  if (r.code !== 0) throw new Error(r.stderr);
  const all = r.stdout.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
  if (first < 0) return { lines: ["Binary file changed, or no text changes"], truncated: false };
  const body = all.slice(first);
  return { lines: body.slice(0, MAX_ROWS), truncated: body.length > MAX_ROWS };
}

/** A diff's rows as both views (unified and side by side) and the widths they need.
 *  `leftWidest`/`rightWidest` size each side of the aligned view on its own, so a long line
 *  on one side widens the tab (and is reached by scrolling) instead of being cut off. */
export function shapeDiff(lines) {
  const rows = diffRows(lines), pairs = sideBySide(rows);
  let widest = 0, longest = 0, leftWidest = 0, rightWidest = 0, maxNumber = 0;
  for (const row of rows) {
    const columns = displayColumns(row.text);
    if (columns > longest) longest = columns;
    if ((row.number ?? 0) > maxNumber) maxNumber = row.number;
  }
  for (const row of pairs) {
    if (row.kind !== "pair") { widest = Math.max(widest, displayColumns(row.text)); continue; }
    const left = row.left ? displayColumns(row.left.text) : 0, right = row.right ? displayColumns(row.right.text) : 0;
    widest = Math.max(widest, left, right);
    leftWidest = Math.max(leftWidest, left); rightWidest = Math.max(rightWidest, right);
  }
  const gutter = Math.max(4, String(maxNumber).length);
  return { rows, pairs, widest, longest, leftWidest, rightWidest, gutter };
}

export { untab, MAX_ROWS, UNCOMMITTED };
