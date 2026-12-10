// File operations for the Files view. Paths travel as argv to sh, never spliced
// into the script, so names with quotes, spaces or $ stay literal.
import { exec, window } from "herdr";

const SH = {
  file: 'if [ -e "$1" ] || [ -L "$1" ]; then echo "Already exists" >&2; exit 3; fi; : > "$1"',
  folder: 'if [ -e "$1" ] || [ -L "$1" ]; then echo "Already exists" >&2; exit 3; fi; mkdir "$1"',
  rename: 'if [ -e "$2" ] || [ -L "$2" ]; then echo "Already exists" >&2; exit 3; fi; mv -- "$1" "$2"',
  remove: 'rm -rf -- "$1"',
};
const PS = {
  file: "if (Test-Path -LiteralPath $a) { throw 'Already exists' }; New-Item -ItemType File -Path $a -ErrorAction Stop | Out-Null",
  folder: "if (Test-Path -LiteralPath $a) { throw 'Already exists' }; New-Item -ItemType Directory -Path $a -ErrorAction Stop | Out-Null",
  rename: "if (Test-Path -LiteralPath $b) { throw 'Already exists' }; Move-Item -LiteralPath $a -Destination $b -ErrorAction Stop",
  remove: "Remove-Item -LiteralPath $a -Recurse -Force -ErrorAction Stop",
};

// Names are checked before an operation; the shell still checks for a collision.
export function checkName(name) {
  const n = String(name ?? "").trim();
  if (!n) return "Enter a name.";
  if (n === "." || n === "..") return "That name isn't allowed.";
  if (/[/\\]/.test(n)) return "A name can't contain / or \\.";
  return null;
}

async function powershell(script, args, on) {
  const quoted = args.map((a) => "'" + String(a).replace(/'/g, "''") + "'").join(", ");
  const r = await exec("powershell", ["-NoProfile", "-Command", `& { param($a,$b) ${script} } ${quoted}`], { on });
  if (r.code !== 0) throw new Error(r.stderr?.trim() || r.stdout?.trim() || "Couldn't do that");
  return r;
}

async function run(action, args, on) {
  if (!on && window()?.platform === "windows") return powershell(PS[action], args, on);
  let r;
  try {
    r = await exec("sh", ["-c", SH[action], "ac-workspace", ...args], { on });
  } catch (e) {
    if (on && String(e).includes("cannot start sh")) return powershell(PS[action], args, on);
    throw e;
  }
  if (r.code !== 0) throw new Error(r.stderr?.trim() || r.stdout?.trim() || "Couldn't do that");
  return r;
}

export function createEntry(path, isDir, on) { return run(isDir ? "folder" : "file", [path], on); }
export function renameEntry(from, to, on) { return run("rename", [from, to], on); }
export function removeEntry(path, on) { return run("remove", [path], on); }

// Open a folder in the system file manager. On macOS a file is revealed (selected),
// on the other platforms its parent folder is opened. Paths are argv, never script text.
export async function revealInFileManager(path, isDir) {
  const platform = window()?.platform ?? "macos";
  const folder = isDir ? path : (() => { const clean = String(path ?? "").replace(/[/\\]+$/, ""); const at = clean.search(/[/\\][^/\\]*$/); return at < 0 ? clean : clean.slice(0, at); })();
  let cmd, args;
  if (platform === "macos") { cmd = "open"; args = isDir ? ["--", folder] : ["-R", "--", path]; }
  else if (platform === "windows") { cmd = "explorer"; args = [isDir ? path : folder]; }
  else { cmd = "xdg-open"; args = [folder]; }
  const r = await exec(cmd, args).catch((e) => { throw new Error(String(e?.message ?? e)); });
  if (r.code !== 0) throw new Error(r.stderr?.trim() || r.stdout?.trim() || "Couldn't open the file manager");
  return r;
}
