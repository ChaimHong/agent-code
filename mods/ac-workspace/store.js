// The workspace's saved state, bucketed by space. Switching spaces switches that space's own
// editor tabs, picked view and panel layout instead of mixing every space into one list.
// Pure: reading and writing localStorage stays in main.js, so this is checkable on its own.
//
// A bucket is { view, sidebar, split, diffSplit, historyHeight, folds, changeTree, collapsedDirs, tabs, active, picked, addedRepos }.
// `tabs` carries only what can be saved; the editor state, text and diff rows are dropped and
// read again when the tab is shown. Old single-bucket data is kept under "*" until a space
// claims it on first load, so an upgrade brings the currently open editor into that space.

const VIEWS = ["files", "changes"];
const SIDEBAR = 268, DIFF_DEFAULT = 0.5, DIFF_MIN = 0.18, DIFF_MAX = 0.82;
export const STORE = "ac-workspace.v1";

// The editor tab bar's order: a tab with `pinned` (a number, the pin's place) comes first,
// lowest first; the rest keep the order they were opened. VS Code's: pinning moves a tab to
// the front, and the pins stay in the order they were pinned.
// Pure, so the rule is checkable without a window.
export function tabOrder(tabs) {
  const rank = (t) => (typeof t.pinned === "number" ? t.pinned : Infinity);
  return tabs.map((t, i) => ({ t, i, r: rank(t) }))
    .sort((a, b) => (a.r === b.r ? a.i - b.i : a.r - b.r))
    .map((x) => x.t);
}

// The next pin's place: after the last pinned tab, so pins keep the order they were made.
export function nextPinPlace(tabs) {
  const places = tabs.map((t) => t.pinned).filter((p) => typeof p === "number");
  return places.length ? Math.max(...places) + 1 : 0;
}

function cleanRepos(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set(), out = [];
  for (const r of list) {
    if (!r || typeof r.cwd !== "string") continue;
    const on = typeof r.on === "string" ? r.on : null;
    const k = `${on ?? ""}\0${r.cwd}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ cwd: r.cwd, on });
  }
  return out;
}

export function blank() {
  return { view: "files", sidebar: SIDEBAR, split: true, diffSplit: DIFF_DEFAULT, historyHeight: null, outlineHeight: null, folds: {}, changeTree: true, softWrap: true, collapsedDirs: [], tabs: [], active: null, picked: null, addedRepos: [] };
}

function clean(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return blank();
  const ratio = Number(v.diffSplit);
  return {
    view: VIEWS.includes(v.view) ? v.view : "files",
    sidebar: Number(v.sidebar) || SIDEBAR,
    split: v.split !== false,
    diffSplit: ratio >= DIFF_MIN && ratio <= DIFF_MAX ? ratio : DIFF_DEFAULT,
    historyHeight: Number(v.historyHeight) > 0 ? Number(v.historyHeight) : null,
    outlineHeight: Number(v.outlineHeight) > 0 ? Number(v.outlineHeight) : null,
    folds: v.folds && typeof v.folds === "object" && !Array.isArray(v.folds) ? v.folds : {},
    // Changes as a tree of folders, and the folders folded in it (paths, as absolute ones).
    changeTree: v.changeTree !== false,
    softWrap: v.softWrap !== false,
    collapsedDirs: Array.isArray(v.collapsedDirs) ? v.collapsedDirs.filter((p) => typeof p === "string") : [],
    tabs: Array.isArray(v.tabs) ? v.tabs.filter((t) => t && typeof t.path === "string").map((t) => ({ ...t, state: null, text: null, saved: null, rows: null, pairs: null, image: null, imageDiff: null, stale: null, reading: false, dirty: false, overwriting: false, mdSelText: null, mdLastText: null, mdSuppressAuto: false, pendingJump: null, mdScanned: false, tokens: null, sel: null })) : [],
    active: typeof v.active === "string" ? v.active : null,
    picked: v.picked && typeof v.picked.cwd === "string"
      ? { cwd: v.picked.cwd, on: typeof v.picked.on === "string" ? v.picked.on : null } : null,
    addedRepos: cleanRepos(v.addedRepos),
  };
}

// Turn the raw localStorage string into { v: 2, spaces: { [spaceId]: bucket } }.
export function readBuckets(raw) {
  let v;
  try { v = JSON.parse(raw ?? "{}"); } catch { v = {}; }
  if (!v || typeof v !== "object" || Array.isArray(v)) v = {};
  if (v.v === 2 && v.spaces && typeof v.spaces === "object" && !Array.isArray(v.spaces)) return { v: 2, spaces: v.spaces };
  const legacy = v.tabs !== undefined || v.view !== undefined ? v : null;
  return { v: 2, spaces: legacy ? { "*": legacy } : {} };
}

// The state for `id`, claiming the migrated legacy bucket for the first space that asks.
export function loadBucket(buckets, id) {
  let raw = buckets.spaces[id];
  if (!raw && buckets.spaces["*"]) {
    raw = buckets.spaces["*"];
    buckets.spaces[id] = raw;
    delete buckets.spaces["*"];
  }
  return clean(raw);
}

// Save one bucket without touching the others. Runtime fields go away before the string write:
// a stale mark, a half-finished read or a dirty flag must not outlive the window that set it.
export function saveBucket(buckets, id, state) {
  const tabs = (state.tabs ?? []).map(({ state: _state, text: _text, saved: _saved, rows: _rows, pairs: _pairs,
    image: _image, imageDiff: _imageDiff,
    stale: _stale, reading: _reading, dirty: _dirty, overwriting: _overwriting, mdSelText: _mdSelText,
    mdLastText: _mdLastText, mdSuppressAuto: _mdSuppressAuto, pendingJump: _pendingJump,
    mdScanned: _mdScanned, tokens: _tokens, sel: _sel, jumped: _jumped, ...rest }) => rest);
  buckets.spaces[id] = {
    view: state.view, sidebar: state.sidebar, split: state.split, diffSplit: state.diffSplit,
    historyHeight: state.historyHeight, outlineHeight: state.outlineHeight, folds: state.folds, changeTree: state.changeTree !== false,
    softWrap: state.softWrap !== false,
    collapsedDirs: Array.isArray(state.collapsedDirs) ? state.collapsedDirs : [],
    tabs, active: state.active, picked: state.picked ?? null, addedRepos: cleanRepos(state.addedRepos),
  };
  return buckets;
}
