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
const load = (code) => new Function(code + "\nreturn { diffRows, sideBySide, readDiff, diffMapBars, displayColumns, untab, location, placeKey, normPath, shouldReloadTab, shouldReloadDiffTab, changeStamp, changedPaths, gitError, needsEditor, tokenize, familyOf, markdownRow, isMarkdownPath, emacsEdit, stepCommitHistory, COMMIT_HISTORY_STORE, recordCommitMessage, readCommitHistoryMap };")();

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

  // The right-side overview: a single edit spanning blank lines is one continuous bar,
  // not a dash per changed row. A short 30-row edit in a 190px ruler used to make 29
  // separated 4px stripes; it now paints one bar covering the whole run.
  const edit = Array.from({ length: 30 }, (_, i) => ({ kind: "+", number: i, text: `line ${i}` }));
  const oneBar = m.diffMapBars(edit, 190, { rowHeight: 19 });
  assert.strictEqual(oneBar.length, 1, "a run of added rows is one bar");
  assert.strictEqual(oneBar[0].mask, 2, "added rows paint the add color");
  assert.ok(oneBar[0].height >= 180, "the bar covers the whole edit block");

  // Blank context lines inside a block do not split it; real context lines do, after a gap.
  const withBlank = [
    ...Array.from({ length: 3 }, () => ({ kind: "+", text: "a" })),
    { kind: " ", text: "" },
    ...Array.from({ length: 3 }, () => ({ kind: "+", text: "b" })),
  ];
  assert.strictEqual(m.diffMapBars(withBlank, 200, { rowHeight: 19 }).length, 1,
    "an empty line inside an edit does not split the bar");
  const twoBlocks = [
    ...Array.from({ length: 3 }, () => ({ kind: "+", text: "a" })),
    ...Array.from({ length: 8 }, (_, i) => ({ kind: " ", text: `context ${i}` })),
    ...Array.from({ length: 3 }, () => ({ kind: "+", text: "b" })),
  ];
  assert.strictEqual(m.diffMapBars(twoBlocks, 400, { rowHeight: 19 }).length, 2,
    "a long stretch of real context separates two edit blocks");

  // A removed+added run paints both colors as one mixed bar, and pairs are understood.
  const mixed = [{ kind: "pair", left: { kind: "-", text: "old" }, right: { kind: "+", text: "new" } }];
  const mixedBars = m.diffMapBars(mixed, 100, { rowHeight: 19 });
  assert.strictEqual(mixedBars.length, 1);
  assert.strictEqual(mixedBars[0].mask, 3, "a paired remove/add is one mixed bar");

  // Where the tab works: an explicit folder is that folder, on this machine.
  assert.deepStrictEqual(m.location("/tmp"), { cwd: "/tmp", on: null });
  assert.strictEqual(m.placeKey({ cwd: "/tmp", on: null }), m.placeKey({ cwd: "/tmp" }));

  // A changed file (or one of its folders) reloads the matching open tab; another
  // machine's path or a changed folder's sibling must not.
  assert.strictEqual(m.normPath("C:\\x\\y/"), "C:/x/y");
  const tab = { kind: "file", path: "/repo/a/b.js", on: null };
  assert.strictEqual(m.shouldReloadTab(tab, ["/repo/a/b.js"], null), true);
  assert.strictEqual(m.shouldReloadTab(tab, ["/repo/a"], null), true);
  assert.strictEqual(m.shouldReloadTab(tab, ["/repo/a/c.js"], null), false);
  assert.strictEqual(m.shouldReloadTab(tab, ["/repo/a/b.js"], "vps"), false);
  assert.strictEqual(m.shouldReloadTab({ ...tab, kind: "diff", state: {} }, null), false);
  assert.strictEqual(m.shouldReloadTab(tab, null), true);

  const diffTab = { kind: "diff", root: "/repo", path: "a/b.js", on: null, commit: null, file: { path: "a/b.js", from: "a/old.js" } };
  assert.strictEqual(m.shouldReloadDiffTab(diffTab, ["/repo/a/b.js"], null), true);
  assert.strictEqual(m.shouldReloadDiffTab(diffTab, ["/repo/a"], null), true);
  assert.strictEqual(m.shouldReloadDiffTab(diffTab, ["/repo/a/old.js"], null), true);
  assert.strictEqual(m.shouldReloadDiffTab(diffTab, ["/repo/a/c.js"], null), false);
  assert.strictEqual(m.shouldReloadDiffTab(diffTab, ["/repo/a/b.js"], "vps"), false);
  assert.strictEqual(m.shouldReloadDiffTab({ ...diffTab, commit: { hash: "abc" } }, null), false);
  assert.strictEqual(m.shouldReloadDiffTab(diffTab, null), true);

  // Two status reads of the same repository: only what actually moved reloads, and the
  // paths come back absolute (the form the tabs and watchFolder use).
  const before = [
    { path: "a.js", indexStatus: null, worktreeStatus: "M", fresh: false, from: null },
    { path: "gone.js", indexStatus: null, worktreeStatus: "M", fresh: false, from: null },
  ];
  const after = [
    { path: "a.js", indexStatus: null, worktreeStatus: "M", fresh: false, from: null },   // same
    { path: "b.js", indexStatus: null, worktreeStatus: "A", fresh: true, from: null },    // added
    { path: "c.js", indexStatus: null, worktreeStatus: "/", fresh: false, from: "old.js" }, // renamed
  ];
  assert.deepStrictEqual(m.changedPaths("/r", before, after).sort(),
    ["/r/b.js", "/r/c.js", "/r/gone.js", "/r/old.js"]);
  // A poll that finds the same status loads nothing.
  assert.deepStrictEqual(m.changedPaths("/r", after, after), []);
  // The same file staged is a different record (a commit would now take it).
  assert.notStrictEqual(m.changeStamp(after[0]), m.changeStamp({ ...after[0], indexStatus: "M" }));

  // A switched-away file tab keeps its text but loses its editor; coming back must rebuild it.
  assert.strictEqual(m.needsEditor({ kind: "file", text: "x", state: null }), true);
  assert.strictEqual(m.needsEditor({ kind: "file", text: "x", state: {} }), false);
  assert.strictEqual(m.needsEditor({ kind: "file", text: null, state: null }), false); // loadFile handles it
  assert.strictEqual(m.needsEditor({ kind: "diff", rows: [], state: null }), false);
  assert.strictEqual(m.needsEditor({ kind: "file", text: "", state: null, preview: "image" }), false);

  // A diff colors the code as the editor does, so a row keeps its tokens beside its wash. The
  // split is per row (no state carried), and a file we don't know draws plain.
  assert.strictEqual(m.familyOf("a/b/main.go"), "go");
  assert.strictEqual(m.familyOf("Makefile"), null);
  assert.strictEqual(m.familyOf("x.png"), null);
  assert.deepStrictEqual(m.tokenize("let x", null), [{ kind: null, text: "let x" }]);
  const go = m.tokenize("func (t *Tx) Run(n int) error { return nil }", "go");
  assert.deepStrictEqual(go.filter((s) => s.kind === "keyword").map((s) => s.text), ["func", "int", "error", "return"]);
  assert.strictEqual(go.find((s) => s.text === "nil").kind, "constant");
  assert.strictEqual(go.find((s) => s.kind === "function").text, "Run");
  const goCall = m.tokenize("s.Port = len(items) + toInt[int8](record[0])", "go");
  assert.strictEqual(goCall.find((s) => s.text === "Port").kind, null);
  assert.strictEqual(goCall.find((s) => s.text === "len").kind, "function");
  assert.strictEqual(goCall.find((s) => s.text === "toInt").kind, "function");
  assert.strictEqual(goCall.find((s) => s.text === "int8").kind, "keyword");
  // Every span, joined back, is the line it came from: nothing is dropped or reordered.
  for (const line of ['a := "b" + 12 // c', "  x\ty  ", "/* z */ (q)", "CONST_NAME, mixed3", "s = 'it" + "\\'" + "s'"])
    for (const family of ["go", "js", "python", "sql"])
      assert.strictEqual(m.tokenize(line, family).map((s) => s.text).join(""), line, `${family}: ${line}`);
  assert.strictEqual(m.tokenize("x # tail", "python").at(-1).kind, "comment");
  assert.strictEqual(m.tokenize("x -- tail", "sql").at(-1).kind, "comment");
  assert.strictEqual(m.tokenize('x = "unclosed', "js").at(-1).kind, "string");
  const js = m.tokenize("const ok = true ? node : null;", "js");
  assert.strictEqual(js.find((s) => s.text === "true").kind, "boolean");
  assert.strictEqual(js.find((s) => s.text === "null").kind, "constant");
  assert.strictEqual(js.find((s) => s.text === "node").kind, "variable");
  const jsBlock = m.tokenize("/* a */ let x = 1;", "js");
  assert.strictEqual(jsBlock[0].kind, "comment");
  assert.strictEqual(jsBlock.find((s) => s.text === "let").kind, "keyword");
  const jsRe = m.tokenize("s.replace(/a\\/b/gi, '');", "js");
  assert.strictEqual(jsRe.find((s) => s.text === "/a\\/b/gi").kind, "string");
  const cState = { inComment: false };
  assert.strictEqual(m.tokenize("/* open", "js", cState).at(-1).kind, "comment");
  assert.strictEqual(cState.inComment, true);
  assert.strictEqual(m.tokenize("still comment */ let y = 2;", "js", cState)[0].kind, "comment");
  assert.strictEqual(cState.inComment, false);

  // Git's words without its hints.
  assert.strictEqual(m.gitError({ code: 1, stdout: "", stderr: "hint: no\nfatal: bad\n" }), "fatal: bad");

  // The tree: a file's path from the root, and the folders above it.
  const tree = read("tree.js").replace(/^import .*$/m, "").replace(/^export /gm, "");
  const t = new Function(tree + "\nreturn { joinPath, nameOf, dirOf, ancestorsOf, changedTree, relativeTo, changesUnder };")();
  assert.strictEqual(t.joinPath("/a", "b/c"), "/a/b/c");
  assert.strictEqual(t.joinPath("/a/", "b"), "/a/b");
  assert.strictEqual(t.nameOf("/a/b/c.js"), "c.js");
  assert.strictEqual(t.dirOf("/a/b/c.js"), "/a/b");
  assert.deepStrictEqual(t.ancestorsOf("/a", "/a/b/c/d.js"), ["/a/b", "/a/b/c"]);

  // Changed files as a tree: folders fold, and a folded folder still counts what it holds.
  const changes = [
    { path: "src/app/b.js", status: "M", add: 3, del: 1 },
    { path: "src/app/a.js", status: "M", add: 1, del: 0 },
    { path: "src/new/x.js", status: "A", add: 9, del: 0 },
    { path: "README.md", status: "M", add: 2, del: 2 },
  ];
  const treeRows = t.changedTree("/repo", changes);
  // Folders first (locale order), then the root's own file: each folder open by default.
  assert.deepStrictEqual(treeRows.map((r) => `${r.dir ? "d" : "f"}${r.depth}:${r.name}`),
    ["d0:src", "d1:app", "f2:a.js", "f2:b.js", "d1:new", "f2:x.js", "f0:README.md"]);
  assert.deepStrictEqual(treeRows[0], { dir: true, path: "/repo/src", name: "src", depth: 0,
    open: true, count: 3, add: 13, del: 1, status: null });
  // One kind of change under a folder reads as that letter; a mix says nothing.
  assert.strictEqual(treeRows[4].status, "A");
  assert.strictEqual(treeRows[1].status, "M");
  // A file row is the change itself, under its full path.
  assert.strictEqual(treeRows[6].path, "/repo/README.md");
  assert.deepStrictEqual(treeRows[6].change, changes[3]);
  // Folded: the folder's children go, its counts stay.
  const folded = t.changedTree("/repo", changes, new Set(["/repo/src"]));
  assert.deepStrictEqual(folded.map((r) => r.name), ["src", "README.md"]);
  assert.strictEqual(folded[0].open, false);
  assert.strictEqual(folded[0].count, 3);
  assert.strictEqual(folded[0].add, 13);
  // A conflict anywhere under a folder shows on the folder even when it is folded.
  const conflict = t.changedTree("/repo", [{ path: "a/b.js", status: "U" }, { path: "a/c.js", status: "M" }], new Set(["/repo/a"]));
  assert.strictEqual(conflict[0].status, "U");

  // A folder row's buttons act on the changes under it, so the row's path has to be turned
  // back into the relative one Git reported — otherwise the filter matches nothing and the
  // folder's stage/discard buttons never appear. A folder row is absolute, a file's path relative.
  assert.strictEqual(t.relativeTo("/repo", "/repo/scripts"), "scripts");
  assert.strictEqual(t.relativeTo("/repo/", "/repo/scripts"), "scripts");
  // Already relative, or outside the repository: untouched.
  assert.strictEqual(t.relativeTo("/repo", "scripts"), "scripts");
  assert.strictEqual(t.relativeTo("/repo", "/elsewhere/x"), "/elsewhere/x");
  // A root that is a prefix of the folder's name is not the folder’s parent.
  assert.strictEqual(t.relativeTo("/repo", "/repo-other/x"), "/repo-other/x");

  const scripts = [{ path: "scripts/start.sh", status: "M" }, { path: "scripts/sub/x.sh", status: "M" }, { path: "src/a.js", status: "M" }];
  // A folder gathers itself and everything below it, and nothing beside it.
  assert.deepStrictEqual(t.changesUnder("/repo", "/repo/scripts", scripts).map((e) => e.path),
    ["scripts/start.sh", "scripts/sub/x.sh"]);
  // A nested folder gathers only its own subtree.
  assert.deepStrictEqual(t.changesUnder("/repo", "/repo/scripts/sub", scripts).map((e) => e.path), ["scripts/sub/x.sh"]);
  // A file row gathers itself alone; a folder nobody changed gathers nothing.
  assert.deepStrictEqual(t.changesUnder("/repo", "/repo/scripts/start.sh", scripts).map((e) => e.path), ["scripts/start.sh"]);
  assert.deepStrictEqual(t.changesUnder("/repo", "/repo/gone", scripts), []);

  // The two together, as the view calls them: every folder a tree draws finds its own changes.
  const treeOf = t.changedTree("/repo", scripts);
  for (const row of treeOf.filter((r) => r.dir)) {
    assert.ok(t.changesUnder("/repo", row.path, scripts).length > 0, `folder ${row.path} gathered nothing`);
  }

  // The store keeps one workspace per space: tabs, view and active tab don't leak.
  const storeCode = read("store.js").replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const s = new Function(storeCode + "\nreturn { readBuckets, loadBucket, saveBucket, blank, tabOrder, nextPinPlace };")();
  assert.deepStrictEqual(s.readBuckets(null), { v: 2, spaces: {} });
  // Old single-bucket data migrates to the first space that asks for it.
  const legacy = JSON.stringify({ view: "changes", tabs: [{ path: "old.js" }], active: "old.js" });
  const migrated = s.readBuckets(legacy);
  assert.strictEqual(s.loadBucket(migrated, "spaceA").view, "changes");
  assert.deepStrictEqual(s.loadBucket(migrated, "spaceA").tabs.map((t) => t.path), ["old.js"]);
  assert.deepStrictEqual(s.loadBucket(migrated, "spaceB").tabs, []);
  // Saving one space leaves the other's tabs alone.
  const b = s.blank();
  b.tabs = [{ key: "file:a", path: "a.js", state: { no: "save me" }, text: "x", saved: "x" }];
  b.active = "file:a";
  s.saveBucket(migrated, "spaceB", b);
  assert.deepStrictEqual(s.loadBucket(migrated, "spaceB").tabs.map((t) => t.key), ["file:a"]);
  assert.deepStrictEqual(s.loadBucket(migrated, "spaceB").tabs[0].state, null);
  assert.deepStrictEqual(s.loadBucket(migrated, "spaceA").tabs.map((t) => t.path), ["old.js"]);
  assert.strictEqual(s.loadBucket(migrated, "spaceA").view, "changes");

  // Pinned editor tabs lead, in the order they were pinned; the rest keep the order they were
  // opened. A pin is its place among the pinned tabs, so unpinning one leaves the others alone.
  const tb = (key, pinned) => (typeof pinned === "number" ? { key, path: `${key}.js`, pinned } : { key, path: `${key}.js` });
  assert.deepStrictEqual(s.tabOrder([tb("a"), tb("b"), tb("c")]).map((x) => x.key), ["a", "b", "c"], "no pins is opening order");
  assert.deepStrictEqual(s.tabOrder([tb("a"), tb("b", 0), tb("c")]).map((x) => x.key), ["b", "a", "c"], "a pin leads");
  assert.deepStrictEqual(s.tabOrder([tb("a", 1), tb("b", 0), tb("c")]).map((x) => x.key), ["b", "a", "c"], "pins go by their place, not by when they were opened");
  assert.deepStrictEqual(s.tabOrder([tb("a"), tb("b", 0), tb("c", 1)]).map((x) => x.key), ["b", "c", "a"], "every tab pinned is pin order");
  assert.strictEqual(s.nextPinPlace([]), 0);
  assert.strictEqual(s.nextPinPlace([tb("a"), tb("b")]), 0);
  assert.strictEqual(s.nextPinPlace([tb("a", 0), tb("b", 3), tb("c")]), 4, "the next pin follows the last one, so order is kept");
  const keptPins = [tb("a", 0), tb("b", 1), tb("c", 2)].filter((x) => x.key !== "a");
  assert.deepStrictEqual(s.tabOrder(keptPins).map((x) => x.key), ["b", "c"], "unpinning the first leaves the others in order");
  // A saved pin comes back after a restart: the tab's own field is what the store keeps.
  const pinnedBucket = s.blank();
  pinnedBucket.tabs = [tb("a"), tb("b", 0)];
  s.saveBucket(migrated, "spaceC", pinnedBucket);
  assert.strictEqual(s.loadBucket(migrated, "spaceC").tabs.find((x) => x.key === "b").pinned, 0, "a pin survives a save and load");

  // Changes as a tree is the default; a flat list and the folded folders come back as saved.
  const layout = s.blank();
  assert.strictEqual(layout.changeTree, true);
  assert.deepStrictEqual(layout.collapsedDirs, []);
  layout.changeTree = false;
  layout.collapsedDirs = ["/repo/src/app"];
  s.saveBucket(migrated, "spaceE", layout);
  assert.strictEqual(s.loadBucket(migrated, "spaceE").changeTree, false);
  assert.deepStrictEqual(s.loadBucket(migrated, "spaceE").collapsedDirs, ["/repo/src/app"]);
  // A bucket saved before this existed shows the tree.
  assert.strictEqual(s.loadBucket(s.readBuckets(JSON.stringify({ v: 2, spaces: { spaceF: { view: "changes" } } })), "spaceF").changeTree, true);
  // Anything but strings in the folded list is dropped, not drawn as a path.
  assert.deepStrictEqual(s.loadBucket(s.readBuckets(JSON.stringify({ v: 2, spaces: { spaceG: { collapsedDirs: ["/a", 7, null] } } })), "spaceG").collapsedDirs, ["/a"]);

  // The picked repository is per space: kept across a restart, and a malformed one drops.
  const picker = s.blank();
  picker.picked = { cwd: "/repo/proto", on: "vps" };
  s.saveBucket(migrated, "spaceC", picker);
  assert.deepStrictEqual(s.loadBucket(migrated, "spaceC").picked, { cwd: "/repo/proto", on: "vps" });
  assert.strictEqual(s.loadBucket(migrated, "spaceB").picked, null);
  const badPick = JSON.stringify({ v: 2, spaces: { spaceD: { picked: { cwd: 7 } } } });
  assert.strictEqual(s.loadBucket(s.readBuckets(badPick), "spaceD").picked, null);

  // Manually added repositories are kept per space, deduplicated, and malformed entries drop.
  picker.addedRepos = [
    { cwd: "/repo/a", on: null },
    { cwd: "/repo/b", on: "vps" },
    { cwd: "/repo/a", on: null },
    { cwd: 42 },
  ];
  s.saveBucket(migrated, "spaceC", picker);
  assert.deepStrictEqual(s.loadBucket(migrated, "spaceC").addedRepos, [
    { cwd: "/repo/a", on: null },
    { cwd: "/repo/b", on: "vps" },
  ]);
  assert.deepStrictEqual(s.loadBucket(migrated, "spaceB").addedRepos, []);

  // Source control reads `status --porcelain=v2 -z`, which is the only form that names a
  // rename's old path (v1 -z just leaves a bare second field). Each record kind is checked.
  // git.js has three import lines: the first becomes the stubs, the rest go away.
  let seenImport = false;
  const gitCode = read("git.js").replace(/^import .*$/gm, () => (seenImport ? "" : (seenImport = true,
    "const exec=null,readTextFile=null,home=null,"
    + "UNCOMMITTED='*',displayColumns=()=>0,diffRows=()=>[],sideBySide=()=>[],untab=x=>x,"
    + "findArgs=()=>[],symlinkFindArgs=()=>[],parseFound=()=>[],insideAnyRoot=()=>false,unsearched=()=>false,isRepoIgnored=()=>false,REPO_STATUS=[],FETCH=[],REMOTES=[],"
    + "parseRepoStatus=()=>({}),parseRemotes=()=>[];"))).replace(/^export /gm, "");
  const g = new Function(gitCode + "\nreturn { parseStatusV2, parseNumstat };")();
  const one = (raw) => g.parseStatusV2(raw)[0];
  // A plain edit: X is the index, Y the worktree, and the path starts at the 8th field.
  // Each side is kept on its own, because Source control lists them as separate groups.
  assert.deepStrictEqual(one("1 .M N... 100644 100644 100644 abc abc f.txt\0"),
    { path: "f.txt", status: "M", indexStatus: null, worktreeStatus: "M", from: null, fresh: false, staged: false });
  assert.strictEqual(one("1 M. N... 100644 100644 100644 abc abc f.txt\0").staged, true);
  assert.strictEqual(one("1 M. N... 100644 100644 100644 abc abc f.txt\0").indexStatus, "M");
  // Edited, staged, then edited again: both sides hold a change, each read apart.
  assert.deepStrictEqual(one("1 MM N... 100644 100644 100644 abc abc f.txt\0"),
    { path: "f.txt", status: "M", indexStatus: "M", worktreeStatus: "M", from: null, fresh: false, staged: true });
  // A rename is kind 2: one extra field (the score) before the path, then the old path as
  // the next NUL field. This is what a moved or renamed folder/file has to show as R.
  assert.deepStrictEqual(one("2 R. N... 100644 100644 100644 abc abc R100 new.txt\0old.txt\0"),
    { path: "new.txt", status: "R", indexStatus: "R", worktreeStatus: null, from: "old.txt", fresh: false, staged: true });
  // Renamed and edited: "RM", still one row, still both paths.
  assert.deepStrictEqual(one("2 RM N... 100644 100644 100644 abc abc R090 sub/new.txt\0sub/old.txt\0"),
    { path: "sub/new.txt", status: "R", indexStatus: "R", worktreeStatus: "M", from: "sub/old.txt", fresh: false, staged: true });
  // A path with spaces survives (the path is everything after the fixed fields).
  assert.strictEqual(one("1 .M N... 100644 100644 100644 abc abc my dir/a b.txt\0").path, "my dir/a b.txt");
  // Untracked sits on the worktree side only; it has nothing in the index yet.
  assert.deepStrictEqual(one("? u.txt\0"),
    { path: "u.txt", status: "A", indexStatus: null, worktreeStatus: "A", from: null, fresh: true, staged: false });
  assert.strictEqual(one("u UU N... 100644 100644 100644 100644 a b c both.txt\0").path, "both.txt");
  assert.strictEqual(one("u UU N... 100644 100644 100644 100644 a b c both.txt\0").status, "U");
  // A delete stays a delete (it used to be read as C by matching letters in the wrong order).
  assert.strictEqual(one("1 .D N... 100644 100644 100644 abc abc gone.txt\0").status, "D");
  // Branch headers carry no file: they are skipped, so the list starts at the first change.
  assert.deepStrictEqual(g.parseStatusV2("# branch.oid abc\0# branch.head main\0? u.txt\0").map((f) => f.path), ["u.txt"]);
  // numstat: a plain entry keeps its path inline; a rename carries both paths as their own
  // fields. Two entries for one path add up, and a binary pair stays marked.
  assert.deepStrictEqual(g.parseNumstat("1\t2\ta b.txt\0"), { "a b.txt": { add: 1, del: 2, binary: false } });
  assert.deepStrictEqual(g.parseNumstat("1\t0\t\0old.txt\0new.txt\0"), { "new.txt": { add: 1, del: 0, binary: false } });
  assert.deepStrictEqual(g.parseNumstat("3\t0\tx\0"), { x: { add: 3, del: 0, binary: false } });
  assert.strictEqual(g.parseNumstat("-\t-\tbin.png\0")["bin.png"].binary, true);

  // A repository scan walks three levels down and reports what sits in them, the folder
  // itself not among them (main.js puts it in front of the list).
  const repoCode = read("graph/repos.js").replace(/^import .*$/m, "const READ = [];").replace(/^export /gm, "");
  const r = new Function(repoCode + "\nreturn { findArgs, parseFound, depthOf };")();
  const args = r.findArgs("/w", 3);
  assert.deepStrictEqual(args.slice(0, 5), ["-H", "/w", "-mindepth", "1", "-maxdepth"]);
  assert.strictEqual(args[5], "4", "three folders down, plus its .git");
  assert.ok(args.includes("node_modules") && args.includes("Library"), "pruned folders stay pruned");
  assert.deepStrictEqual(r.parseFound("/w", ["/w/.git", "/w/proto/.git", "/w/database/framework/.git", ""].join("\n")),
    [{ path: "/w/proto", name: "proto", group: "" },
     { path: "/w/database/framework", name: "framework", group: "database" }]);

  // A Markdown diff colors by what a row is, not by a language's keywords: a heading, a
  // bullet, a quote, its inline marks — and a fenced block, which is the only part that
  // depends on the rows above it.
  assert.ok(m.isMarkdownPath("README.md") && m.isMarkdownPath("a/b/c.markdown") && !m.isMarkdownPath("a.js"));
  const kinds = (text, fence) => m.markdownRow(text, fence).spans.map((s) => s.kind);
  assert.deepStrictEqual(kinds("## Title"), ["keyword", null]);
  assert.deepStrictEqual(kinds("- a `b` [c](d)"), ["punctuation", null, "string", null, "link"]);
  assert.deepStrictEqual(kinds("> quoted"), ["comment", null]);
  assert.deepStrictEqual(kinds("**bold** _em_"), ["strong", null, "emphasis"]);
  // A fence opens on its own row, hands its contents to `code`, and closes on the next fence.
  const open = m.markdownRow("```js");
  assert.deepStrictEqual(open.spans.map((s) => s.kind), ["punctuation"]);
  const body = m.markdownRow("const a = 1;", open.inFence);
  assert.deepStrictEqual(body.spans, [{ kind: "code", text: "const a = 1;" }]);
  assert.strictEqual(body.inFence, open.inFence, "the fence carries down the page");
  assert.strictEqual(m.markdownRow("```", body.inFence).inFence, null, "and closes on the next fence");
  // Every span joined is exactly the row, so the diff never drops or repeats a character.
  const spans = m.markdownRow("### `x` **y** z").spans;
  assert.strictEqual(spans.map((s) => s.text).join(""), "### `x` **y** z");

  // Pull needs no confirmation: its dialog is null, while Push still asks and
  // carries the per-repository "don't ask again" checkbox.
  const graphCode = read("graph/gitgraph.js").replace(/^import .*$/gm, "").replace(/^export /gm, "");
  const gg = new Function(graphCode + "\nreturn { dialogFor, defaultRemote, menuFor, commandsFor, doneText, parseStashList, withStashes, labelsOf };\n")();
  const pushCtx = { root: "/repo", on: null, current: "main", head: "abc", remotes: ["origin", "upstream"] };
  assert.strictEqual(gg.dialogFor({ type: "pull", upstream: "origin/main" }, pushCtx), null);
  assert.strictEqual(gg.dialogFor({ type: "stashPop" }, pushCtx), null);
  assert.strictEqual(gg.dialogFor({ type: "stashApply", ref: "stash@{0}" }, pushCtx), null);
  assert.ok(gg.dialogFor({ type: "stashDrop", ref: "stash@{0}" }, pushCtx)?.danger);
  assert.deepStrictEqual(gg.commandsFor({ type: "stashPop" }, {}, pushCtx), [["stash", "pop"]]);
  assert.deepStrictEqual(gg.commandsFor({ type: "stashPop", ref: "stash@{1}" }, {}, pushCtx), [["stash", "pop", "stash@{1}"]]);
  assert.deepStrictEqual(gg.commandsFor({ type: "stashApply", ref: "stash@{0}" }, {}, pushCtx), [["stash", "apply", "stash@{0}"]]);
  assert.deepStrictEqual(gg.commandsFor({ type: "stashDrop", ref: "stash@{0}" }, {}, pushCtx), [["stash", "drop", "stash@{0}"]]);
  assert.strictEqual(gg.doneText({ type: "stashPop" }), "Popped latest stash");
  assert.strictEqual(gg.doneText({ type: "stashPop", ref: "stash@{1}" }), "Popped stash@{1}");
  assert.strictEqual(gg.doneText({ type: "stashApply", ref: "stash@{0}" }), "Applied stash@{0}");
  assert.strictEqual(gg.doneText({ type: "stashDrop", ref: "stash@{0}" }), "Dropped stash@{0}");
  const stashes = gg.parseStashList(`${"a".repeat(40)}\x1f${"b".repeat(40)} ${"c".repeat(40)}\x1fstashes\x1e${"a".repeat(40)}\x1f${"b".repeat(40)} ${"c".repeat(40)}\x1fstash@{0}\x1fOn main: wip\x1eAlice\x1f1700000000\x1e`);
  assert.strictEqual(stashes.length, 1);
  assert.strictEqual(stashes[0].stash, "stash@{0}");
  assert.deepStrictEqual(stashes[0].parents, ["b".repeat(40)]);
  assert.strictEqual(gg.labelsOf(stashes[0])[0].kind, "stash");
  assert.strictEqual(gg.withStashes([{ hash: stashes[0].hash, time: 1700000001 }, { hash: "d".repeat(40), time: 1699999999 }], stashes).length, 2);
  const olderStash = { ...stashes[0], hash: "e".repeat(40), parents: ["g".repeat(40)], time: 100 };
  const newerCommits = [{ hash: "d".repeat(40), time: 200 }, { hash: "f".repeat(40), time: 150 }];
  assert.strictEqual(gg.withStashes(newerCommits, [olderStash], true).length, 2, "older stash waits until its timeline page is loaded");
  const parentedStash = { ...olderStash, parents: ["f".repeat(40)], time: 999 };
  const placed = gg.withStashes([{ hash: "d".repeat(40), time: 300 }, { hash: "f".repeat(40), time: 50 }], [parentedStash], true);
  assert.deepStrictEqual(placed.map((c) => c.hash), ["d".repeat(40), "e".repeat(40), "f".repeat(40)]);
  const stashMenu = gg.menuFor({ kind: "stash", stash: "stash@{0}", commit: stashes[0] }, pushCtx);
  assert.deepStrictEqual(stashMenu.filter((it) => !it.separator).map((it) => it.action.type), ["stashPop", "stashApply", "stashDrop", "copy"]);
  assert.ok(!gg.menuFor({ kind: "repo", path: "/repo", status: { dirty: 0 }, agents: [] }, { ...pushCtx, hasStash: false }).some((it) => it.action?.type === "stashPop"));
  assert.ok(gg.menuFor({ kind: "repo", path: "/repo", status: { dirty: 0 }, agents: [] }, { ...pushCtx, hasStash: true }).some((it) => it.action?.type === "stashPop"));
  assert.ok(gg.menuFor({ kind: "uncommitted", staged: false }, { ...pushCtx, hasStash: true }).some((it) => it.action?.type === "stashPop"));
  assert.ok(!gg.menuFor({ kind: "uncommitted", staged: false }, { ...pushCtx, hasStash: false }).some((it) => it.action?.type === "stashPop"));
  const pushSpec = gg.dialogFor({ type: "push", name: "main" }, pushCtx);
  assert.ok(pushSpec.checks.some((c) => c.id === "quiet"));
  assert.strictEqual(gg.defaultRemote(pushCtx), "origin");
  assert.strictEqual(gg.defaultRemote({ remotes: ["backup"] }), "backup");

  // The quiet-push choice is keyed by repository (and machine) and only a real
  // boolean stored under that key counts. One repo's choice leaves another alone.
  const prefsCode = read("graph/push-prefs.js").replace(/^export /gm, "");
  const p = new Function(prefsCode + "\nreturn { quietPush, rememberQuietPush };\n")();
  const repoA = { root: "/repo/a", on: null }, repoB = { root: "/repo/b", on: null }, remote = { root: "/repo/a", on: "vps" };
  assert.strictEqual(p.quietPush(null, repoA), false);
  const saved = p.rememberQuietPush(null, repoA, true);
  assert.strictEqual(p.quietPush(saved, repoA), true);
  assert.strictEqual(p.quietPush(saved, repoB), false, "another repository still asks");
  assert.strictEqual(p.quietPush(saved, remote), false, "the same path on another machine still asks");
  assert.strictEqual(p.quietPush(p.rememberQuietPush(saved, repoA, false), repoA), false);
  assert.strictEqual(p.quietPush({ [repoA.root]: "yes" }, repoA), false, "only a real boolean counts");

  // ---- the Files view's right-click menu
  // Its rows and the popup's height are decided here, so the height follows the rows:
  // a fixed height silently clipped the menu once a row was added.
  const menuCode = read("file-overlays.js")
    .replace(/^import .*$/gm, "")
    .replace(/^export /gm, "") +
    "\nreturn { items, menuHeight, tabMenuItems, tabCopyPaths };";
  // The real `fileManagerLabel` reads `window()`; only that host call is stubbed, so the
  // labels the test checks are the ones the mod actually draws.
  const menus = (platform) => new Function("AIOO_PLATFORM",
    "const window = () => ({ platform: AIOO_PLATFORM });\n" + menuCode)(platform);
  const mac = menus("macos");
  const fileRow = { path: "/r/a/b.js", rel: "a/b.js", name: "b.js", dir: false, parent: "/r/a" };
  const folderRow = { path: "/r/a", rel: "a", name: "a", dir: true, parent: "/r" };
  const ids = (list) => list.filter((i) => !i.sep).map((i) => i.id);
  // The local menu names the platform's file manager and offers a terminal here.
  assert.ok(ids(mac.items(fileRow)).includes("open-folder"));
  assert.ok(ids(mac.items(fileRow)).includes("open-terminal"));
  assert.ok(ids(mac.items(fileRow)).includes("copy-relative"));
  assert.strictEqual(mac.items(fileRow).find((i) => i.id === "open-folder").label, "Reveal in Finder");
  assert.strictEqual(menus("windows").items(fileRow).find((i) => i.id === "open-folder").label, "Show in Explorer");
  assert.strictEqual(menus("linux").items(fileRow).find((i) => i.id === "open-folder").label, "Open in File Manager");
  // A remote tree has no local file manager or terminal to open into: those rows go.
  assert.ok(!ids(mac.items(fileRow, "vps")).includes("open-folder"));
  assert.ok(!ids(mac.items(fileRow, "vps")).includes("open-terminal"));
  assert.ok(ids(mac.items(fileRow, "vps")).includes("new-file"), "the disk rows stay");
  // The height is the rows it draws, not a number that can fall behind them.
  assert.strictEqual(mac.menuHeight([{ sep: true }, { id: "new-file" }]), 10 + 9 + 30);
  assert.ok(mac.menuHeight(mac.items(folderRow)) > 214, "the old fixed 214 would clip this menu");

  // Tab right-click menu: Copy Path & Copy Relative Path for both file and diff tabs.
  const menuFileTab = { kind: "file", path: "/repo/app/src/main.js", pinned: 0 };
  const menuDiffTab = { kind: "diff", path: "src/main.js", root: "/repo/app" };
  assert.ok(ids(mac.tabMenuItems(menuFileTab)).includes("copy-path"));
  assert.ok(ids(mac.tabMenuItems(menuFileTab)).includes("copy-relative"));
  assert.ok(!ids(mac.tabMenuItems({ pinned: 0 })).includes("copy-path"));
  assert.deepStrictEqual(mac.tabCopyPaths(menuFileTab, ["/repo/app"]), {
    fullPath: "/repo/app/src/main.js",
    relPath: "src/main.js",
  });
  assert.deepStrictEqual(mac.tabCopyPaths({ kind: "file", path: "/repo/app-other/main.js" }, ["/repo/app"]), {
    fullPath: "/repo/app-other/main.js",
    relPath: "/repo/app-other/main.js",
  }, "prefix without path separator does not strip");
  assert.deepStrictEqual(mac.tabCopyPaths(menuDiffTab, ["/other"]), {
    fullPath: "/repo/app/src/main.js",
    relPath: "src/main.js",
  });


  // ---- Services: the run configurations a project has, and the command that runs one ----

  const servicesModel = read("services-model.js").replace(/^export /gm, "");
  const sm = new Function(servicesModel +
    "\nreturn { term, quote, shellValue, expand, stripJSONC, launchScript };")();

  // .jsonc allows comments and trailing commas; "//" inside a value is still a value.
  const jsonc = sm.stripJSONC(`{
    // a launch configuration
    "url": "http://example.com/x", /* block */
    "list": [1, 2, ],
  }`);
  assert.deepStrictEqual(JSON.parse(jsonc), { url: "http://example.com/x", list: [1, 2] });
  // An escaped quote does not end the string, so the comment after it is still a comment.
  assert.deepStrictEqual(JSON.parse(sm.stripJSONC('{"a": "x\\\"//y", // tail\n"b": 1}')), { a: 'x"//y', b: 1 });

  // A workspace folder is the repository the file came from; an env reference is left to the shell.
  assert.strictEqual(sm.expand("${workspaceFolder}/cmd/x", "/repo"), "/repo/cmd/x");
  assert.strictEqual(sm.expand("${workspaceFolder:server}/cmd/x", "/repo"), "/repo/cmd/x");
  assert.strictEqual(sm.expand("${workspaceRoot}", "/repo"), "/repo");
  assert.strictEqual(sm.expand("/bin:${env:PATH}", "/repo"), "/bin:$PATH");
  assert.strictEqual(sm.expand("${file}", "/repo"), "${file}", "what we cannot resolve stays visible");

  assert.strictEqual(sm.quote("a b"), "'a b'");
  assert.strictEqual(sm.quote("it's"), "'it'\\''s'");
  // An ${env:…} reference has to expand, so a value holding one is double-quoted instead.
  assert.strictEqual(sm.shellValue("plain"), "'plain'");
  assert.strictEqual(sm.shellValue("hello-$USER"), '"hello-$USER"');
  assert.strictEqual(sm.shellValue('say "hi"'), "'say \"hi\"'");
  assert.strictEqual(sm.term("gameserver1"), "svc-gameserver1");
  assert.strictEqual(sm.term("a b/c"), "svc-a-b-c", "a terminal name is [a-z0-9-_] only");

  // A configuration becomes: export its env, build it, then replace the shell with it.
  const script = sm.launchScript({
    name: "probe",
    program: "/repo/cmd/probe",
    output: "/repo/bin/probe",
    buildFlags: "-tags='debug'",
    env: { PROBE_ENV: "hello-$USER" },
    args: ["--flag", "a b"],
  }, "/repo", "probe");
  assert.strictEqual(script,
    `export PROBE_ENV="hello-$USER"; go build -tags='debug' -o '/repo/bin/probe' '/repo/cmd/probe' && exec '/repo/bin/probe' --flag 'a b'`);
  // No output of its own: the binary is named after the service, in the repo's bin/.
  assert.ok(sm.launchScript({ program: "/repo/cmd/x" }, "/repo", "x").endsWith("-o '/repo/bin/svc-x' '/repo/cmd/x' && exec '/repo/bin/svc-x'"));

  // Symlink repository discovery: shallow depth (default 2) and root-containment check.
  const reposMod = read("graph/repos.js").replace(/^import .*$/m, "").replace(/^export /gm, "");
  const rp = new Function("const READ = [];\n" + reposMod + "\nreturn { SYMLINK_DEPTH, symlinkFindArgs, insideAnyRoot, ignoredRepositoriesFromSettings, isRepoIgnored };")();
  assert.strictEqual(rp.SYMLINK_DEPTH, 2);
  const sArgs = rp.symlinkFindArgs("/cfg");
  assert.strictEqual(sArgs[0], "-H");
  assert.strictEqual(sArgs[1], "/cfg");
  assert.ok(sArgs.includes("-maxdepth") && sArgs[sArgs.indexOf("-maxdepth") + 1] === "2");
  assert.ok(sArgs.includes("-type") && sArgs.includes("l"));
  assert.strictEqual(rp.insideAnyRoot("/repo/agent-code/mods/ac-workspace", new Set(["/repo/agent-code"])), true);
  assert.strictEqual(rp.insideAnyRoot("/repo/agent-code", new Set(["/repo/agent-code/"])), true);
  assert.strictEqual(rp.insideAnyRoot("/repo/agent-code-extra", new Set(["/repo/agent-code"])), false);

  // Global git.ignoredRepositories rules: flat or nested settings, absolute, ~/ and relative segments.
  assert.deepStrictEqual(rp.ignoredRepositoriesFromSettings({ "git.ignoredRepositories": [" HybridCLRData ", "", 123] }), ["HybridCLRData"]);
  assert.deepStrictEqual(rp.ignoredRepositoriesFromSettings({ git: { ignoredRepositories: ["a/b"] } }), ["a/b"]);
  assert.strictEqual(rp.isRepoIgnored("/w/client/HybridCLRData/hybridclr_repo", ["HybridCLRData/hybridclr_repo"]), true);
  assert.strictEqual(rp.isRepoIgnored("/w/client/HybridCLRData/other", ["HybridCLRData/hybridclr_repo"]), false);
  assert.strictEqual(rp.isRepoIgnored("/w/client/HybridCLRData/il2cpp_plus_repo", ["HybridCLRData"]), true);
  assert.strictEqual(rp.isRepoIgnored("/Users/alice/proj/sub", ["~/proj/sub"], "/Users/alice"), true);
  assert.strictEqual(rp.isRepoIgnored("/Users/alice/proj/sub2", ["~/proj/sub"], "/Users/alice"), false);
  assert.strictEqual(rp.isRepoIgnored("/w/client", ["HybridCLRData"]), false);

  // Conflict marker parsing & resolution helpers.
  const cCode = fs.readFileSync(path.join(__dirname, "..", "conflicts.js"), "utf8").replace(/export /g, "");
  const cf = new Function(cCode + "\nreturn { parseConflicts, conflictResolutionEdit, resolveAllConflictsText, activeConflictIndex };")();
  const sample = "a\n<<<<<<< HEAD\nours1\nours2\n=======\ntheirs1\n>>>>>>> branch\nb\n<<<<<<< HEAD\nonly-ours\n=======\n>>>>>>> empty-theirs\nc";
  const parsed = cf.parseConflicts(sample);
  assert.strictEqual(parsed.length, 2);
  assert.strictEqual(parsed[0].oursLabel, "HEAD");
  assert.strictEqual(parsed[0].theirsLabel, "branch");
  assert.strictEqual(parsed[0].oursText, "ours1\nours2");
  assert.strictEqual(parsed[0].theirsText, "theirs1");
  const eOurs = cf.conflictResolutionEdit(sample, parsed[0], "ours");
  assert.strictEqual(sample.slice(0, eOurs.start) + eOurs.text + sample.slice(eOurs.end),
    "a\nours1\nours2\nb\n<<<<<<< HEAD\nonly-ours\n=======\n>>>>>>> empty-theirs\nc");
  const eEmptyTheirs = cf.conflictResolutionEdit(sample, parsed[1], "theirs");
  assert.strictEqual(sample.slice(0, eEmptyTheirs.start) + eEmptyTheirs.text + sample.slice(eEmptyTheirs.end),
    "a\n<<<<<<< HEAD\nours1\nours2\n=======\ntheirs1\n>>>>>>> branch\nb\nc");
  assert.strictEqual(cf.resolveAllConflictsText(sample, "both").text,
    "a\nours1\nours2\ntheirs1\nb\nonly-ours\nc");

  // Emacs editor keybindings.
  const applyEmacs = (text, pos, op, opts) => m.emacsEdit(text, typeof pos === "number" ? { start: pos, end: pos } : pos, op, opts);
  const applyReplace = (text, res) => text.slice(0, res.replace.start) + res.replace.text + text.slice(res.replace.end);
  assert.strictEqual(applyEmacs("abc\ndef", 2, "b").cursor, 1);
  assert.strictEqual(applyEmacs("a😀b", 3, "b").cursor, 1); // steps over surrogate pair
  assert.strictEqual(applyEmacs("a😀b", 1, "f").cursor, 3);
  assert.strictEqual(applyEmacs("abc\ndef", { start: 1, end: 3 }, "b").cursor, 1);
  assert.strictEqual(applyEmacs("abc\ndef", { start: 1, end: 3 }, "f").cursor, 3);
  assert.strictEqual(applyEmacs("abc\ndef", 5, "a").cursor, 4);
  assert.strictEqual(applyEmacs("abc\ndef", 4, "e").cursor, 7);
  // Vertical movement preserves goalCol across a short middle line.
  const p1 = applyEmacs("abcdef\nxy\n123456", 15, "p"); // col 5 on line 3 -> line 2 clamped to end (9)
  assert.strictEqual(p1.cursor, 9);
  assert.strictEqual(p1.goalCol, 5);
  const p2 = applyEmacs("abcdef\nxy\n123456", p1.cursor, "p", { goalCol: p1.goalCol }); // line 1 col 5
  assert.strictEqual(p2.cursor, 5);
  const n1 = applyEmacs("abcdef\nxy\n123456", 5, "n");
  assert.strictEqual(n1.cursor, 9);
  const n2 = applyEmacs("abcdef\nxy\n123456", n1.cursor, "n", { goalCol: n1.goalCol });
  assert.strictEqual(n2.cursor, 15);
  // Editing operations.
  assert.strictEqual(applyReplace("a😀b", applyEmacs("a😀b", 3, "h")), "ab");
  assert.strictEqual(applyReplace("a😀b", applyEmacs("a😀b", 1, "d")), "ab");
  const k1 = applyEmacs("hello world\nnext", 5, "k");
  assert.strictEqual(applyReplace("hello world\nnext", k1), "hello\nnext");
  assert.strictEqual(k1.killRing, " world");
  const k2 = applyEmacs("hello\nnext", 5, "k");
  assert.strictEqual(applyReplace("hello\nnext", k2), "hellonext");
  assert.strictEqual(applyReplace("hello world", applyEmacs("hello world", 5, "u")), " world");
  assert.strictEqual(applyReplace("foo bar  ", applyEmacs("foo bar  ", 9, "w")), "foo ");
  assert.strictEqual(applyReplace("xy", applyEmacs("xy", 2, "y", { killRing: " world" })), "xy world");
  assert.strictEqual(applyReplace("ab", applyEmacs("ab", 1, "t")), "ba");
  assert.strictEqual(applyEmacs("abc", 1, "k", { readonly: true }), null);

  // Commit history Up/Down navigation preserves unsent draft and clamps at ends.
  const msgs = ["feat: second", "fix: first"];
  assert.strictEqual(m.stepCommitHistory({ index: -1, draft: "" }, "up", [], "wip"), null);
  assert.strictEqual(m.stepCommitHistory({ index: -1, draft: "" }, "down", msgs, "wip"), null);
  const h1 = m.stepCommitHistory({ index: -1, draft: "" }, "up", msgs, "wip");
  assert.deepStrictEqual(h1, { index: 0, draft: "wip", text: "feat: second" });
  const h2 = m.stepCommitHistory(h1, "up", msgs, h1.text);
  assert.deepStrictEqual(h2, { index: 1, draft: "wip", text: "fix: first" });
  const h3 = m.stepCommitHistory(h2, "up", msgs, h2.text);
  assert.deepStrictEqual(h3, { index: 1, draft: "wip", text: "fix: first" });
  const h4 = m.stepCommitHistory(h3, "down", msgs, h3.text);
  assert.deepStrictEqual(h4, { index: 0, draft: "wip", text: "feat: second" });
  const h5 = m.stepCommitHistory(h4, "down", msgs, h4.text);
  assert.deepStrictEqual(h5, { index: -1, draft: "", text: "wip" });

  // Active commit history: prepends newest, deduplicates, caps, and parses safely.
  let hist = m.recordCommitMessage([], "  feat: first  ");
  hist = m.recordCommitMessage(hist, "fix: second");
  hist = m.recordCommitMessage(hist, "feat: first");
  assert.deepStrictEqual(hist, ["feat: first", "fix: second"]);
  assert.deepStrictEqual(m.recordCommitMessage(hist, "   "), ["feat: first", "fix: second"]);
  assert.deepStrictEqual(m.recordCommitMessage(["a", "b", "c"], "d", 3), ["d", "a", "b"]);
  assert.deepStrictEqual(m.readCommitHistoryMap("bad json"), {});
  assert.deepStrictEqual(
    m.readCommitHistoryMap(JSON.stringify({ k1: ["ok", "", 123], k2: "nope" })),
    { k1: ["ok"] }
  );

  await require("./check-changes-ui.cjs").runChangesUiChecks();

  console.log("ok: model, tree, store, push preferences, file menu, services, changes ui");
})();
