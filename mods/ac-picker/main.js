// Unified quick-open picker for the `ch` layout: searches spaces/tabs/agents
// and files across all open spaces. File indexing and fuzzy scoring run in small
// async chunks outside `render()` so QuickJS never hits its interrupt limit and
// typing / Backspace stays instant even with 40,000+ files.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  agents, spaces, panes, terminals, run, hc, exec, checking, home,
  theme, settings, props, closeOverlay, shared, setShared,
} from "herdr";

const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
const PROJECT_COLORS = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
const RECENT_KEY = "ac-picker.recent-files";
const MAX_RECENT = 25;
const MAX_FILES_EMPTY = 15;
const MAX_FILES_SEARCH = 60;
const SEARCH_CHUNK = 2000;
const INDEX_CHUNK = 4000;

function spaceColors() {
  const ids = new Set(spaces().map((p) => p.id));
  const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
  let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
  for (const p of spaces()) {
    if (kept[p.id] || p.name === "~") continue;
    const uses = (c) => Object.values(kept).filter((v) => v === c).length;
    kept[p.id] = PROJECT_COLORS.reduce((best, c) => (uses(c) < uses(best) ? c : best));
    changed = true;
  }
  if (changed) setShared("space.colors", kept);
  return kept;
}

function spaceColor(t, p) {
  if (p.name === "~") return t.dim;
  const c = spaceColors()[p.id] ?? PROJECT_COLORS[0];
  return c.startsWith("#") ? c : (MARK[c] ?? t[c]);
}

const EMOJI = /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|(?=[\u{1F000}-\u{1FFFF}])\p{Extended_Pictographic}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)(?![\p{Grapheme_Extend}\p{Emoji_Modifier}\u200D])/u;
function spaceAvatar(name) {
  return EMOJI.exec(name)?.[0] ?? ([...name][0]?.toUpperCase() ?? "?");
}

function joinPath(root, rel) {
  if (!root) return rel;
  return root.endsWith("/") ? `${root}${rel}` : `${root}/${rel}`;
}

function splitRel(rel) {
  const slash = rel.lastIndexOf("/");
  if (slash < 0) return { name: rel, dir: "" };
  return { name: rel.slice(slash + 1), dir: rel.slice(0, slash) };
}

function cwdBase(cwd) {
  if (!cwd) return "";
  const cleanPath = cwd.replace(/[\\/]+$/, "");
  if (!cleanPath) return "/";
  const idx = Math.max(cleanPath.lastIndexOf("/"), cleanPath.lastIndexOf("\\"));
  return idx >= 0 ? cleanPath.slice(idx + 1) : cleanPath;
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator,
// and Codex's blinking "[ ! ] " / "[ . ] " mark. Keeps leading brackets/quotes/emojis.
const cleanTitle = (s) =>
  (s ?? "")
    .replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "")
    .trim();

function pickLeadPane(tabPanes) {
  let lead = null;
  for (const p of tabPanes) {
    if (!p.terminal) continue;
    if (!lead || (!lead.program?.agent && (p.program?.agent || (!lead.focused && p.focused)))) {
      lead = p;
    }
  }
  return lead ?? tabPanes[0] ?? null;
}

function isTellingTitle(rawTitle, clean, lead) {
  if (!clean) return false;
  const prog = lead?.program?.name;
  const path = /^[~/]|^[A-Za-z]:\\/.test((rawTitle ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  return (
    clean !== lead?.terminal &&
    clean !== prog &&
    !path &&
    !clean.includes("@") &&
    clean.toLowerCase() !== lead?.program?.key
  );
}

function describeTab(space, ctx, tabPanes, mine, intents) {
  const lead = pickLeadPane(tabPanes);
  const prog = lead?.program?.name;
  const rawTitle = lead?.title ?? "";
  const live = cleanTitle(rawTitle);
  const telling = isTellingTitle(rawTitle, live, lead);
  const folder = cwdBase(lead?.cwd);
  const branch = lead?.branch || null;
  const whoList = mine.map((a) => a.program?.name ?? "agent");
  const who = whoList.join(" · ");
  const intent =
    (lead?.terminal ? intents?.[lead.terminal]?.intent : null) ??
    mine.map((a) => intents?.[a.address]?.intent).find(Boolean) ??
    null;

  let title = ctx.name;
  if (ctx.named) {
    title = ctx.name;
  } else if (intent) {
    title = intent;
  } else if (telling) {
    title = live;
  } else if (lead?.program?.agent) {
    title = who || prog || "Agent";
  } else if (prog && !lead?.program?.shell) {
    title = prog;
  } else if (folder && folder !== space.name) {
    title = folder;
  } else if (branch) {
    title = branch;
  } else if (prog) {
    title = prog;
  }

  // Secondary context on the right: avoid repeating the exact primary title.
  const metaParts = [];
  if (who && who !== title) {
    metaParts.push(who);
  } else if (!who && prog && prog !== title) {
    metaParts.push(prog);
  }
  if (branch && branch !== title && branch !== space.branch) {
    metaParts.push(branch);
  }
  if (folder && folder !== title && folder !== space.name && !metaParts.includes(folder)) {
    metaParts.push(folder);
  }
  if (tabPanes.length > 1 && !who.includes("·")) {
    metaParts.push(`${tabPanes.length} panes`);
  }

  return {
    title,
    lead,
    program: lead?.program ?? mine[0]?.program ?? null,
    meta: metaParts.join(" · "),
    searchExtra: [
      title,
      ...tabPanes.flatMap((p) => [p.name, cleanTitle(p.title), p.program?.name, p.branch, cwdBase(p.cwd)]),
    ]
      .filter(Boolean)
      .join(" "),
  };
}

function loadJson(key, fallback) {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "null");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}

function isSepCode(c) {
  return c === 47 || c === 92 || c === 95 || c === 45 || c === 46 || c === 32;
}

function isUpperCode(c) {
  return c >= 65 && c <= 90;
}

function scoreToken(tok, rel, lower, nameStart) {
  const qLen = tok.length;
  const tLen = lower.length;
  if (qLen === 0) return 0;
  if (qLen > tLen) return null;

  let pos = 0;
  for (let qi = 0; qi < qLen; qi++) {
    const found = lower.indexOf(tok[qi], pos);
    if (found < 0) return null;
    pos = found + 1;
  }

  let score = 0;
  const subName = lower.indexOf(tok, nameStart);
  if (subName === nameStart) score += 520;
  else if (subName > nameStart) score += 360;
  else if (lower.includes(tok)) score += 140;

  if (qLen === 1) {
    return score - tLen * 0.15;
  }

  let qi = 0;
  let prev = -2;
  let allInName = true;
  for (let ti = 0; ti < tLen && qi < qLen; ti++) {
    if (lower[ti] === tok[qi]) {
      if (ti < nameStart) allInName = false;
      let bonus = 1;
      if (ti === prev + 1) bonus += 16;
      else if (prev >= 0) score -= Math.min(8, ti - prev - 1);
      if (ti === 0 || isSepCode(rel.charCodeAt(ti - 1))) bonus += 24;
      else if (isUpperCode(rel.charCodeAt(ti)) && !isUpperCode(rel.charCodeAt(ti - 1))) bonus += 18;
      if (ti === nameStart) bonus += 32;
      score += bonus;
      prev = ti;
      qi++;
    }
  }
  if (allInName) score += 280;
  return score - tLen * 0.15;
}

function insertTopK(top, item, k) {
  const s = item.score;
  if (top.length >= k && s <= top[top.length - 1].score) return;
  let lo = 0;
  let hi = top.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (top[mid].score >= s) lo = mid + 1;
    else hi = mid;
  }
  top.splice(lo, 0, item);
  if (top.length > k) top.pop();
}

function resolveSpaceRoots() {
  const allSpaces = spaces();
  const allPanes = panes();
  const userHome = home();
  const paneByTab = new Map();
  for (const p of allPanes) {
    if (!paneByTab.has(p.tab)) paneByTab.set(p.tab, p);
  }

  const roots = [];
  const seen = new Set();
  const ordered = [
    ...allSpaces.filter((s) => s.active),
    ...allSpaces.filter((s) => !s.active),
  ];

  for (const s of ordered) {
    let cwd = "";
    const activeTab = s.tabs.find((t) => t.active) ?? s.tabs[0];
    if (activeTab && paneByTab.get(activeTab.id)?.cwd) {
      cwd = paneByTab.get(activeTab.id).cwd;
    } else {
      for (const t of s.tabs) {
        const p = paneByTab.get(t.id);
        if (p?.cwd) { cwd = p.cwd; break; }
      }
    }
    if (!cwd) cwd = s.folder || "";
    if (!cwd || (!s.machine && cwd === userHome)) continue;

    const key = `${s.machine ?? ""}:${cwd}`;
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push({
      key,
      root: cwd,
      machine: s.machine ?? null,
      spaceId: s.id,
      spaceName: s.name,
      spaceLower: s.name.toLowerCase(),
      active: s.active,
    });
  }
  return roots;
}

export default class ChPicker extends View {
  init(_props, cx) {
    this.filter = "";
    this.appliedFilter = "";
    this.searchSeq = 0;
    this.searching = false;
    this.matchedFiles = [];

    this.input = InputState.new({ placeholder: "Go to a tab, agent, or file…" });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      const seq = ++this.searchSeq;
      if (!this.filter.trim()) {
        this.appliedFilter = "";
        this.searching = false;
        this.matchedFiles = this.emptyFiles();
        this.at = null;
        cx.notify();
        return;
      }
      // Update tab filter immediately; run file search in debounced async chunks.
      this.appliedFilter = this.filter;
      this.at = 0;
      cx.notify();
      cx.timer.after(20, (cx) => {
        if (seq !== this.searchSeq) return;
        this.startChunkedSearch(seq, this.filter, cx);
      });
    });
    this.input.on("submit", (_e, cx) => {
      const pickable = this.rows().filter((r) => !this.isHeader(r));
      this.go(pickable[this.at ?? 0], cx);
    });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());

    this.at = null;
    this.scroll = 0;
    this.showEarlier = false;
    this.machines = [];
    this.recentMap = loadJson(RECENT_KEY, {});
    this.roots = resolveSpaceRoots();
    this.indexByRoot = new Map();
    this.scanning = 0;
    this.handle = cx.focus_handle();

    if (!checking()) {
      cx.spawn(async (cx) => {
        try {
          const r = await hc(["machine", "ls", "--json"]);
          if (r.code === 0) {
            this.machines = (JSON.parse(r.stdout).machines ?? [])
              .filter((m) => m.state === "connected" && !m.temporary)
              .map((m) => m.name);
          }
        } catch {}
        cx.notify();
      });

      for (const r of this.roots) {
        this.scanning++;
        cx.spawn(async (cx) => {
          const idx = await this.scanAndIndex(r.root, r.machine, cx);
          this.indexByRoot.set(r.key, idx);
          this.scanning = Math.max(0, this.scanning - 1);
          if (!this.filter.trim()) {
            this.matchedFiles = this.emptyFiles();
            cx.notify();
          } else {
            const seq = ++this.searchSeq;
            this.startChunkedSearch(seq, this.filter, cx);
          }
        });
      }
    }
  }

  async scanAndIndex(cwd, on, cx) {
    let lines = [];
    try {
      const r = await exec("rg", ["--files", "--color=never", "--hidden", "-g", "!.git"], { cwd, on, timeout: 8000 });
      if (r.code === 0 || r.stdout) {
        lines = r.stdout.split("\n");
      }
    } catch {}
    if (!lines.length) {
      try {
        const r = await exec(
          "find",
          [".", "-maxdepth", "5", "-not", "-path", "*/.*", "-type", "f"],
          { cwd, on, timeout: 8000 },
        );
        if (r.code === 0) {
          lines = r.stdout.split("\n").map((s) => s.replace(/^\.\//, ""));
        }
      } catch {}
    }

    const rels = [];
    const lowers = [];
    const nameStarts = [];
    for (let i = 0; i < lines.length; i++) {
      const rel = lines[i].trim();
      if (rel) {
        rels.push(rel);
        lowers.push(rel.toLowerCase());
        const slash = rel.lastIndexOf("/");
        nameStarts.push(slash >= 0 ? slash + 1 : 0);
      }
      if ((i + 1) % INDEX_CHUNK === 0) {
        await new Promise((resolve) => cx.timer.after(0, resolve));
      }
    }
    return { rels, lowers, nameStarts };
  }

  emptyFiles() {
    const activeRoot = this.roots[0];
    if (!activeRoot) return [];
    const idx = this.indexByRoot.get(activeRoot.key);
    if (!idx) return [];
    const recentList = Array.isArray(this.recentMap[activeRoot.key]) ? this.recentMap[activeRoot.key] : [];
    const relSet = new Set(idx.rels);
    const seen = new Set();
    const out = [];

    for (const rel of recentList) {
      if (relSet.has(rel) && !seen.has(rel)) {
        seen.add(rel);
        out.push({
          kind: "file",
          rel,
          path: joinPath(activeRoot.root, rel),
          rootKey: activeRoot.key,
          spaceName: activeRoot.spaceName,
          fromActive: true,
          recent: true,
          ...splitRel(rel),
        });
      }
    }
    for (let i = 0; i < idx.rels.length && out.length < MAX_FILES_EMPTY; i++) {
      const rel = idx.rels[i];
      if (!seen.has(rel)) {
        seen.add(rel);
        out.push({
          kind: "file",
          rel,
          path: joinPath(activeRoot.root, rel),
          rootKey: activeRoot.key,
          spaceName: activeRoot.spaceName,
          fromActive: true,
          recent: false,
          ...splitRel(rel),
        });
      }
    }
    return out;
  }

  materializeTop(top) {
    return top.map(({ rootIdx, rel, recent, score }) => {
      const r = this.roots[rootIdx];
      return {
        kind: "file",
        rel,
        path: joinPath(r.root, rel),
        rootKey: r.key,
        spaceName: r.spaceName,
        fromActive: r.active,
        recent,
        score,
        ...splitRel(rel),
      };
    });
  }

  startChunkedSearch(seq, rawFilter, cx) {
    const f = rawFilter.trim().toLowerCase();
    const tokens = f ? f.split(/\s+/).filter(Boolean) : [];
    if (!tokens.length) {
      this.searching = false;
      this.matchedFiles = this.emptyFiles();
      cx.notify();
      return;
    }

    this.searching = true;
    const top = [];
    let rootIdx = 0;
    let fileIdx = 0;

    const recentRanks = this.roots.map((r) => {
      const list = Array.isArray(this.recentMap[r.key]) ? this.recentMap[r.key] : [];
      return new Map(list.map((rel, i) => [rel, i]));
    });

    const step = (cx) => {
      if (seq !== this.searchSeq) return;
      let budget = SEARCH_CHUNK;
      let rootFinished = false;

      while (rootIdx < this.roots.length && budget > 0) {
        const r = this.roots[rootIdx];
        const idx = this.indexByRoot.get(r.key);
        if (!idx) {
          rootIdx++;
          fileIdx = 0;
          continue;
        }
        const { rels, lowers, nameStarts } = idx;
        const recentRank = recentRanks[rootIdx];
        const baseBonus = r.active ? 150 : 0;
        const spaceLower = r.spaceLower;
        const end = Math.min(rels.length, fileIdx + budget);

        for (let i = fileIdx; i < end; i++) {
          const rel = rels[i];
          const lower = lowers[i];
          const nameStart = nameStarts[i];
          let totalScore = baseBonus;
          let ok = true;

          for (let ti = 0; ti < tokens.length; ti++) {
            const tok = tokens[ti];
            const s = scoreToken(tok, rel, lower, nameStart);
            if (s !== null) {
              totalScore += s;
            } else if (tokens.length > 1 && spaceLower.includes(tok)) {
              totalScore += 40;
            } else {
              ok = false;
              break;
            }
          }
          if (!ok) continue;

          const rRank = recentRank.get(rel);
          const isRecent = rRank !== undefined;
          if (isRecent) totalScore += 800 - rRank * 10;

          insertTopK(top, {
            rootIdx,
            rel,
            recent: isRecent,
            score: totalScore,
          }, MAX_FILES_SEARCH);
        }

        budget -= end - fileIdx;
        fileIdx = end;
        if (fileIdx >= rels.length) {
          rootIdx++;
          fileIdx = 0;
          rootFinished = true;
        }
      }

      if (rootIdx >= this.roots.length) {
        this.searching = false;
        this.matchedFiles = this.materializeTop(top);
        cx.notify();
      } else {
        if (rootFinished) {
          this.matchedFiles = this.materializeTop(top);
          cx.notify();
        }
        cx.timer.after(0, step);
      }
    };

    step(cx);
  }

  isHeader(r) {
    return r.kind === "head" || r.kind === "file-head";
  }

  close() {
    this.searchSeq++;
    closeOverlay(props().overlay);
  }

  recordRecent(rootKey, rel) {
    if (!rootKey) return;
    const prev = Array.isArray(this.recentMap[rootKey]) ? this.recentMap[rootKey] : [];
    const next = [rel, ...prev.filter((x) => x !== rel)].slice(0, MAX_RECENT);
    this.recentMap = { ...this.recentMap, [rootKey]: next };
    saveJson(RECENT_KEY, this.recentMap);
  }

  totalScannedFiles() {
    let n = 0;
    for (const idx of this.indexByRoot.values()) n += idx.rels.length;
    return n;
  }

  rows() {
    const f = this.appliedFilter.trim().toLowerCase();
    const tokens = f ? f.split(/\s+/).filter(Boolean) : [];
    const all = agents();
    const allPanes = panes();
    const intents = shared("ac-agents.intents") ?? {};
    const live = terminals().filter((x) => x.state === "live");
    const teamOf = (addrs) => {
      let n = 0;
      const walk = (a) => live.filter((x) => x.parent === a).forEach((k) => (n++, walk(k.address)));
      addrs.forEach(walk);
      return n;
    };
    const groups = spaces().map((w) => {
      const ctxs = w.tabs
        .map((ctx) => {
          const mine = all.filter((a) => a.tab === ctx.id);
          const tabPanes = allPanes.filter((p) => p.tab === ctx.id);
          const desc = describeTab(w, ctx, tabPanes, mine, intents);
          return { w, ctx, mine, team: teamOf(mine.map((a) => a.address)), ...desc };
        })
        .filter((c) => {
          if (!tokens.length) return true;
          const hay = [w.name, c.ctx.name, c.searchExtra, ...c.mine.map((a) => a.program?.name ?? "")]
            .join(" ")
            .toLowerCase();
          return tokens.every((tok) => hay.includes(tok));
        });
      return { w, ctxs };
    });

    const fileRows = this.matchedFiles;
    const out = [];

    if (!f) {
      const busy = groups.filter((p) => p.w.status && p.ctxs.length);
      const quiet = groups.filter((p) => !p.w.status && p.ctxs.length);
      busy.sort((a, b) => (b.w.status === "blocked") - (a.w.status === "blocked"));
      const add = (p) => {
        out.push({ kind: "head", w: p.w });
        for (const c of p.ctxs) out.push({ kind: "ctx", ...c });
      };
      busy.forEach(add);
      if (quiet.length) {
        out.push({ kind: "earlier", count: quiet.length });
        if (this.showEarlier) quiet.forEach(add);
      }
      if (fileRows.length || this.scanning > 0) {
        const activeRoot = this.roots[0];
        out.push({
          kind: "file-head",
          label: activeRoot ? `Files · ${activeRoot.spaceName}` : "Files",
          loading: this.scanning > 0,
          count: this.totalScannedFiles(),
        });
        for (const fr of fileRows) out.push(fr);
      }
      out.push({ kind: "new" });
      out.push({ kind: "space", machine: null });
      for (const m of this.machines) out.push({ kind: "space", machine: m });
      return out;
    }

    const tabGroups = groups.filter((p) => p.ctxs.length);
    const strongTabMatch = tabGroups.some((g) =>
      g.ctxs.some(
        (c) =>
          c.ctx.name.toLowerCase().includes(f) ||
          c.title.toLowerCase().includes(f) ||
          c.mine.some((a) => (a.program?.name ?? "").toLowerCase().includes(f)),
      ),
    );
    const emitTabs = () => {
      for (const p of tabGroups) {
        out.push({ kind: "head", w: p.w });
        for (const c of p.ctxs) out.push({ kind: "ctx", ...c });
      }
    };
    const emitFiles = () => {
      if (!fileRows.length && this.scanning === 0 && !this.searching) return;
      out.push({
        kind: "file-head",
        label: this.roots.length > 1 ? `Files · ${this.roots.length} spaces` : "Files",
        loading: this.scanning > 0 || this.searching,
        count: this.totalScannedFiles(),
      });
      for (const fr of fileRows) out.push(fr);
    };

    if (fileRows.length && !strongTabMatch) {
      emitFiles();
      emitTabs();
    } else {
      emitTabs();
      emitFiles();
    }
    return out;
  }

  go(r, cx) {
    if (!r) return;
    if (r.kind === "earlier") {
      this.at = this.rows().filter((x) => !this.isHeader(x)).findIndex((x) => x.kind === "earlier");
      this.showEarlier = !this.showEarlier;
      this.input.focus();
      cx.notify();
      return;
    }
    this.close();
    if (r.kind === "file") {
      this.recordRecent(r.rootKey, r.rel);
      run("layout.show", { id: "panel" });
      run(`ac-workspace.open:${r.path}`);
    } else if (r.kind === "ctx") {
      run("tab.select", { id: r.ctx.id });
    } else if (r.kind === "new") {
      run("tab.new");
    } else if (r.kind === "space") {
      run("space.new", { machine: r.machine ?? "" });
    }
  }

  glyph(t, st) {
    if (st === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900);
    return div().w(12).flex_none().text_color(t[st] ?? t.dim).child(st === "idle" ? "○" : st ? "●" : "·");
  }

  render() {
    const t = theme();
    const rows = this.rows();
    const pickable = rows.filter((r) => !this.isHeader(r));
    if (this.at === null) {
      const activeIdx = pickable.findIndex((r) => r.kind === "ctx" && r.w.active && r.ctx.active);
      this.at = activeIdx >= 0 ? activeIdx : 0;
    }
    this.at = pickable.length ? Math.min(this.at, pickable.length - 1) : 0;
    const sel = pickable[this.at];

    const H = { head: 29, "file-head": 29, earlier: 35, new: 36, ctx: 32, file: 32, space: 32 };
    const tops = [];
    let y = 0;
    rows.forEach((r) => { tops.push(y); y += H[r.kind] ?? 32; });
    const total = y;
    const height = Math.min(360, this.listHeight ?? 360);
    const fixed = total > height;
    const maxScroll = Math.max(0, total - height);
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));
    const si = rows.indexOf(sel);
    if (si >= 0) {
      if (tops[si] < this.scroll) this.scroll = tops[si];
      if (tops[si] + (H[sel.kind] ?? 32) > this.scroll + height) this.scroll = tops[si] + (H[sel.kind] ?? 32) - height;
    }
    const place = (el, i) =>
      fixed
        ? el.absolute().left(0).right(0).top(tops[i] - this.scroll).bottom(height - (tops[i] + (H[rows[i].kind] ?? 32) - this.scroll))
        : el;
    const visible = (i) => !fixed || (tops[i] + (H[rows[i].kind] ?? 32) > this.scroll && tops[i] < this.scroll + height);

    const row = (r) => {
      if (r.kind === "head") {
        return h_flex()
          .px(10).pt(10).pb(3).gap(8).items_center().text_size(11).font_semibold().text_color(t.dim)
          .child(h_flex().size(18).rounded(5).bg(spaceColor(t, r.w)).items_center().justify_center().text_size(10.5).font_bold().text_color("#ffffff").child(spaceAvatar(r.w.name)))
          .child(r.w.name)
          .child(div().flex_1())
          .child(div().text_size(10.5).text_color(t.dim).child("tabs"));
      }
      if (r.kind === "file-head") {
        return h_flex()
          .px(10).pt(10).pb(3).gap(8).items_center().text_size(11).font_semibold().text_color(t.dim)
          .child(h_flex().size(18).rounded(5).bg(t.hover).items_center().justify_center()
            .child(svg("mods/ac-workspace/icons/folder.svg").size(11).text_color(t.accent)))
          .child(r.label)
          .child(div().flex_1())
          .child(div().text_size(10.5).text_color(t.dim).child(r.loading ? `scanning… (${r.count})` : `${r.count} files`));
      }
      if (r.kind === "earlier") {
        return h_flex()
          .id("pk-earlier")
          .mt(6).px(10).py(6).border_t(1).border_color(t.border).text_size(12).text_color(t.dim).cursor_pointer()
          .when(r === sel, (el) => el.bg(t.hover).text_color(t.foreground))
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.go(r, cx))
          .child(`earlier: ${r.count} quiet space${r.count > 1 ? "s" : ""} ${this.showEarlier ? "▴" : "▾"}`);
      }
      const on = r === sel;
      if (r.kind === "new" || r.kind === "space") {
        const label = r.kind === "new" ? "new tab" : r.machine ? `new space on ${r.machine}` : "new space";
        return h_flex()
          .id(r.kind === "new" ? "pk-new" : `pk-space-${r.machine ?? "here"}`)
          .mx(4).when(r.kind === "new", (el) => el.mt(4)).px(10).h(32).items_center().rounded(7).gap(8).text_color(t.muted).cursor_pointer()
          .when(on, (el) => el.bg(t.hover))
          .hover((s) => s.bg(t.hover))
          .on_click(() => this.go(r))
          .child(div().w(12).child("+"))
          .child(label);
      }
      if (r.kind === "file") {
        const badge = r.recent ? "recent" : !r.fromActive ? r.spaceName : "file";
        return h_flex()
          .id(`pk-file-${r.rootKey}-${r.rel}`)
          .mx(4).px(10).h(32).rounded(7).gap(10).items_center().cursor_pointer()
          .when(on, (el) => el.bg(t.hover))
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.go(r, cx))
          .child(svg("mods/ac-workspace/icons/file.svg").size(13).flex_none().text_color(r.recent ? t.accent : t.dim))
          .child(div().flex_none().text_color(t.foreground).when(r.recent, (d) => d.font_semibold()).child(r.name))
          .when(Boolean(r.dir), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(r.dir)))
          .when(!r.dir, (el) => el.child(div().flex_1()))
          .child(div().px(5).py(1).rounded(4).bg(t.background).text_size(10.5).text_color(r.recent ? t.accent : t.dim).child(badge));
      }
      const here = r.w.active && r.ctx.active;
      const prog = r.program;
      const teamLabel = r.team ? `+${r.team}` : "";
      const rightMeta = [r.meta, teamLabel].filter(Boolean).join(" · ");
      return h_flex()
        .id(`pk-${r.ctx.id}`)
        .mx(4).px(10).h(32).rounded(7).gap(8).items_center().cursor_pointer()
        .when(on, (el) => el.bg(t.hover))
        .hover((s) => s.bg(t.hover))
        .on_click(() => this.go(r))
        .child(this.glyph(t, r.ctx.status))
        .when(Boolean(prog?.icon), (el) =>
          el.child(prog.tint ? svg(prog.icon).size(13).flex_none().text_color(t.muted) : image(prog.icon).size(13).flex_none()),
        )
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).when(here, (d) => d.font_semibold()).child(r.title))
        .when(r.ctx.status === "blocked", (el) => el.child(div().flex_none().text_size(11).text_color(t.blocked).child("needs you")))
        .when(r.ctx.status === "done", (el) => el.child(div().flex_none().text_size(11).text_color(t.done).child("finished")))
        .when(Boolean(rightMeta), (el) => el.child(div().flex_none().max_w(220).truncate().text_size(11).text_color(t.dim).child(rightMeta)))
        .child(div().flex_none().text_size(10.5).text_color(t.dim).child(`#${r.ctx.index}`));
    };

    return v_flex()
      .id("ac-picker")
      .track_focus(this.handle)
      .w_full().min_h(0).p(18).gap(10).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") return this.close();
        if (!pickable.length) return;
        const ctrlOnly = e.modifiers.control && !e.modifiers.platform && !e.modifiers.alt && !e.modifiers.shift;
        if (k === "down" || (k === "n" && ctrlOnly)) this.at = (this.at + 1) % pickable.length;
        else if (k === "up" || (k === "p" && ctrlOnly)) this.at = (this.at + pickable.length - 1) % pickable.length;
        else if (k === "d" && e.modifiers.control) {
          if (sel?.kind === "ctx") {
            this.close();
            run("tab.close", { id: sel.ctx.id });
          }
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex().items_center()
          .child(div().flex_1().text_size(15).font_semibold().text_color(t.foreground).child("Go to…"))
          .child(
            div().id("picker-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.close())
              .child("Esc"),
          ),
      )
      .child(
        h_flex().h(36).flex_none().px(10).gap(8).items_center().rounded(9).border_1().border_color(t.accent).bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(15).text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)),
      )
      .child(
        v_flex()
          .id("pk-list")
          .on_size_change((size, cx) => {
            this.listHeight = size.height / settings().zoom;
            cx.notify();
          })
          .h(Math.min(360, Math.max(32, total)))
          .min_h(0)
          .mb(6)
          .when(fixed, (el) =>
            el.overflow_hidden().on_scroll_wheel((e, cx) => {
              this.scroll = Math.max(0, Math.min(this.scroll - e.delta.y, maxScroll));
              while (this.at < pickable.length - 1 && tops[rows.indexOf(pickable[this.at])] < this.scroll) this.at++;
              while (this.at > 0 && tops[rows.indexOf(pickable[this.at])] + (H[pickable[this.at].kind] ?? 32) > this.scroll + height) this.at--;
              cx.notify();
            }))
          .children(rows.map((r, i) => (visible(i) ? place(row(r), i) : null)).filter(Boolean)),
      );
  }
}
