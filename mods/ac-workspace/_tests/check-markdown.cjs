const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Load ES module markdown.js into CommonJS test context.
const src = fs.readFileSync(path.join(__dirname, "../markdown.js"), "utf8")
  .replace(/export function /g, "function ");
const exportsList = [...src.matchAll(/^function (\w+)/gm)].map((m) => m[1]);
const mod = {};
vm.runInNewContext(
  src + "\n" + exportsList.map((n) => `this.${n} = ${n};`).join("\n"),
  mod,
  { filename: "markdown.js" }
);

const {
  markdownEnterEdit,
  toggleMarkdownWrap,
  insertMarkdownLink,
  toggleTaskCheckbox,
  parseMarkdownOutline,
  buildOutlineTree,
  flattenOutlineTree,
  activeOutlineIndex,
  parseMarkdownLinkAt,
  resolveMarkdownTarget,
  linkifyMarkdownBareUrls,
} = mod;

function applyEdit(text, edit) {
  return text.slice(0, edit.start) + edit.text + text.slice(edit.end);
}
const norm = (v) => JSON.parse(JSON.stringify(v));

// 1. Smart Enter: bullet, task, ordered, quote, empty-item exit, code fence
{
  const prev = "- first";
  const next = "- first\n";
  const e = markdownEnterEdit(prev, next, next.length);
  assert.ok(e);
  assert.equal(applyEdit(next, e), "- first\n- ");

  // Editor auto-indent (\n  ) must not double-indent
  const prevInd = "  * nested";
  const nextInd = "  * nested\n  ";
  const eInd = markdownEnterEdit(prevInd, nextInd, nextInd.length);
  assert.ok(eInd);
  assert.equal(applyEdit(nextInd, eInd), "  * nested\n  * ");

  // Task list (- [ ] and - [x] -> - [ ] )
  const prevTask = "  - [x] done";
  const nextTask = "  - [x] done\n  ";
  const eTask = markdownEnterEdit(prevTask, nextTask, nextTask.length);
  assert.ok(eTask);
  assert.equal(applyEdit(nextTask, eTask), "  - [x] done\n  - [ ] ");

  // Ordered list increments number
  const prevOl = "9. ninth";
  const nextOl = "9. ninth\n";
  const eOl = markdownEnterEdit(prevOl, nextOl, nextOl.length);
  assert.ok(eOl);
  assert.equal(applyEdit(nextOl, eOl), "9. ninth\n10. ");

  // Blockquote
  const prevBq = "> quote";
  const nextBq = "> quote\n";
  const eBq = markdownEnterEdit(prevBq, nextBq, nextBq.length);
  assert.ok(eBq);
  assert.equal(applyEdit(nextBq, eBq), "> quote\n> ");

  // Empty item clears prefix
  const emptyTask = "first\n- [ ] ";
  const emptyTaskNext = "first\n- [ ] \n";
  const eExit = markdownEnterEdit(emptyTask, emptyTaskNext, emptyTaskNext.length);
  assert.ok(eExit);
  assert.equal(applyEdit(emptyTaskNext, eExit), "first\n");
  assert.equal(eExit.cursor, 6);

  // Inside fenced code block -> null
  const fenced = "```md\n- not a list";
  const fencedNext = "```md\n- not a list\n";
  assert.equal(markdownEnterEdit(fenced, fencedNext, fencedNext.length), null);

  // Horizontal rule -> null
  const hr = "---";
  const hrNext = "---\n";
  assert.equal(markdownEnterEdit(hr, hrNext, hrNext.length), null);
}

// 2. Formatting & task checkbox
{
  const b1 = toggleMarkdownWrap("hello world", { start: 6, end: 11 }, "**");
  assert.equal(applyEdit("hello world", b1), "hello **world**");
  const b2 = toggleMarkdownWrap("hello **world**", { start: 8, end: 13 }, "**");
  assert.equal(applyEdit("hello **world**", b2), "hello world");

  const lnk = insertMarkdownLink("click here", { start: 6, end: 10 });
  assert.equal(applyEdit("click here", lnk), "click [here](url)");

  const t1 = toggleTaskCheckbox("- [ ] todo\n- plain", { start: 2, end: 15 });
  assert.equal(applyEdit("- [ ] todo\n- plain", t1), "- [x] todo\n- [ ] plain");
}

// 3. Outline hierarchy & active heading
{
  const doc = [
    "---",
    "title: Test",
    "# Not a heading in frontmatter",
    "---",
    "# Intro",
    "Some text",
    "## Setup",
    "```bash",
    "# Comment inside code",
    "```",
    "### Details",
    "## Intro",
  ].join("\n");

  const headings = parseMarkdownOutline(doc);
  assert.equal(headings.length, 4);
  assert.deepEqual(
    norm(headings.map((h) => [h.level, h.title, h.slug])),
    [
      [1, "Intro", "intro"],
      [2, "Setup", "setup"],
      [3, "Details", "details"],
      [2, "Intro", "intro-1"],
    ]
  );

  const tree = buildOutlineTree(headings);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].children.length, 2);
  assert.equal(tree[0].children[0].children.length, 1);

  const collapsed = new Set([tree[0].children[0].id]);
  const flat = flattenOutlineTree(tree, collapsed);
  assert.equal(flat.length, 3); // Intro, Setup (collapsed), Intro
  assert.equal(activeOutlineIndex(headings, doc.indexOf("### Details") + 2), 2);
}

// 4. Link parsing & resolution
{
  const doc = [
    "See [guide](./docs/guide.md#setup) and [ref][r1].",
    "Also [[architecture#overview|Arch]] and `src/app.js#L12`.",
    "",
    "[r1]: ../README.md#L5",
  ].join("\n");

  const l1 = parseMarkdownLinkAt(doc, doc.indexOf("guide.md"));
  assert.deepEqual(norm(l1), { target: "./docs/guide.md#setup", kind: "link" });
  assert.deepEqual(norm(resolveMarkdownTarget("/repo/sub/index.md", l1.target, l1.kind)), {
    kind: "file",
    path: "/repo/sub/docs/guide.md",
    slug: "setup",
    line: null,
  });

  const l2 = parseMarkdownLinkAt(doc, doc.indexOf("r1"));
  assert.deepEqual(norm(l2), { target: "../README.md#L5", kind: "link" });
  assert.deepEqual(norm(resolveMarkdownTarget("/repo/sub/index.md", l2.target, l2.kind)), {
    kind: "file",
    path: "/repo/README.md",
    slug: null,
    line: 5,
  });

  const l3 = parseMarkdownLinkAt(doc, doc.indexOf("architecture"));
  assert.deepEqual(norm(l3), { target: "architecture#overview", kind: "wikilink" });
  assert.deepEqual(norm(resolveMarkdownTarget("/repo/sub/index.md", l3.target, l3.kind, "/repo")), {
    kind: "file",
    path: "/repo/architecture.md",
    slug: "overview",
    line: null,
  });

  assert.deepEqual(norm(resolveMarkdownTarget("/repo/a.md", "#setup")), {
    kind: "anchor",
    slug: "setup",
    line: null,
  });
  assert.deepEqual(norm(resolveMarkdownTarget("/repo/a.md", "https://example.com")), {
    kind: "external",
    url: "https://example.com",
  });

  // Bare URLs with paths, query strings, and trailing slash
  const bareDoc = [
    "- 9号店铺 https://wzyp.cn/shop/9shop",
    "- 16688 https://www.16688.com.cn/goods/G15267184?source=priceai&utm_source=priceai&utm_content=id-tz64c1",
    "- https://gtfak.com/.",
  ].join("\n");
  assert.deepEqual(norm(parseMarkdownLinkAt(bareDoc, bareDoc.indexOf("9shop") + 2)), {
    target: "https://wzyp.cn/shop/9shop",
    kind: "link",
  });
  assert.deepEqual(norm(parseMarkdownLinkAt(bareDoc, bareDoc.indexOf("utm_content"))), {
    target: "https://www.16688.com.cn/goods/G15267184?source=priceai&utm_source=priceai&utm_content=id-tz64c1",
    kind: "link",
  });
  assert.deepEqual(norm(parseMarkdownLinkAt(bareDoc, bareDoc.indexOf("gtfak.com/") + 9)), {
    target: "https://gtfak.com/",
    kind: "link",
  });

  // Bare URL autolinking for rendered preview
  const previewSrc = [
    "- 9号店铺 https://wzyp.cn/shop/9shop",
    "- [已带链接](https://example.com/a)",
    "- <https://example.com/b>",
    "- `https://example.com/code`",
    "```sh",
    "curl https://example.com/fence",
    "```",
    "[ref]: https://example.com/ref",
  ].join("\n");
  assert.equal(linkifyMarkdownBareUrls(previewSrc), [
    "- 9号店铺 <https://wzyp.cn/shop/9shop>",
    "- [已带链接](https://example.com/a)",
    "- <https://example.com/b>",
    "- `https://example.com/code`",
    "```sh",
    "curl https://example.com/fence",
    "```",
    "[ref]: https://example.com/ref",
  ].join("\n"));
}

console.log("ok: markdown enter, formatting, outline, link jump");
