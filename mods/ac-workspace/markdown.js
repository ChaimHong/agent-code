// Pure Markdown language features for ac-workspace:
// - Smart Enter continuation (bullet/ordered/task lists, blockquotes, empty-item exit)
// - Inline formatting & task checkbox toggling
// - Hierarchical Outline parsing & active heading tracking
// - Link & file target parsing / resolution (standard links, ref links, wikilinks, #anchors, #Llines)
//
// Kept pure (no `herdr` or `gpui-base` imports) so it can be unit-tested in Node.

export function lineBoundsAt(text, offset) {
  const pos = Math.max(0, Math.min(offset, text.length));
  const start = text.lastIndexOf("\n", pos - 1) + 1;
  let end = text.indexOf("\n", pos);
  if (end < 0) end = text.length;
  if (end > start && text[end - 1] === "\r") end -= 1;
  return { start, end, line: text.slice(start, end) };
}

function isInsideCodeFence(text, upToOffset) {
  const prefix = text.slice(0, Math.max(0, upToOffset));
  const lines = prefix.split(/\r?\n/);
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const m = trimmed.match(/^(`{3,}|~{3,})/);
    if (!m) continue;
    const ch = m[1][0];
    const len = m[1].length;
    if (!fence) {
      fence = { ch, len };
    } else if (fence.ch === ch && len >= fence.len && trimmed.slice(len).trim() === "") {
      fence = null;
    }
  }
  return fence !== null;
}

// Given the text before a change (`prevText`), the text after (`nextText`), and the cursor
// offset after the change (`cursor`), detects if the user just pressed Enter and returns
// `{ start, end, text, cursor }` to apply via `set_selected_range` + `replace`, or `null`.
export function markdownEnterEdit(prevText, nextText, cursor) {
  if (typeof prevText !== "string" || typeof nextText !== "string") return null;
  if (typeof cursor !== "number" || cursor <= 0 || cursor > nextText.length) return null;
  const delta = nextText.length - prevText.length;
  if (delta <= 0) return null;
  const insStart = cursor - delta;
  if (insStart < 0) return null;
  if (nextText.slice(0, insStart) !== prevText.slice(0, insStart)) return null;
  if (nextText.slice(cursor) !== prevText.slice(insStart)) return null;

  const inserted = nextText.slice(insStart, cursor);
  if (!/^\r?\n[ \t]*$/.test(inserted)) return null;

  const nlIdx = nextText.lastIndexOf("\n", cursor - 1);
  if (nlIdx < 0) return null;
  const curLineStart = nlIdx + 1;
  const prevEnd = nlIdx > 0 && nextText[nlIdx - 1] === "\r" ? nlIdx - 1 : nlIdx;
  const prevLineStart = nextText.lastIndexOf("\n", Math.max(0, prevEnd - 1)) + 1;
  if (prevEnd < prevLineStart) return null;

  if (isInsideCodeFence(nextText, prevLineStart)) return null;

  const prevLine = nextText.slice(prevLineStart, prevEnd);

  // 1. Task list: - [ ] / - [x] / * [ ] / + [ ]
  const taskMatch = prevLine.match(/^([ \t]*)([-*+]) \[([ xX])\](?: (.*))?$/);
  if (taskMatch) {
    const [, indent, marker, , body = ""] = taskMatch;
    if (body.trim() === "" && prevLine.endsWith(" ")) {
      return { start: prevLineStart, end: cursor, text: "", cursor: prevLineStart };
    }
    if (prevLine.match(/^([ \t]*)([-*+]) \[([ xX])\]$/)) {
      return { start: prevLineStart, end: cursor, text: "", cursor: prevLineStart };
    }
    const prefix = `${indent}${marker} [ ] `;
    return { start: curLineStart, end: cursor, text: prefix, cursor: curLineStart + prefix.length };
  }

  // 2. Unordered list: - / * / + (exclude horizontal rules like * * *)
  const ulMatch = prevLine.match(/^([ \t]*)([-*+]) (.*)$/);
  if (ulMatch && !/^[ \t]*(\*[ \t]*){3,}$/.test(prevLine) && !/^[ \t]*(-[ \t]*){3,}$/.test(prevLine)) {
    const [, indent, marker, body] = ulMatch;
    if (body.trim() === "") {
      return { start: prevLineStart, end: cursor, text: "", cursor: prevLineStart };
    }
    const prefix = `${indent}${marker} `;
    return { start: curLineStart, end: cursor, text: prefix, cursor: curLineStart + prefix.length };
  }

  // 3. Ordered list: 1. / 1)
  const olMatch = prevLine.match(/^([ \t]*)(\d+)([.)]) (.*)$/);
  if (olMatch) {
    const [, indent, numStr, delim, body] = olMatch;
    if (body.trim() === "") {
      return { start: prevLineStart, end: cursor, text: "", cursor: prevLineStart };
    }
    const prefix = `${indent}${Number(numStr) + 1}${delim} `;
    return { start: curLineStart, end: cursor, text: prefix, cursor: curLineStart + prefix.length };
  }

  // 4. Blockquote: > or > >
  const bqMatch = prevLine.match(/^([ \t]*(?:>[ \t]?)+)(.*)$/);
  if (bqMatch) {
    const [, rawPrefix, body] = bqMatch;
    if (body.trim() === "") {
      return { start: prevLineStart, end: cursor, text: "", cursor: prevLineStart };
    }
    const prefix = rawPrefix.endsWith(" ") || rawPrefix.endsWith("\t") ? rawPrefix : `${rawPrefix} `;
    return { start: curLineStart, end: cursor, text: prefix, cursor: curLineStart + prefix.length };
  }

  return null;
}

// Wrap or unwrap `marker` (e.g. "**", "*", "~~", "`") around the selection (or word at cursor).
// Returns `{ start, end, text, cursorStart, cursorEnd }`.
export function toggleMarkdownWrap(text, range, marker) {
  let start = Math.max(0, Math.min(range?.start ?? 0, text.length));
  let end = Math.max(start, Math.min(range?.end ?? start, text.length));
  const mLen = marker.length;

  // If no selection, expand to word under cursor when inside one.
  if (start === end) {
    let ws = start;
    let we = end;
    while (ws > 0 && /[^\s`*_~[\]()#>]/.test(text[ws - 1])) ws--;
    while (we < text.length && /[^\s`*_~[\]()#>]/.test(text[we])) we++;
    if (we > ws) {
      start = ws;
      end = we;
    }
  }

  // Case A: markers sit immediately outside the selection.
  if (
    start >= mLen &&
    end + mLen <= text.length &&
    text.slice(start - mLen, start) === marker &&
    text.slice(end, end + mLen) === marker
  ) {
    const inner = text.slice(start, end);
    return {
      start: start - mLen,
      end: end + mLen,
      text: inner,
      cursorStart: start - mLen,
      cursorEnd: start - mLen + inner.length,
    };
  }

  // Case B: selection itself starts and ends with the marker.
  const selected = text.slice(start, end);
  if (selected.length >= mLen * 2 && selected.startsWith(marker) && selected.endsWith(marker)) {
    const inner = selected.slice(mLen, selected.length - mLen);
    return {
      start,
      end,
      text: inner,
      cursorStart: start,
      cursorEnd: start + inner.length,
    };
  }

  // Wrap!
  const wrapped = `${marker}${selected}${marker}`;
  if (selected.length === 0) {
    return {
      start,
      end,
      text: wrapped,
      cursorStart: start + mLen,
      cursorEnd: start + mLen,
    };
  }
  return {
    start,
    end,
    text: wrapped,
    cursorStart: start + mLen,
    cursorEnd: start + mLen + selected.length,
  };
}

// Insert `[selected](url)` or `[](url)` and place the selection on `url` (or inside `[]` if empty).
export function insertMarkdownLink(text, range) {
  const start = Math.max(0, Math.min(range?.start ?? 0, text.length));
  const end = Math.max(start, Math.min(range?.end ?? start, text.length));
  const selected = text.slice(start, end);
  if (selected && /^https?:\/\/\S+$/.test(selected)) {
    const out = `[](${selected})`;
    return { start, end, text: out, cursorStart: start + 1, cursorEnd: start + 1 };
  }
  const label = selected || "text";
  const out = `[${label}](url)`;
  const urlStart = start + 1 + label.length + 2;
  return { start, end, text: out, cursorStart: urlStart, cursorEnd: urlStart + 3 };
}

// Toggle task checkbox on all lines touched by `range`:
// - `- [ ] foo` -> `- [x] foo`
// - `- [x] foo` -> `- [ ] foo`
// - `- foo` -> `- [ ] foo`
// - `foo` -> `- [ ] foo`
export function toggleTaskCheckbox(text, range) {
  const start = Math.max(0, Math.min(range?.start ?? 0, text.length));
  const end = Math.max(start, Math.min(range?.end ?? start, text.length));
  const first = lineBoundsAt(text, start);
  const last = lineBoundsAt(text, end);
  const block = text.slice(first.start, last.end);
  const lines = block.split("\n");
  const updated = lines.map((raw) => {
    const cr = raw.endsWith("\r") ? "\r" : "";
    const line = cr ? raw.slice(0, -1) : raw;
    let m;
    if ((m = line.match(/^([ \t]*[-*+] )\[ \](.*)$/))) {
      return `${m[1]}[x]${m[2]}${cr}`;
    }
    if ((m = line.match(/^([ \t]*[-*+] )\[[xX]\](.*)$/))) {
      return `${m[1]}[ ]${m[2]}${cr}`;
    }
    if ((m = line.match(/^([ \t]*[-*+] )(.*)$/))) {
      return `${m[1]}[ ] ${m[2]}${cr}`;
    }
    if ((m = line.match(/^([ \t]*)(.*)$/))) {
      return `${m[1]}- [ ] ${m[2]}${cr}`;
    }
    return raw;
  });
  const nextBlock = updated.join("\n");
  const cursor = lines.length === 1 ? first.start + nextBlock.length : first.start;
  return {
    start: first.start,
    end: last.end,
    text: nextBlock,
    cursorStart: cursor,
    cursorEnd: lines.length === 1 ? cursor : first.start + nextBlock.length,
  };
}

export function slugifyHeading(title) {
  return String(title ?? "")
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function cleanHeadingTitle(raw) {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .trim();
}

// Parse ATX headings (`#` .. `######`), ignoring fenced code blocks and YAML frontmatter.
// Returns `{ level, title, rawTitle, slug, line, offset, endOffset }[]`.
export function parseMarkdownOutline(text) {
  if (!text) return [];
  const lines = text.split("\n");
  const headings = [];
  const slugCounts = new Map();
  let offset = 0;
  let fence = null;
  let inFrontmatter = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const lineLen = rawLine.length;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trimStart();

    if (i === 0 && trimmed === "---") {
      inFrontmatter = true;
      offset += lineLen + 1;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === "---" || trimmed === "...") inFrontmatter = false;
      offset += lineLen + 1;
      continue;
    }

    const fm = trimmed.match(/^(`{3,}|~{3,})/);
    if (fm) {
      const ch = fm[1][0];
      const len = fm[1].length;
      if (!fence) fence = { ch, len };
      else if (fence.ch === ch && len >= fence.len && trimmed.slice(len).trim() === "") fence = null;
      offset += lineLen + 1;
      continue;
    }
    if (fence) {
      offset += lineLen + 1;
      continue;
    }

    const hm = line.match(/^[ \t]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/);
    if (hm) {
      const level = hm[1].length;
      const rawTitle = hm[2].trim();
      const title = cleanHeadingTitle(rawTitle) || rawTitle;
      const baseSlug = slugifyHeading(title) || `heading-${i + 1}`;
      const seen = slugCounts.get(baseSlug) ?? 0;
      slugCounts.set(baseSlug, seen + 1);
      const slug = seen === 0 ? baseSlug : `${baseSlug}-${seen}`;
      headings.push({
        level,
        title,
        rawTitle,
        slug,
        line: i + 1,
        offset,
        endOffset: offset + line.length,
      });
    }

    offset += lineLen + 1;
  }
  return headings;
}

// Convert flat headings list into a nested tree `{ ...heading, id, children }[]`.
export function buildOutlineTree(headings) {
  const root = [];
  const stack = [];
  for (const h of headings) {
    const node = { ...h, id: `${h.line}:${h.offset}`, children: [] };
    while (stack.length && stack[stack.length - 1].level >= node.level) {
      stack.pop();
    }
    if (stack.length) stack[stack.length - 1].children.push(node);
    else root.push(node);
    stack.push(node);
  }
  return root;
}

// Flatten visible outline tree nodes given `collapsedIds` (Set of `node.id`).
export function flattenOutlineTree(tree, collapsedIds = new Set()) {
  const rows = [];
  const walk = (nodes, depth) => {
    for (const node of nodes) {
      const hasChildren = node.children.length > 0;
      const collapsed = hasChildren && collapsedIds.has(node.id);
      rows.push({ ...node, depth, hasChildren, collapsed });
      if (hasChildren && !collapsed) walk(node.children, depth + 1);
    }
  };
  walk(tree, 0);
  return rows;
}

// Index into `headings` of the heading enclosing `cursorOffset` (or -1 if before the first heading).
export function activeOutlineIndex(headings, cursorOffset) {
  if (!headings?.length || typeof cursorOffset !== "number") return -1;
  let best = -1;
  for (let i = 0; i < headings.length; i++) {
    if (headings[i].offset <= cursorOffset) best = i;
    else break;
  }
  return best;
}

function parseReferenceDefs(text) {
  const defs = new Map();
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^[ \t]{0,3}\[([^\]]+)\]:[ \t]*<?([^\s>]+)>?/);
    if (m) defs.set(m[1].trim().toLowerCase(), m[2].trim());
  }
  return defs;
}

// Parse a Markdown link, reference link, wikilink, autolink, or relative file path at `offset`.
// Returns `{ target, kind: "link" | "wikilink" | "path" }` or `null`.
export function parseMarkdownLinkAt(text, offset) {
  if (!text || typeof offset !== "number") return null;
  const { start, line } = lineBoundsAt(text, offset);
  const col = Math.max(0, Math.min(offset - start, line.length));

  // 1. Inline links: [label](target "title") or ![alt](target)
  const inlineRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const m of line.matchAll(inlineRe)) {
    const from = m.index, to = from + m[0].length;
    if (col >= from && col <= to) {
      return { target: m[1].replace(/^<|>$/g, ""), kind: "link" };
    }
  }

  // 2. Reference links: [label][ref] or [ref][]
  const refRe = /!?\[([^\]]+)\]\[([^\]]*)\]/g;
  for (const m of line.matchAll(refRe)) {
    const from = m.index, to = from + m[0].length;
    if (col >= from && col <= to) {
      const refKey = (m[2] || m[1]).trim().toLowerCase();
      const defs = parseReferenceDefs(text);
      const target = defs.get(refKey);
      if (target) return { target, kind: "link" };
    }
  }

  // 3. Wikilinks: [[page]], [[page#heading]], [[page|alias]]
  const wikiRe = /\[\[([^\]|]+?)(?:\|[^\]]*)?\]\]/g;
  for (const m of line.matchAll(wikiRe)) {
    const from = m.index, to = from + m[0].length;
    if (col >= from && col <= to) {
      return { target: m[1].trim(), kind: "wikilink" };
    }
  }

  // 4. Autolinks: <https://...> or <./file.md>
  const autoRe = /<((?:https?:\/\/|mailto:|\.{0,2}\/)[^\s>]+)>/g;
  for (const m of line.matchAll(autoRe)) {
    const from = m.index, to = from + m[0].length;
    if (col >= from && col <= to) {
      return { target: m[1], kind: "link" };
    }
  }

  // 5. Bare URLs: https://... or http://... (supports paths, query params, fragments)
  const urlRe = /https?:\/\/[^\s<>"'`\])]+(?:\([^\s<>"'`\])]*\)[^\s<>"'`\])]*)?/g;
  for (const m of line.matchAll(urlRe)) {
    const clean = m[0].replace(/[.,;:!?]+$/, "");
    const from = m.index, to = from + clean.length;
    if (col >= from && col <= to) {
      return { target: clean, kind: "link" };
    }
  }

  // 6. Bare file path token under cursor
  const tokenRe = /((?:\/|\.\.?\/)?[\w./-]+?\.[a-zA-Z0-9]+(?:#[\w.-]+)?)/g;
  for (const m of line.matchAll(tokenRe)) {
    const from = m.index, to = from + m[0].length;
    if (col >= from && col <= to) {
      return { target: m[1], kind: "path" };
    }
  }

  return null;
}

// Convert bare http(s):// URLs in Markdown prose to <url> autolinks so TextView.markdown
// renders them as clickable links, while leaving code blocks, inline code, and existing links intact.
export function linkifyMarkdownBareUrls(text) {
  if (!text || typeof text !== "string" || !text.includes("http")) return text ?? "";
  const lines = text.split("\n");
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) fence = marker[0];
      else if (fence === marker[0] && marker.length >= 3 && !fenceMatch[2].trim()) fence = null;
      continue;
    }
    if (fence) continue;
    if (/^\s{0,3}\[[^\]]+\]:\s+/.test(line)) continue;
    if (!line.includes("http://") && !line.includes("https://")) continue;

    // Preserve inline code (`...`), Markdown links/images (!?[...](...)), and <...> autolinks/tags.
    const tokenRe = /(`+[^`]*`+|!?\[[^\]]*\]\([^)]*\)|<(?:https?:\/\/[^>]+|[a-zA-Z/!][^>]*)>)|(https?:\/\/[^\s<>"'`\])]+(?:\([^\s<>"'`\])]*\)[^\s<>"'`\])]*)?)/g;
    lines[i] = line.replace(tokenRe, (full, preserved, bareUrl) => {
      if (preserved) return preserved;
      if (!bareUrl) return full;
      const clean = bareUrl.replace(/[.,;:!?]+$/, "");
      const trailing = bareUrl.slice(clean.length);
      return `<${clean}>${trailing}`;
    });
  }
  return lines.join("\n");
}

function normalizePosixPath(path) {
  const isAbs = path.startsWith("/");
  const parts = path.split("/");
  const out = [];
  for (const p of parts) {
    if (!p || p === ".") continue;
    if (p === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!isAbs) out.push("..");
    } else {
      out.push(p);
    }
  }
  return (isAbs ? "/" : "") + out.join("/");
}

// Resolve a Markdown link target relative to `currentPath` (and optional `root` for wikilinks).
// Returns:
// - `{ kind: "external", url }`
// - `{ kind: "anchor", slug, line }` (same-file jump)
// - `{ kind: "file", path, slug, line }`
export function resolveMarkdownTarget(currentPath, rawTarget, kind = "link", root = null) {
  if (!rawTarget || typeof rawTarget !== "string") return null;
  let target = rawTarget.trim();
  if (!target) return null;

  if (/^(https?:\/\/|mailto:)/i.test(target)) {
    return { kind: "external", url: target };
  }

  if (target.startsWith("file://")) {
    target = decodeURIComponent(target.slice("file://".length));
  }

  const hashIdx = target.indexOf("#");
  let filePart = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
  const fragment = hashIdx >= 0 ? target.slice(hashIdx + 1) : "";
  const lineMatch = fragment.match(/^L(\d+)$/i);
  const line = lineMatch ? Number(lineMatch[1]) : null;
  const slug = !line && fragment ? slugifyHeading(decodeURIComponent(fragment)) : null;

  if (!filePart) {
    return { kind: "anchor", slug, line };
  }

  if (kind === "wikilink" && !/\.[a-zA-Z0-9]+$/.test(filePart)) {
    filePart = `${filePart}.md`;
  }

  const isAbs = filePart.startsWith("/") || /^[A-Za-z]:[/\\]/.test(filePart);
  if (isAbs) {
    return { kind: "file", path: normalizePosixPath(filePart), slug, line };
  }

  const baseDir = kind === "wikilink" && root
    ? root.replace(/[/\\]+$/, "")
    : (currentPath || "").replace(/[/\\][^/\\]*$/, "");
  const joined = baseDir ? `${baseDir}/${filePart}` : filePart;
  return { kind: "file", path: normalizePosixPath(joined), slug, line };
}
