// Git merge conflict marker parsing and resolution helpers for the editor.
// Pure functions: no GPUI or Herdr host calls.

const START_RE = /^<<<<<<<(?: (.*))?\r?$/;
const BASE_RE = /^\|\|\|\|\|\|\|(?: (.*))?\r?$/;
const SEP_RE = /^=======\r?$/;
const END_RE = /^>>>>>>>(?: (.*))?\r?$/;

/** Parse Git conflict blocks (`<<<<<<<` ... `=======` ... `>>>>>>>`, including `diff3` `|||||||`).
 *  Returns an array of `{ index, startOffset, endOffset, endWithNlOffset, startLine, endLine,
 *  oursLabel, theirsLabel, oursText, theirsText, eol }`. */
export function parseConflicts(text) {
  const src = String(text ?? "");
  if (!src.includes("<<<<<<<")) return [];
  const out = [];
  let pos = 0, lineNo = 0;
  let cur = null;

  while (pos <= src.length) {
    const nl = src.indexOf("\n", pos);
    const lineEnd = nl < 0 ? src.length : nl;
    const rawLine = src.slice(pos, lineEnd);
    const hasNl = nl >= 0;
    const nextPos = hasNl ? nl + 1 : src.length + 1;

    if (!cur) {
      const m = START_RE.exec(rawLine);
      if (m) {
        cur = {
          index: out.length,
          startOffset: pos,
          startLine: lineNo,
          oursLabel: (m[1] ?? "").trim(),
          theirsLabel: "",
          eol: rawLine.endsWith("\r") ? "\r\n" : "\n",
          section: "ours",
          oursLines: [],
          theirsLines: [],
        };
      }
    } else if (cur.section === "ours") {
      if (BASE_RE.test(rawLine)) {
        cur.section = "base";
      } else if (SEP_RE.test(rawLine)) {
        cur.section = "theirs";
      } else {
        cur.oursLines.push(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine);
      }
    } else if (cur.section === "base") {
      if (SEP_RE.test(rawLine)) {
        cur.section = "theirs";
      }
    } else if (cur.section === "theirs") {
      const m = END_RE.exec(rawLine);
      if (m) {
        cur.theirsLabel = (m[1] ?? "").trim();
        cur.endOffset = lineEnd;
        cur.endWithNlOffset = hasNl ? nl + 1 : lineEnd;
        cur.endLine = lineNo;
        cur.oursText = cur.oursLines.join(cur.eol);
        cur.theirsText = cur.theirsLines.join(cur.eol);
        out.push({
          index: cur.index,
          startOffset: cur.startOffset,
          endOffset: cur.endOffset,
          endWithNlOffset: cur.endWithNlOffset,
          startLine: cur.startLine,
          endLine: cur.endLine,
          oursLabel: cur.oursLabel,
          theirsLabel: cur.theirsLabel,
          oursText: cur.oursText,
          theirsText: cur.theirsText,
          hasOurs: cur.oursLines.length > 0,
          hasTheirs: cur.theirsLines.length > 0,
          eol: cur.eol,
        });
        cur = null;
      } else {
        cur.theirsLines.push(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine);
      }
    }

    if (!hasNl) break;
    pos = nextPos;
    lineNo++;
  }
  return out;
}

/** Build the replacement text for one conflict block and choice (`"ours" | "theirs" | "both"`). */
function replacementFor(conflict, choice, trailingNl) {
  const nl = conflict.eol ?? "\n";
  let body = "";
  if (choice === "ours") body = conflict.hasOurs ? conflict.oursText : "";
  else if (choice === "theirs") body = conflict.hasTheirs ? conflict.theirsText : "";
  else if (choice === "both") {
    if (conflict.hasOurs && conflict.hasTheirs) body = `${conflict.oursText}${nl}${conflict.theirsText}`;
    else body = conflict.hasOurs ? conflict.oursText : conflict.hasTheirs ? conflict.theirsText : "";
  }
  if (!body) return "";
  return trailingNl ? `${body}${nl}` : body;
}

/** Compute a single-conflict replacement edit `{ start, end, text, cursorStart, cursorEnd }`. */
export function conflictResolutionEdit(text, conflict, choice) {
  if (!conflict) return null;
  const trailingNl = conflict.endWithNlOffset > conflict.endOffset;
  const replacement = replacementFor(conflict, choice, trailingNl);
  return {
    start: conflict.startOffset,
    end: conflict.endWithNlOffset,
    text: replacement,
    cursorStart: conflict.startOffset,
    cursorEnd: conflict.startOffset,
  };
}

/** Resolve every conflict in `text` with `choice` (`"ours" | "theirs" | "both"`). */
export function resolveAllConflictsText(text, choice) {
  const conflicts = parseConflicts(text);
  if (!conflicts.length) return { text, count: 0 };
  let next = text;
  for (let i = conflicts.length - 1; i >= 0; i--) {
    const edit = conflictResolutionEdit(next, conflicts[i], choice);
    if (!edit) continue;
    next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
  }
  return { text: next, count: conflicts.length };
}

/** Pick the conflict index the cursor is inside, or the next conflict after it. */
export function activeConflictIndex(conflicts, cursorOffset = 0) {
  if (!conflicts?.length) return -1;
  for (let i = 0; i < conflicts.length; i++) {
    const c = conflicts[i];
    if (cursorOffset >= c.startOffset && cursorOffset <= c.endWithNlOffset) return i;
    if (c.startOffset > cursorOffset) return i;
  }
  return 0;
}
