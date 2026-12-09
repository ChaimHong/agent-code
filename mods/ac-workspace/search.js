// VS Code-style search for the workspace: a directory search (`rg`, or grep where
// ripgrep is absent) and a find bar for the open editor tab. Nothing here is a View:
// the workspace passes its InputStates and calls the results back into its own rows.
import { exec } from "herdr";
import { joinPath, nameOf } from "./tree.js";

const LIMIT = 500, MAX_FILE = 2 * 1024 * 1024, PER_FILE = 50;

// One search can be superseded by the next keystroke or a folder change. Each call
// carries its token; a stale one never writes into the visible result list.
export function token() { return { value: 0, cancelled: false }; }
export function cancel(t) { if (t) t.cancelled = true; }
const current = (t, mine) => !t.cancelled && t.value === mine;

/** The three options a search carries, as VS Code names them. */
export const OPTIONS = [
  { id: "case", label: "Match case", glyph: "Aa", tip: "Match case" },
  { id: "word", label: "Match whole word", glyph: "ab", tip: "Match whole word" },
  { id: "regex", label: "Use regular expression", glyph: ".*", tip: "Use regular expression" },
];
export const blankOptions = () => ({ case: false, word: false, regex: false });

/** Build a matcher for one line once, so both searching and drawing agree on what matched.
 *  Returns a function (text) => [{start,end}] over a line. Honors case, whole word, regex.
 *  A malformed regex or an empty query matches nothing. */
export function compileMatcher(query, opts = {}) {
  if (!query) return () => [];
  const { case: cs, word, regex } = opts;
  let re = null;
  if (regex) {
    try { re = new RegExp(query, cs ? "g" : "gi"); } catch { return () => []; }
  } else {
    const esc = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const body = word ? `\\b${esc}\\b` : esc;
    re = new RegExp(body, cs ? "g" : "gi");
  }
  const wordRe = word && !regex; // literal mode with \b already applied above
  return (text) => {
    const out = [];
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      if (wordRe) {
        const before = text[m.index - 1], after = text[m.index + m[0].length];
        if (/[\w]/.test(before ?? "") || /[\w]/.test(after ?? "")) continue;
      }
      out.push({ start: m.index, end: m.index + m[0].length });
      if (out.length > 400) break;
    }
    return out;
  };
}

/** Directory search. Returns results grouped by file:
 *  { groups: [{path, rel, name, hits: [{line, col, text, ranges}]}], hits, files, error, truncated }.
 *  Each hit keeps the 1-based line and column so a press can jump to it, and the ranges
 *  so the row can paint the matched characters. */
export async function searchDirectory(root, on, query, opts, t) {
  const mine = ++t.value;
  const blank = { groups: [], hits: 0, files: 0, error: null, truncated: false };
  if (!root || !query) return blank;
  const rg = await runRg(root, on, query, opts);
  if (!current(t, mine)) return null;
  let text = rg?.stdout ?? "", kind = "rg";
  if (rg === null || (rg.code !== 0 && rg.code !== 1 && !text)) {
    const g = await runGrep(root, on, query, opts);
    if (!current(t, mine)) return null;
    text = g.stdout ?? ""; kind = "grep";
    if (g.code !== 0 && g.code !== 1 && !text) {
      return { ...blank, error: String(g.stderr || "Search failed") };
    }
  }
  const hits = parseHits(text, root, kind, query, opts);
  return groupHits(hits);
}

// Turn flat hits into one group per file, in the order the first match appeared.
function groupHits(hits) {
  const byPath = new Map();
  let total = 0, truncated = false;
  for (const h of hits) {
    let g = byPath.get(h.path);
    if (!g) { g = { path: h.path, rel: h.rel, name: h.name, hits: [] }; byPath.set(h.path, g); }
    if (g.hits.length >= PER_FILE) { truncated = true; continue; }
    g.hits.push(h);
    if (++total > LIMIT) { truncated = true; break; }
  }
  const groups = [...byPath.values()];
  return { groups, hits: total, files: groups.length, error: null, truncated };
}

async function runRg(root, on, query, opts) {
  // --vimgrep gives path:line:col:text. Max-filesize skips binaries/minified blobs; .git
  // and ignores are rg's defaults. -F for a literal, -w for whole word, -i/-s for case's
  // off, --no-heading so every match is its own line for parseHits.
  const { case: cs, word, regex } = opts;
  const args = ["--vimgrep", "--no-heading", "--color", "never", "--hidden", "-g", "!.git",
    "--max-filesize", String(MAX_FILE), "--max-count", String(PER_FILE),
    ...(regex ? [] : ["-F"]), ...(word ? ["-w"] : []), cs ? "-s" : "-i", "-e", query, "."];
  try { return await exec("rg", args, { cwd: root, on, timeout: 20000 }); }
  catch { return null; }
}

async function runGrep(root, on, query, opts) {
  const { case: cs, word, regex } = opts;
  const args = ["-R", "-I", "-n", "-H", "--exclude-dir=.git",
    ...(regex ? ["-E"] : ["-F"]), ...(word ? ["-w"] : []), ...(cs ? [] : ["-i"]), "-e", query, "."];
  try { return await exec("grep", args, { cwd: root, on, timeout: 20000 }); }
  catch (e) { return { code: 1, stdout: "", stderr: String(e?.message ?? e) }; }
}

// One hit: {path, rel, name, line (1-based), col (1-based), text, ranges}. Handles both
// rg's `path:line:col:text` and grep's `path:line:text`; ranges are recomputed from the
// text with the same matcher the row uses, so a grep hit highlights too.
function parseHits(text, root, kind, query, opts) {
  const match = compileMatcher(query, opts), out = [];
  for (const raw of String(text ?? "").split("\n")) {
    if (!raw) continue;
    const m = kind === "rg" ? /^(.*?):(\d+):(\d+):(.*)$/.exec(raw) : /^(.*?):(\d+):(.*)$/.exec(raw);
    if (!m) continue;
    const rel = m[1].replace(/^\.\//, "");
    const path = joinPath(root, rel);
    const lineText = m[m.length - 1];
    const ranges = match(lineText);
    out.push({ path, rel, name: nameOf(path), line: Number(m[2]),
      col: kind === "rg" ? Number(m[3]) : (ranges[0]?.start ?? 0) + 1, text: lineText, ranges });
  }
  return out;
}

/** UTF-16 offsets of every occurrence of `query` in `text`, bounded. Honors the same
 *  options as compileMatcher (case, whole word, regex). Used by the find bar. */
export function findAll(text, query, opts) {
  if (!query) return [];
  const caseSensitive = typeof opts === "boolean" ? opts : opts?.case;
  const o = typeof opts === "object" && opts ? opts : { case: caseSensitive };
  const match = compileMatcher(query, o);
  const out = [];
  let at = 0;
  for (const line of String(text ?? "").split("\n")) {
    for (const r of match(line)) out.push({ start: at + r.start, end: at + r.end });
    at += line.length + 1;
    if (out.length > 500) break;
  }
  return out;
}

/** The line a UTF-16 offset falls on, and where in that line, for a result's status text. */
export function offsetLine(text, offset) {
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  return { line, col: offset - before.lastIndexOf("\n") };
}
