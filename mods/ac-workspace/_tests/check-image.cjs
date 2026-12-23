const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const MOD = path.resolve(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(MOD, f), "utf8");
const stripModule = (s) => s.replace(/^import .*$/gm, "").replace(/^export /gm, "");

const el = (tag, arg) => {
  const node = { tag, arg, children: [] };
  const proxy = new Proxy(node, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === "child") return (c) => { if (c != null) target.children.push(c); return proxy; };
      if (prop === "when") return (cond, fn) => { if (cond) fn(proxy); return proxy; };
      return () => proxy;
    },
  });
  return proxy;
};

const env = {
  div: (a) => el("div", a),
  image: (p) => el("image", p),
  h_flex: () => el("h_flex"),
  v_flex: () => el("v_flex"),
  Scrollbar: { vertical: () => el("scrollbar"), horizontal: () => el("scrollbar") },
  v_virtual_list: () => el("v_virtual_list"),
  settings: () => ({ zoom: 1, font_family: "Menlo" }),
  exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  appHome: () => "/tmp/herdr-test-home",
  checking: () => true,
  Buffer,
  console,
};

const wrap = (file, names) => `(() => {\n${stripModule(read(file))}\nObject.assign(globalThis, { ${names.join(", ")} });\n})();`;
const ctx = vm.createContext({ ...env, globalThis: null });
ctx.globalThis = ctx;

vm.runInContext([
  wrap("model.js", ["tokenize", "familyOf", "markdownRow", "isMarkdownPath", "diffMapBars"]),
  wrap("tree.js", ["nameOf"]),
  wrap("image-cache.js", ["isImagePath", "extOf", "diffImageSpecs"]),
  wrap("diff-view.js", ["diffSplitEnabled", "diffBody"]),
].join("\n"), ctx);

// 1. isImagePath
assert.strictEqual(ctx.isImagePath("/a/b/logo.PNG"), true);
assert.strictEqual(ctx.isImagePath("assets/icon.svg"), true);
assert.strictEqual(ctx.isImagePath("photo.webp"), true);
assert.strictEqual(ctx.isImagePath("main.js"), false);
assert.strictEqual(ctx.isImagePath("README.md"), false);

// 2. diffImageSpecs: commit diff
assert.deepStrictEqual(
  JSON.parse(JSON.stringify(ctx.diffImageSpecs({
    path: "new.png",
    status: "R",
    file: { from: "old.png", status: "R" },
    commit: { hash: "abc123", parents: ["def456"] },
  }))),
  {
    before: { kind: "git", rev: "def456:old.png", path: "old.png" },
    after: { kind: "git", rev: "abc123:new.png", path: "new.png" },
  }
);

assert.deepStrictEqual(
  JSON.parse(JSON.stringify(ctx.diffImageSpecs({
    path: "added.png",
    status: "A",
    commit: { hash: "abc123", parents: ["def456"] },
  }))),
  {
    before: null,
    after: { kind: "git", rev: "abc123:added.png", path: "added.png" },
  }
);

// 3. diffImageSpecs: worktree & index
assert.deepStrictEqual(
  JSON.parse(JSON.stringify(ctx.diffImageSpecs({
    root: "/repo",
    path: "pic.png",
    side: "index",
    hasHead: true,
    status: "M",
    file: { status: "M", indexStatus: "M" },
  }))),
  {
    before: { kind: "git", rev: "HEAD:pic.png", path: "pic.png" },
    after: { kind: "git", rev: ":0:pic.png", path: "pic.png" },
  }
);

assert.deepStrictEqual(
  JSON.parse(JSON.stringify(ctx.diffImageSpecs({
    root: "/repo",
    path: "pic.png",
    side: "worktree",
    hasHead: true,
    status: "M",
    file: { status: "M", worktreeStatus: "M" },
  }))),
  {
    before: { kind: "git", rev: ":0:pic.png", path: "pic.png" },
    after: { kind: "disk", absPath: "/repo/pic.png", path: "pic.png" },
  }
);

assert.deepStrictEqual(
  JSON.parse(JSON.stringify(ctx.diffImageSpecs({
    root: "/repo",
    path: "untracked.png",
    side: "worktree",
    hasHead: true,
    status: "?",
    file: { status: "?", fresh: true },
  }))),
  {
    before: null,
    after: { kind: "disk", absPath: "/repo/untracked.png", path: "untracked.png" },
  }
);

// 4. diffBody rendering for imageDiff
const theme = { border: "#333", surface: "#111", chrome: "#222", ansi1: "#f00", ansi2: "#0f0", dim: "#888" };
const ws = { split: true, editorWidth: 900 };
const wide = ctx.diffBody(ws, {
  path: "a.png",
  rows: [],
  pairs: [],
  imageDiff: { before: { path: "cache/ac-workspace/b.png" }, after: { path: "cache/ac-workspace/a.png" } },
}, theme, { width: 900, height: 600 }, "Menlo", {});
assert.strictEqual(wide.tag, "h_flex");
assert.strictEqual(wide.children.length, 2);

const narrow = ctx.diffBody(ws, {
  path: "a.png",
  rows: [],
  pairs: [],
  imageDiff: { before: { path: "cache/ac-workspace/b.png" }, after: { path: "cache/ac-workspace/a.png" } },
}, theme, { width: 400, height: 600 }, "Menlo", {});
assert.strictEqual(narrow.tag, "v_flex");
assert.strictEqual(narrow.children.length, 2);

console.log("ok: image preview & image diff specs/rendering");
