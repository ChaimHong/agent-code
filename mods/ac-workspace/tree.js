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
