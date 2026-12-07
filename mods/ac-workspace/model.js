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
  go: "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false iota make new len cap append panic recover",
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
 *  function, type, operator, punctuation. Anything else (a name, a space) has no kind and
 *  draws in the row's own text color, so the diff's backgrounds still read as a diff.
 *
 *  A row is tokenized on its own, so a block comment or a template literal that spans rows
 *  colors only where it opens: a false positive that keeps the list cheap enough to do for
 *  every row on screen and needs no state carried between rows. */
export function tokenize(text, family) {
  if (!family || !WORDS[family]) return [{ kind: null, text }];
  const words = WORDS[family], hash = HASH_COMMENT.has(family), dash = DASH_COMMENT.has(family), out = [];
  let i = 0;
  const push = (kind, slice) => { if (slice) out.push({ kind, text: slice }); };
  while (i < text.length) {
    const ch = text[i], at = text.slice(i);
    // Comments: `#` in the shells and the hashed formats, `//` and `/* */` in the rest.
    const opensComment = hash ? ch === "#"
      : dash ? ch === "-" && text[i + 1] === "-"
      : ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*");
    if (opensComment) { push("comment", at); break; }
    // Strings: the quote, the escapes inside it, and its end on this row or at its end.
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "\\") { j += 2; continue; }
        if (text[j] === ch) { j++; break; }
        j++;
      }
      push("string", text.slice(i, j)); i = j;
      continue;
    }
    if (ch === " " || ch === "\t") { let j = i; while (text[j] === " " || text[j] === "\t") j++; push(null, text.slice(i, j)); i = j; continue; }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[0-9a-zA-Z_.]/.test(text[j])) j++;
      const slice = text.slice(i, j);
      push(NUMERAL.test(slice) ? "number" : null, slice); i = j;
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
      const kind = words.has(word) ? "keyword"
        : after[0] === "(" ? "function"
        : /^[A-Z][a-z]/.test(word) || /^[A-Z]{2,}/.test(word) ? "type"
        : null;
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
