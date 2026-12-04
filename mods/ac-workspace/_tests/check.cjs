// Checks for the parts that decide things: the diff's two views, a files root's
// place, and the Git commands the commit runs. `node mods/ac-workspace/_tests/check.cjs`.
// node --check parses these as ES modules only when the file ends in .mjs, so the two
// modules are read and their exports picked apart the plain way.
const fs = require("fs");
const path = require("path");
const assert = require("assert");

const here = __dirname;
const read = (name) => fs.readFileSync(path.join(here, "..", name), "utf8");

// import-free checks: the module text, with its one Herdr import dropped.
const model = read("model.js").replace(/^import .*$/m, "").replace(/^export /gm, "");
const load = (code) => new Function(code + "\nreturn { diffRows, sideBySide, readDiff, displayColumns, untab, location, placeKey, gitError };")();

(async () => {
  const m = load(model);

  // A hunk's rows: numbers restart at each @@, and a row carries the number of the side it
  // is on (a context row counts on both): 10 here, then 11 after the context line moved both.
  const rows = m.diffRows(["@@ -10,3 +10,4 @@ fic", " same", "-old", "+new", "+extra", " same2"]);
  assert.deepStrictEqual(rows.map((r) => r.kind), ["@", " ", "-", "+", "+", " "]);
  assert.deepStrictEqual(rows.slice(1).map((r) => r.number), [10, 11, 11, 12, 13]);

  // Side by side pairs the run of removals with the run of additions, in order.
  const pairs = m.sideBySide(m.diffRows(["@@ -1,1 +1,1 @@", "-a", "-b", "+c"]));
  // The hunk header is a row of its own; the pairs come after it.
  assert.strictEqual(pairs[0].kind, "@");
  assert.deepStrictEqual(pairs.slice(1).map((p) => [p.left?.text ?? null, p.right?.text ?? null]), [["a", "c"], ["b", null]]);

  // Context rows face themselves, so both sides stay in step.
  const ctx = m.sideBySide(m.diffRows(["@@ -1,1 +1,1 @@", " keep"]));
  assert.strictEqual(ctx[1].left, ctx[1].right);

  // Tabs are padded to the next 4-column stop, so the two views line up.
  assert.strictEqual(m.untab("\tx"), "    x");
  assert.strictEqual(m.untab("a\tb"), "a   b");
  // A wide glyph takes two columns.
  assert.strictEqual(m.displayColumns("中文a"), 5);

  // No hunk: no rows (the caller says so in words), never a crash.
  assert.deepStrictEqual(m.readDiff("diff --git a/x b/x\nindex 1..2\n").rows, []);

  // Where the tab works: an explicit folder is that folder, on this machine.
  assert.deepStrictEqual(m.location("/tmp"), { cwd: "/tmp", on: null });
  assert.strictEqual(m.placeKey({ cwd: "/tmp", on: null }), m.placeKey({ cwd: "/tmp" }));

  // Git's words without its hints.
  assert.strictEqual(m.gitError({ code: 1, stdout: "", stderr: "hint: no\nfatal: bad\n" }), "fatal: bad");

  // The tree: a file's path from the root, and the folders above it.
  const tree = read("tree.js").replace(/^import .*$/m, "").replace(/^export /gm, "");
  const t = new Function(tree + "\nreturn { joinPath, nameOf, dirOf, ancestorsOf };")();
  assert.strictEqual(t.joinPath("/a", "b/c"), "/a/b/c");
  assert.strictEqual(t.joinPath("/a/", "b"), "/a/b");
  assert.strictEqual(t.nameOf("/a/b/c.js"), "c.js");
  assert.strictEqual(t.dirOf("/a/b/c.js"), "/a/b");
  assert.deepStrictEqual(t.ancestorsOf("/a", "/a/b/c/d.js"), ["/a/b", "/a/b/c"]);

  console.log("ok: model and tree");
})();
