// What the workspace editor shows, apart from drawing it: where the tab works, the
// diff of a hunk, and how it reads side by side. Herdr opens no host call here.
import { spaces, panes, focused } from "herdr";

export const UNCOMMITTED = "*";

/** The folder and machine the active tab works in (its focused terminal's cwd), as
 *  ac-changes and ac-git-graph read them, so all three agree on the repository. */
export function location(folder = null) {
  if (folder) return { cwd: folder, on: null };
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
export const placeKey = (p) => JSON.stringify([p.on ?? null, p.cwd ?? null]);

/** Path spelling used when comparing a changed path with an open tab's path. */
export const normPath = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");

/** Does a changed path touch this open file tab? `paths === null` means every tab.
 *  A changed folder covers the files under it. `on` (a machine) keeps a remote path
 *  from reloading a same-named file here — and keeps our watch (local only) honest. */
export function shouldReloadTab(tab, paths = null, on = undefined) {
  if (!tab || tab.kind !== "file" || !tab.path || tab.preview || tab.error) return false;
  if (on !== undefined && (tab.on ?? null) !== (on ?? null)) return false;
  if (paths === null) return true;
  const p = normPath(tab.path);
  return paths.some((raw) => {
    const x = normPath(raw);
    return Boolean(x) && (p === x || p.startsWith(x + "/") || x.startsWith(p + "/"));
  });
}

/** Does a changed path touch this open uncommitted diff tab? `paths === null` means every
 *  uncommitted diff tab. Commit diffs are immutable history and never reload. */
export function shouldReloadDiffTab(tab, paths = null, on = undefined) {
  if (!tab || tab.kind !== "diff" || tab.commit || !tab.path || !tab.root) return false;
  if (on !== undefined && (tab.on ?? null) !== (on ?? null)) return false;
  if (paths === null) return true;
  const root = normPath(tab.root).replace(/\/+$/, "");
  const full = `${root}/${normPath(tab.path)}`;
  const from = tab.file?.from ? `${root}/${normPath(tab.file.from)}` : null;
  return paths.some((raw) => {
    const x = normPath(raw);
    if (!x) return false;
    return full === x || full.startsWith(x + "/") || x.startsWith(full + "/")
      || (from !== null && (from === x || from.startsWith(x + "/") || x.startsWith(from + "/")));
  });
}

/** Should this open uncommitted diff tab be closed because `files` (the latest git status
 *  for `root` on `on`) no longer has a matching diff? Commit diffs are never closed. */
export function shouldCloseDiffTab(tab, root, on, files) {
  if (!tab || tab.kind !== "diff" || tab.commit || !tab.path || !tab.root) return false;
  if (normPath(tab.root) !== normPath(root) || (tab.on ?? null) !== (on ?? null)) return false;
  const f = (files ?? []).find((x) => normPath(x?.path) === normPath(tab.path));
  if (!f) return true;
  if (tab.side === "index") return !f.indexStatus;
  if (tab.side === "worktree") return !f.worktreeStatus;
  return false;
}

/** One changed file's identity as a `git status` read reports it: its path, both status
 *  letters and which halves exist. A commit, a stage or a discard changes this; a plain
 *  re-read of the same state does not, so a poll that finds it unchanged reloads nothing. */
export const changeStamp = (f) => JSON.stringify([
  normPath(f?.path), f?.indexStatus ?? null, f?.worktreeStatus ?? null, Boolean(f?.fresh), normPath(f?.from ?? ""),
]);

/** Absolute paths whose changed-file record differs between two status reads (`root` is the
 *  repository the records are relative to). A path that dropped out of the changes entirely
 *  counts too: its text was restored to HEAD, and an open tab of it is now out of date. A
 *  rename's old path is added only when that rename is new or changed, never on every read. */
export function changedPaths(root, before, after) {
  const key = (f) => normPath(f?.path);
  const was = new Map((before ?? []).filter((f) => key(f)).map((f) => [key(f), f]));
  const now = new Map((after ?? []).filter((f) => key(f)).map((f) => [key(f), f]));
  const out = new Set(), moved = [];
  for (const [p, f] of now) if (!was.has(p) || changeStamp(was.get(p)) !== changeStamp(f)) { out.add(p); moved.push(f); }
  for (const [p, f] of was) if (!now.has(p)) { out.add(p); moved.push(f); }
  for (const f of moved) if (f?.from) out.add(normPath(f.from));
  return [...out].filter(Boolean).map((p) => (root ? `${String(root).replace(/[/\\]+$/, "")}/${p}` : p));
}

/** A file tab whose text is cached but whose editor was released when we switched away
 *  needs its editor rebuilt on return. loadFile() only runs when text is null, so without
 *  this the tab sits at "Reading the file…" forever. Previews hold no editable text. */
export const needsEditor = (tab) => Boolean(tab && tab.kind === "file" && tab.text !== null && !tab.state && !tab.preview);

// Git's own words, without its hints (ac-git-graph's gitError).
export function gitError(result) {
  const lines = (result.stderr || result.stdout || "").split("\n").map((l) => l.trimEnd()).filter((l) => l && !l.startsWith("hint:"));
  return lines.slice(-6).join("\n") || `git exited with ${result.code}`;
}

const wideGlyph = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

/** Columns a line takes, counting a wide glyph as two. */
export function displayColumns(text) {
  let columns = text.length;
  for (const glyph of text.match(wideGlyph) ?? []) if (glyph.length === 1) columns++;
  return columns;
}

// Text draws a tab as nothing: pad each to the next 4-column stop.
export const untab = (text) => text.replace(/[^\t]*\t/g, (s) => s.slice(0, -1).padEnd((s.length - 1) - (s.length - 1) % 4 + 4));

/** Numbers each diff line once (`-` the old side, `+` and context the new), so a frame
 *  only draws the rows on screen. */
export function diffRows(lines) {
  let old = 0, next = 0;
  return lines.map((raw) => {
    const line = raw.length > 4000 ? raw.slice(0, 4000) + "…" : raw;
    const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (match) { old = +match[1]; next = +match[2]; return { kind: "@", text: line }; }
    const ccMatch = /^@@@ -\d+(?:,\d+)? -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (ccMatch) { old = +ccMatch[1]; next = +ccMatch[1]; return { kind: "@", text: line }; }
    const kind = line[0];
    if (kind === "-") return { kind, number: old++, text: untab(line.slice(1)) || " " };
    if (kind === "+") return { kind, number: next++, text: untab(line.slice(1)) || " " };
    if (kind === " ") { old++; return { kind, number: next++, text: untab(line.slice(1)) || " " }; }
    return { kind: "", text: line };
  });
}

/** A hunk's removed lines sit directly above the added ones, so pairing them in order
 *  reads as the edit: the first `-` faces the first `+`, and a run of either alone
 *  leaves the other side blank instead of shifting. */
export function sideBySide(rows) {
  const out = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    if (row.kind !== "-" && row.kind !== "+") {
      out.push(row.kind === " " ? { kind: "pair", left: row, right: row } : row);
      i++;
      continue;
    }
    const removed = [], added = [];
    while (i < rows.length && rows[i].kind === "-") removed.push(rows[i++]);
    while (i < rows.length && rows[i].kind === "+") added.push(rows[i++]);
    for (let n = 0; n < Math.max(removed.length, added.length); n++) out.push({ kind: "pair", left: removed[n] ?? null, right: added[n] ?? null });
  }
  return out;
}

/** The right-side overview ruler as continuous bars instead of one dash per changed row.
 *
 *  Each `row` is a row of the diff list (unified, or the aligned pairs). Its `kind` is
 *  "-"/"+" for a changed line, "@" for a hunk header, " " for context, or "pair" for a
 *  side-by-side row whose left/right are their own rows. A run of changed lines is one
 *  edit block: blank context lines *inside* it (a single edit spanning paragraphs) do not
 *  split it, only a stretch of real context lines does. Consecutive bins of the same run
 *  are merged, so a large edit paints one native element rather than hundreds.
 *
 *  `height` is the ruler's height in px; the returned bars use `{ top, height, mask }`
 *  in those same px (mask 1 = removed, 2 = added, 3 = both). `gapRows` is how many
 *  unchanged rows may sit between changed ones before a new block starts: an empty line
 *  is free, a real line of context costs one.
 */
export function diffMapBars(list, height, { gapRows = 3, minBar = 3, rowHeight = 19 } = {}) {
  const size = Math.max(1, Math.ceil(height));
  const totalRows = Math.max(list.length, height / rowHeight);
  const perRow = size / totalRows;
  const maskAt = (row) => {
    const lines = row.kind === "pair" ? [row.left, row.right].filter(Boolean) : [row];
    return (lines.some((r) => r.kind === "-") ? 1 : 0) | (lines.some((r) => r.kind === "+") ? 2 : 0);
  };
  // Each changed row covers `[row * perRow, (row+1) * perRow)` on the ruler. Walk the rows
  // in order, closing the current bar only when a real context gap has passed. Adjacent
  // bars of the same mask coalesce, so a run never shows seams between its bins.
  const bars = [];
  let cur = null, gap = 0;
  for (let i = 0; i < list.length; i++) {
    const mask = maskAt(list[i]);
    if (!mask) {
      // An empty line weighs nothing (an edit spans paragraphs); a line of real context
      // counts toward the gap that ends a block.
      if (cur) gap += list[i].kind === " " && !list[i].text?.trim() ? 0 : 1;
      continue;
    }
    if (cur && (gap > gapRows || cur.mask !== mask)) {
      bars.push(cur);
      cur = null;
    }
    gap = 0;
    const top = Math.floor(i * perRow), bottom = Math.ceil((i + 1) * perRow);
    if (!cur) cur = { top, bottom, mask };
    else cur.bottom = bottom;
  }
  if (cur) bars.push(cur);
  // Also merge bars that ended up overlapping or touching after pixel rounding.
  const merged = [];
  for (const b of bars) {
    const last = merged[merged.length - 1];
    if (last && last.mask === b.mask && b.top <= last.bottom + 1) last.bottom = b.bottom;
    else merged.push({ ...b });
  }
  return merged.map((b) => ({
    top: b.top,
    height: Math.max(minBar, b.bottom - b.top),
    mask: b.mask,
  }));
}

/** A diff's text as the unified rows and the aligned ones, in one pass: the aligned
 *  rows are built once, not on every frame's list slice. */
export function readDiff(text) {
  const all = text.replace(/\n$/, "").split("\n"), first = all.findIndex((l) => l.startsWith("@@"));
  const rows = first < 0 ? [] : diffRows(all.slice(first, first + 3000));
  return { rows, pairs: sideBySide(rows) };
}

// ---- syntax, for a diff row

// Words a language colors, per family. Kept to what a diff needs: a token that is not here
// draws in the foreground, which is also what an unknown language gets.
const KEYWORDS = {
  js: "await async break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static switch this throw try typeof var void while with yield interface type enum implements readonly declare namespace as satisfies abstract public private protected get set",
  go: "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any comparable",
  rust: "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while",
  python: "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self",
  c: "auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false NULL nullptr class public private protected virtual override namespace template typename using new delete try catch throw",
  java: "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var true false null",
  kotlin: "as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while",
  ruby: "alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield",
  php: "abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile extends final finally fn for foreach function global goto if implements include instanceof insteadof interface isset list match namespace new null or print private protected public readonly require return static switch throw trait true false try unset use var while yield",
  sql: "add all alter and any as asc begin between by case cast check column commit constraint create cross database default delete desc distinct drop else end exists foreign from full grant group having in index inner insert into is join key left like limit not null on or order outer primary references right rollback select set table then to transaction union unique update values view when where",
  lua: "and break do else elseif end false for function goto if in local nil not or repeat return then true until while self",
  sh: "if then else elif fi for while do done case esac function return in export local readonly declare unset shift source eval exec exit set trap",
  yaml: "true false null yes no on off",
};
// Where the words above live: a file's extension, as the Languages table in main.js names them.
const FAMILY = {
  js: "js", mjs: "js", cjs: "js", jsx: "js", ts: "js", mts: "js", cts: "js", tsx: "js",
  go: "go", rs: "rust", py: "python", c: "c", h: "c", cpp: "c", cc: "c", hpp: "c", m: "c",
  java: "java", kt: "kotlin", kts: "kotlin", rb: "ruby", php: "php", sql: "sql", lua: "lua",
  sh: "sh", bash: "sh", zsh: "sh", yaml: "yaml", yml: "yaml", toml: "yaml", json: "yaml", jsonc: "yaml",
};
// The words, as sets, made once: a diff of a big file asks for the same family thousands of times.
const WORDS = Object.fromEntries(Object.entries(KEYWORDS).map(([name, words]) => [name, new Set(words.split(" "))]));
const BOOLEANS = {
  js: new Set(["true", "false"]),
  go: new Set(["true", "false"]),
  rust: new Set(["true", "false"]),
  python: new Set(["True", "False"]),
  c: new Set(["true", "false"]),
  java: new Set(["true", "false"]),
  kotlin: new Set(["true", "false"]),
  ruby: new Set(["true", "false"]),
  php: new Set(["true", "false"]),
  sql: new Set(["true", "false"]),
  lua: new Set(["true", "false"]),
  sh: new Set(["true", "false"]),
  yaml: new Set(["true", "false", "yes", "no", "on", "off"]),
};
const CONSTANTS = {
  js: new Set(["null", "undefined", "NaN", "Infinity"]),
  go: new Set(["nil", "iota"]),
  python: new Set(["None"]),
  c: new Set(["NULL", "nullptr"]),
  java: new Set(["null"]),
  kotlin: new Set(["null"]),
  ruby: new Set(["nil"]),
  php: new Set(["null"]),
  sql: new Set(["null"]),
  lua: new Set(["nil"]),
  yaml: new Set(["null"]),
};
const BUILTIN_TYPES = {};
const REGEX_PRE_WORDS = new Set(["return", "throw", "case", "in", "of", "typeof", "void", "delete", "await", "yield", "else", "do"]);
// How a family opens a comment: `#`, `--`, or the C pair `//` and `/*`.
const HASH_COMMENT = new Set(["python", "ruby", "sh", "yaml"]);
const DASH_COMMENT = new Set(["sql", "lua"]);
const PUNCTUATION = new Set("(){}[];,".split(""));
const OPERATORS = new Set("+-*/%=<>!&|^~?:.".split(""));
const NUMERAL = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?[a-zA-Z_]?)$/;

/** The family a path's syntax belongs to, or null for a file we leave plain. */
export function familyOf(path) {
  const name = String(path ?? "").split("/").pop();
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  return FAMILY[ext] ?? null;
}

/** One line as spans: `{ kind, text }`, kind one of keyword, string, comment, number,
 *  function, type, variable, boolean, constant, operator, punctuation.
 *
 *  Pass `state = { inComment: false }` across lines of a whole file to keep multi-line
 *  block comments colored consistently; single-row callers (diffs) omit it. */
export function tokenize(text, family, state = null) {
  if (!family || !WORDS[family]) return [{ kind: null, text }];
  const words = WORDS[family], bools = BOOLEANS[family], consts = CONSTANTS[family], builtinTypes = BUILTIN_TYPES[family];
  const hash = HASH_COMMENT.has(family), dash = DASH_COMMENT.has(family), out = [];
  let i = 0;
  let prevToken = null;
  const push = (kind, slice) => {
    if (!slice) return;
    out.push({ kind, text: slice });
    if (kind !== null) prevToken = { kind, text: slice };
  };
  if (state?.inBacktick && (family === "go" || family === "js")) {
    let j = 0, closed = false;
    while (j < text.length) {
      if (family === "js" && text[j] === "\\") { j += 2; continue; }
      if (text[j] === "`") { j++; closed = true; break; }
      j++;
    }
    push("string", text.slice(0, j));
    if (!closed) return out;
    state.inBacktick = false;
    i = j;
  }
  if (state?.inComment && !hash && !dash) {
    const closeAt = text.indexOf("*/", i);
    if (closeAt < 0) { push("comment", text.slice(i)); return out; }
    push("comment", text.slice(i, closeAt + 2));
    state.inComment = false;
    i = closeAt + 2;
  }
  while (i < text.length) {
    const ch = text[i], at = text.slice(i);
    // Block comments (`/* ... */`): close on the same line when present, else carry state across lines.
    if (!hash && !dash && ch === "/" && text[i + 1] === "*") {
      const closeAt = text.indexOf("*/", i + 2);
      if (closeAt < 0) {
        if (state) state.inComment = true;
        push("comment", at);
        break;
      }
      push("comment", text.slice(i, closeAt + 2));
      i = closeAt + 2;
      continue;
    }
    // Line comments: `#` in the shells and the hashed formats, `--` in sql/lua, `//` in the rest.
    const opensLineComment = hash ? ch === "#"
      : dash ? ch === "-" && text[i + 1] === "-"
      : ch === "/" && text[i + 1] === "/";
    if (opensLineComment) { push("comment", at); break; }
    // JS/TS regex literals (`/pattern/flags`) after an operator, opening punctuation, or prefix keyword.
    if (family === "js" && ch === "/") {
      const canRegex = !prevToken
        || prevToken.kind === "operator"
        || (prevToken.kind === "punctuation" && prevToken.text !== ")" && prevToken.text !== "]")
        || (prevToken.kind === "keyword" && REGEX_PRE_WORDS.has(prevToken.text));
      if (canRegex) {
        let j = i + 1, inClass = false, closed = false;
        while (j < text.length) {
          const c = text[j];
          if (c === "\\") { j += 2; continue; }
          if (c === "[") { inClass = true; j++; continue; }
          if (c === "]" && inClass) { inClass = false; j++; continue; }
          if (c === "/" && !inClass) { j++; closed = true; break; }
          j++;
        }
        if (closed && j > i + 1) {
          while (j < text.length && /[dgimsuvy]/.test(text[j])) j++;
          push("string", text.slice(i, j));
          i = j;
          continue;
        }
      }
    }
    // Strings: the quote, the escapes inside it, and its end on this row or at its end.
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1, closed = false;
      while (j < text.length) {
        if (!(family === "go" && ch === "`") && text[j] === "\\") { j += 2; continue; }
        if (text[j] === ch) { j++; closed = true; break; }
        j++;
      }
      if (!closed && ch === "`" && state && (family === "go" || family === "js")) {
        state.inBacktick = true;
      }
      push("string", text.slice(i, j)); i = j;
      continue;
    }
    if (ch === " " || ch === "\t") { let j = i; while (text[j] === " " || text[j] === "\t") j++; push(null, text.slice(i, j)); i = j; continue; }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[0-9a-zA-Z_.]/.test(text[j])) j++;
      const slice = text.slice(i, j);
      push(NUMERAL.test(slice) ? "number" : "variable", slice); i = j;
      continue;
    }
    if (/[A-Za-z_$@]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j])) j++;
      // Bindings, interpolations and Go's pointers read as names above their own names.
      let start = i;
      if (ch === "@" || ch === "$") start = i + 1;
      const word = text.slice(start, j);
      const after = text.slice(j).replace(/^\s+/, "");
      const afterDot = prevToken?.kind === "operator" && prevToken.text === ".";
      const isCall = after[0] === "(" || (after[0] === "[" && /^\[[^\]\n]+\]\s*\(/.test(after));
      const goTypeName = family === "go" && !isCall && (
        (prevToken?.kind === "keyword" && prevToken.text === "type")
        || (prevToken?.kind === "operator" && prevToken.text === "*")
        || (prevToken?.kind === "punctuation" && prevToken.text === "]")
        || (afterDot && /^[A-Z]/.test(word))
        || (prevToken?.kind === "variable" && !afterDot && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(word) && (after === "" || after.startsWith("//") || after.startsWith("/*")))
      );
      const kind = bools?.has(word) ? "boolean"
        : consts?.has(word) ? "constant"
        : words.has(word) ? "keyword"
        : isCall ? "function"
        : goTypeName ? null
        : (!afterDot && builtinTypes?.has(word)) ? "type"
        : /^[A-Z][A-Z0-9_]+$/.test(word) ? "constant"
        : (!afterDot && family !== "js" && family !== "go" && /^[A-Z][a-z]/.test(word)) ? "type"
        : "variable";
      if (start > i) push(null, text.slice(i, start));
      push(kind, word); i = j;
      continue;
    }
    if (PUNCTUATION.has(ch)) { push("punctuation", ch); i++; continue; }
    if (OPERATORS.has(ch)) { push("operator", ch); i++; continue; }
    push(null, ch); i++;
  }
  return out;
}

// ---- Markdown, for a diff of a page

// A Markdown row colors by what it is: a heading, a quote, a list bullet, a fenced code
// block's contents, and inside a line its `code`, **strong**, _emphasis_ and [links](url).
// There are no keywords to look up, so this is its own small reader rather than FAMILY's.
const MD_EXT = new Set(["md", "markdown", "mdx"]);
const MD_FENCE = /^\s*(```+|~~~+)/;
const MD_HEADING = /^\s{0,3}(#{1,6})\s/;
const MD_QUOTE = /^\s{0,3}>\s?/;
const MD_BULLET = /^(\s*)([-*+]|\d{1,9}[.)])\s/;

/** True for a path this reader handles. */
export const isMarkdownPath = (path) => MD_EXT.has(String(path ?? "").split(".").pop()?.toLowerCase() ?? "");

/** One Markdown line as spans, using the same `{ kind, text }` shape as `tokenize` so the
 *  diff draws it with no special case. `inFence` is the fence the previous rows opened (or
 *  null), and the returned `inFence` continues it: a fence is the one piece of Markdown that
 *  spans rows, and a diff of a page should color a code block as a code block.
 *
 *  Only the opening fence's language matters, and only for saying "this is code": the code
 *  inside is drawn in one color, because re-tokenizing it as another language would put a
 *  second language's keywords in a Markdown diff and read as noise. */
export function markdownRow(text, inFence = null) {
  const fence = MD_FENCE.exec(text);
  if (fence) return { spans: [{ kind: "punctuation", text }], inFence: inFence ? null : fence[1][0] };
  if (inFence) {
    // A block that closes on its own line ends the fence; anything else is code.
    const closes = MD_FENCE.exec(text);
    return { spans: [{ kind: "code", text }], inFence: closes ? null : inFence };
  }
  const out = [];
  const push = (kind, slice) => { if (slice) out.push({ kind, text: slice }); };
  let rest = text;
  const heading = MD_HEADING.exec(rest);
  if (heading) {
    push("keyword", heading[0]);
    rest = rest.slice(heading[0].length);
  } else {
    const quote = MD_QUOTE.exec(rest);
    if (quote) { push("comment", quote[0]); rest = rest.slice(quote[0].length); }
    const bullet = MD_BULLET.exec(rest);
    if (bullet) { push("punctuation", bullet[0]); rest = rest.slice(bullet[0].length); }
  }
  // Inside the line: `code` first, then links, then the emphasis pairs around them, so a
  // `code span` holding an asterisk is not read as emphasis.
  const INLINE = /(`[^`]*`)|(\[[^\]]*\]\([^)]*\))|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*]+\*)|(_[^_]+_)/g;
  let at = 0, m;
  while ((m = INLINE.exec(rest))) {
    push(null, rest.slice(at, m.index));
    const kind = m[1] ? "string" : m[2] ? "link" : m[3] || m[4] ? "strong" : "emphasis";
    push(kind, m[0]);
    at = m.index + m[0].length;
  }
  push(null, rest.slice(at));
  return { spans: out.length ? out : [{ kind: null, text }], inFence };
}

function isHighSurrogate(c) { return c >= 0xd800 && c <= 0xdbff; }
function isLowSurrogate(c) { return c >= 0xdc00 && c <= 0xdfff; }

function clampSurrogate(text, pos) {
  if (pos > 0 && pos < text.length && isLowSurrogate(text.charCodeAt(pos)) && isHighSurrogate(text.charCodeAt(pos - 1))) {
    return pos - 1;
  }
  return pos;
}

function prevCharOffset(text, pos) {
  if (pos <= 0) return 0;
  if (pos >= 2 && text[pos - 1] === "\n" && text[pos - 2] === "\r") return pos - 2;
  if (pos >= 2 && isLowSurrogate(text.charCodeAt(pos - 1)) && isHighSurrogate(text.charCodeAt(pos - 2))) return pos - 2;
  return pos - 1;
}

function nextCharOffset(text, pos) {
  if (pos >= text.length) return text.length;
  if (pos + 1 < text.length && text[pos] === "\r" && text[pos + 1] === "\n") return pos + 2;
  if (pos + 1 < text.length && isHighSurrogate(text.charCodeAt(pos)) && isLowSurrogate(text.charCodeAt(pos + 1))) return pos + 2;
  return pos + 1;
}

function lineStartOffset(text, pos) {
  if (pos <= 0) return 0;
  const idx = text.lastIndexOf("\n", pos - 1);
  return idx === -1 ? 0 : idx + 1;
}

function lineEndOffset(text, pos) {
  let idx = text.indexOf("\n", pos);
  if (idx === -1) idx = text.length;
  if (idx > 0 && text[idx - 1] === "\r") idx--;
  return idx;
}

/**
 * Compute the cursor move or text replacement for an Emacs-style keybinding
 * inside the file editor. Offsets are UTF-16 code units, matching EditorState.
 */
export function emacsEdit(text, sel, op, opts = {}) {
  const lo = Math.min(sel.start, sel.end);
  const hi = Math.max(sel.start, sel.end);
  const hasSel = lo !== hi;

  if (op === "b") return { cursor: hasSel ? lo : prevCharOffset(text, lo), goalCol: null };
  if (op === "f") return { cursor: hasSel ? hi : nextCharOffset(text, hi), goalCol: null };
  if (op === "a") return { cursor: lineStartOffset(text, lo), goalCol: null };
  if (op === "e") return { cursor: lineEndOffset(text, hi), goalCol: null };

  if (op === "p") {
    const ls = lineStartOffset(text, lo);
    const goalCol = opts.goalCol ?? (lo - ls);
    if (ls === 0) return { cursor: 0, goalCol };
    const prevEnd = (ls >= 2 && text[ls - 2] === "\r") ? ls - 2 : ls - 1;
    const prevStart = lineStartOffset(text, prevEnd);
    return { cursor: clampSurrogate(text, Math.min(prevEnd, prevStart + goalCol)), goalCol };
  }

  if (op === "n") {
    const ls = lineStartOffset(text, hi);
    const goalCol = opts.goalCol ?? (hi - ls);
    const nl = text.indexOf("\n", hi);
    if (nl === -1) return { cursor: text.length, goalCol };
    const nextStart = nl + 1;
    const nextEnd = lineEndOffset(text, nextStart);
    return { cursor: clampSurrogate(text, Math.min(nextEnd, nextStart + goalCol)), goalCol };
  }

  if (opts.readonly) return null;

  if (op === "h") {
    const from = hasSel ? lo : prevCharOffset(text, lo);
    const to = hasSel ? hi : lo;
    if (from === to) return null;
    return { replace: { start: from, end: to, text: "", cursor: from }, goalCol: null };
  }

  if (op === "d") {
    const from = lo;
    const to = hasSel ? hi : nextCharOffset(text, lo);
    if (from === to) return null;
    return { replace: { start: from, end: to, text: "", cursor: from }, goalCol: null };
  }

  if (op === "k") {
    const le = lineEndOffset(text, lo);
    const to = lo < le ? le : nextCharOffset(text, lo);
    if (lo === to) return null;
    return {
      replace: { start: lo, end: to, text: "", cursor: lo },
      goalCol: null,
      killRing: text.slice(lo, to),
    };
  }

  if (op === "u") {
    const ls = lineStartOffset(text, lo);
    if (lo === ls) return null;
    return {
      replace: { start: ls, end: lo, text: "", cursor: ls },
      goalCol: null,
      killRing: text.slice(ls, lo),
    };
  }

  if (op === "w") {
    if (hasSel) {
      return {
        replace: { start: lo, end: hi, text: "", cursor: lo },
        goalCol: null,
        killRing: text.slice(lo, hi),
      };
    }
    if (lo === 0) return null;
    let i = lo;
    if (text[i - 1] === "\n") {
      i = prevCharOffset(text, i);
    } else {
      while (i > 0 && /[ \t]/.test(text[i - 1])) i--;
      while (i > 0 && !/[ \t\r\n]/.test(text[i - 1])) i--;
    }
    const from = clampSurrogate(text, i);
    return {
      replace: { start: from, end: lo, text: "", cursor: from },
      goalCol: null,
      killRing: text.slice(from, lo),
    };
  }

  if (op === "y") {
    const kr = opts.killRing ?? "";
    if (!kr) return null;
    return { replace: { start: lo, end: hi, text: kr, cursor: lo + kr.length }, goalCol: null };
  }

  if (op === "t") {
    const ls = lineStartOffset(text, lo);
    const le = lineEndOffset(text, lo);
    if (lo <= ls || le - ls < 2) return null;
    const p2End = lo >= le ? le : nextCharOffset(text, lo);
    const p1End = prevCharOffset(text, p2End);
    const p1Start = prevCharOffset(text, p1End);
    const c1 = text.slice(p1Start, p1End);
    const c2 = text.slice(p1End, p2End);
    return { replace: { start: p1Start, end: p2End, text: c2 + c1, cursor: p2End }, goalCol: null };
  }

  return null;
}

export const COMMIT_HISTORY_STORE = "ac-workspace.commit-history.v1";
const COMMIT_HISTORY_LIMIT = 50;

/** Prepend a newly committed message to `messages` (newest first), deduplicating
 *  any earlier exact match and capping the list at `limit`. */
export function recordCommitMessage(messages, message, limit = COMMIT_HISTORY_LIMIT) {
  const msg = String(message ?? "").trim();
  const list = Array.isArray(messages) ? messages.filter((m) => typeof m === "string" && m.length > 0) : [];
  if (!msg) return list;
  return [msg, ...list.filter((m) => m !== msg)].slice(0, Math.max(1, limit));
}

/** Parse the persisted `{ [repoKey]: string[] }` commit history map from localStorage. */
export function readCommitHistoryMap(raw) {
  let v;
  try { v = JSON.parse(raw ?? "{}"); } catch { v = {}; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out = {};
  for (const [k, arr] of Object.entries(v)) {
    if (!Array.isArray(arr)) continue;
    const clean = arr.filter((m) => typeof m === "string" && m.trim().length > 0);
    if (clean.length) out[k] = clean.slice(0, COMMIT_HISTORY_LIMIT);
  }
  return out;
}

/** Step through previous commit subjects (`messages`, newest first) with `"up"` and `"down"`,
 *  saving the user's unsent `draft` when leaving index `-1` and restoring it on `"down"`
 *  past index `0`. Returns `{ index, draft, text }` or `null` when nothing changes. */
export function stepCommitHistory(state, direction, messages, currentValue) {
  const list = (messages ?? []).filter(Boolean);
  let index = state?.index ?? -1;
  let draft = state?.draft ?? "";
  if (direction === "up") {
    if (!list.length) return null;
    if (index < 0) {
      draft = currentValue ?? "";
      index = 0;
    } else if (index < list.length - 1) {
      index += 1;
    }
    return { index, draft, text: list[index] };
  }
  if (direction === "down") {
    if (index < 0) return null;
    if (index > 0 && list.length > 0) {
      index = Math.min(index - 1, list.length - 1);
      return { index, draft, text: list[index] };
    }
    return { index: -1, draft: "", text: draft };
  }
  return null;
}
