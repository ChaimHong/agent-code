// The file tree's own reading: one folder's entries, and the flat list of rows an
// expanded tree shows. Nothing here draws.
import { exec, window } from "herdr";

export const MAX_ROWS = 4000;
const MAX_ENTRIES = 500;

// A folder's entries, NUL-separated kind and name, `.git` left out, folders first then
// names in locale order (Herdr's files mod lists them the same way).
const SH = 'for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; n=${p##*/}; [ "$n" = .git ] && continue; if [ -d "$p" ]; then k=d; else k=f; fi; printf "%s\\0%s\\0" "$k" "$n"; done; test -d "$1"';

const byName = (a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1);

/** A folder's entries, `path` absolute on `on`'s machine. */
export async function listFolder(path, on) {
  if (on === null && window()?.platform === "windows") return windowsFolder(path, on);
  let r;
  try { r = await exec("sh", ["-c", SH, "ac-workspace", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh")) return windowsFolder(path, on);
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out.slice(0, MAX_ENTRIES).sort(byName);
}

async function windowsFolder(path, on) {
  const quoted = path.replace(/['‘’‚‛]/g, "$&$&");
  const r = await exec("powershell", ["-NoProfile", "-Command",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=$_.PSIsContainer } }) | ConvertTo-Json -Compress } '" + quoted + "'"], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const parsed = JSON.parse(r.stdout || "[]");
  return (Array.isArray(parsed) ? parsed : [parsed]).slice(0, MAX_ENTRIES).sort(byName);
}

/** `a/b`, either may be "". */
export const joinPath = (a, b) => !a ? b : !b ? a : `${a.replace(/[/\\]$/, "")}/${b}`;

export const nameOf = (path) => String(path ?? "").split(/[\\/]/).filter(Boolean).pop() ?? path;
export const dirOf = (path) => { const clean = String(path ?? "").replace(/[/\\]+$/, ""); const at = clean.search(/[\\/][^\\/]*$/); return at < 0 ? "" : clean.slice(0, at); };
export const foldersAbove = (path) => { const out = []; const clean = String(path ?? ""); for (let at = clean.search(/[\\/]/); at > 0; at = clean.search(/[\\/]/) >= 0 ? clean.indexOf("/", at + 1) : -1) { if (at < 0) break; out.push(clean.slice(0, at)); if (at >= clean.length - 1) break; } return out; };

/** Every path from the root down to `file`'s folder, so opening a file reveals it. */
export function ancestorsOf(root, file) {
  const clean = String(file ?? ""), base = String(root ?? "").replace(/[/\\]+$/, "");
  if (!clean.startsWith(base)) return [];
  const rel = clean.slice(base.length).replace(/^[/\\]/, ""), parts = rel.split(/[\\/]/).filter(Boolean);
  const out = [];
  for (let i = 1; i < parts.length; i++) out.push(`${base}/${parts.slice(0, i).join("/")}`);
  return out;
}

/** The rows an expanded tree shows, depth-first: a folder's children under it, each one's
 *  own lead (an "ignored" style dim, a "changed" mark) filled by the caller. */
export function treeRows(root, expanded, folders) {
  const out = [];
  const walk = (dir, depth) => {
    for (const entry of folders.get(dir)?.entries ?? []) {
      if (out.length >= MAX_ROWS) return;
      const path = joinPath(dir, entry.name);
      const open = entry.dir && expanded.has(path);
      out.push({ path, name: entry.name, dir: entry.dir, depth, open });
      if (open) walk(path, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

// ---- Source control's changes as a tree

// The status a folder shows for what is under it: a conflict wins (it must not be hidden
// by a fold), one kind of change reads as that letter (a new folder is not one long column
// of A), and a mix of kinds says nothing — the files inside say it.
function folderStatus(statuses) {
  const kinds = new Set(statuses);
  if (kinds.has("U")) return "U";
  return kinds.size === 1 ? (statuses[0] ?? null) : null;
}

/** A path as its folders and its name: "src/app/x.js" is ["src", "app"] and "x.js". */
function splitPath(path) {
  const parts = String(path ?? "").split("/").filter(Boolean);
  return { name: parts.pop() ?? String(path ?? ""), dirs: parts };
}

/** A changed file's path relative to `root`: what `git status` reports, and what a folder
 *  row's own path has to be turned into before the two can be compared.
 *
 *  `changedTree` builds a folder row's path with `joinPath(root, ...)`, so the row carries an
 *  absolute path while the changes it should gather carry relative ones. Comparing the two
 *  as they are matches nothing, and the folder's stage/discard buttons never appear. A path
 *  already relative, or outside `root`, comes back untouched. */
export function relativeTo(root, path) {
  const base = String(root ?? "").replace(/[/\\]+$/, ""), clean = String(path ?? "");
  return base && clean.startsWith(base + "/") ? clean.slice(base.length + 1) : clean;
}

/** The changes under a tree row: the row itself when it is a file, or everything below a
 *  folder row. `rowPath` is the row's own path (absolute, for a folder row), `root` the
 *  repository it was built against; `entries` keep the relative paths Git gave them. */
export function changesUnder(root, rowPath, entries) {
  const rel = relativeTo(root, rowPath);
  return (entries ?? []).filter((e) => e?.path === rel || String(e?.path).startsWith(rel + "/"));
}

/** The changed files as the rows a tree shows, depth-first: folders first, then their files,
 *  in locale order. `root` names the folder the paths are relative to and is not a row itself.
 *
 *  A folder row carries the files under it (`count`), their added and removed lines (`add`,
 *  `del`), the status they share (`status`), and whether it is folded (`open`, the opposite of
 *  `collapsed`, so a fresh view shows every folder open). A file row is the change itself
 *  (`change`), with `path` where it lives — what a press opens. */
export function changedTree(root, files, collapsed = new Set()) {
  const tree = { dirs: [], files: [] };
  for (const file of files ?? []) {
    if (!file?.path) continue;
    const { name, dirs } = splitPath(file.path);
    let node = tree;
    for (const dir of dirs) {
      let next = node.dirs.find((d) => d.name === dir);
      if (!next) { next = { name: dir, dirs: [], files: [] }; node.dirs.push(next); }
      node = next;
    }
    node.files.push({ file, name });
  }
  const base = String(root ?? "").replace(/[/\\]+$/, "");
  // Each folder's own totals, bottom-up and once per folder: the row of a folded folder still
  // says how many files and lines it holds, so the counts cannot depend on what is shown.
  const total = (node) => {
    const sum = { count: 0, add: 0, del: 0, statuses: [] };
    for (const child of node.dirs) {
      const below = total(child);
      sum.count += below.count; sum.add += below.add; sum.del += below.del;
      for (const s of below.statuses) sum.statuses.push(s);
    }
    for (const { file } of node.files) {
      sum.count++;
      sum.add += file.add ?? 0;
      sum.del += file.del ?? 0;
      sum.statuses.push(file.status);
    }
    node.total = sum;
    return sum;
  };
  total(tree);
  const out = [];
  const walk = (node, dir, depth) => {
    node.dirs.sort((a, b) => a.name.localeCompare(b.name));
    node.files.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of node.dirs) {
      if (out.length >= MAX_ROWS) return;
      const path = joinPath(dir, child.name), sum = child.total;
      const open = !collapsed.has(path);
      out.push({ dir: true, path, name: child.name, depth, open,
        count: sum.count, add: sum.add, del: sum.del, status: folderStatus(sum.statuses) });
      if (open) walk(child, path, depth + 1);
    }
    for (const { file, name } of node.files) {
      if (out.length >= MAX_ROWS) return;
      out.push({ dir: false, path: joinPath(dir, name), name, depth, open: false, change: file });
    }
  };
  walk(tree, base, 0);
  return out;
}
