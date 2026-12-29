// Floating prompt minimap & quick-jump popup for active agent terminals (agy, pi, claude).

import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import {
  checking,
  closeOverlay,
  exec,
  focused,
  home,
  openOverlay,
  panes,
  placement,
  props,
  run,
  setShared,
  settings,
  shared,
  terminalRows,
  theme,
  window,
} from "herdr";

const MAX_SCAN_ROWS = 4000;
const CHUNK_SIZE = 128;
const POLL_MS = 900;
const POPUP_WIDTH = 260;
const POPUP_HOVER_KEY = "ac-prompt-nav.popupHovered";
const POPUP_OPEN_KEY = "ac-prompt-nav.popupOpen";
const HOVER_IDX_KEY = "ac-prompt-nav.hoverIdx";
const PENDING_JUMP_KEY = "ac-prompt-nav.pendingJump";

const sleep = (cx, ms) => new Promise((resolve) => cx.timer.after(ms, resolve));

function detectAgentKind(pane) {
  const app = (pane?.app || pane?.program?.key || "").toLowerCase();
  if (app.includes("antigravity") || app === "agy") return "agy";
  if (app === "pi" || app === "omp") return "pi";
  if (app.includes("claude")) return "claude";
  return null;
}

function rowToText(row) {
  if (!row?.cells?.length) return "";
  return row.cells.map((c) => c.text).join("").replace(/\s+$/, "");
}

function readLogicalLines(terminalId, total) {
  const start = Math.max(0, total - MAX_SCAN_ROWS);
  const rawRows = [];
  for (let from = start; from < total; from += CHUNK_SIZE) {
    const count = Math.min(CHUNK_SIZE, total - from);
    const res = terminalRows(terminalId, from, count);
    if (!res?.rows) {
      // View not attached yet on startup/tab switch: signal caller to retry later.
      if (rawRows.length === 0 && total > 0) return null;
      break;
    }
    for (let i = 0; i < res.rows.length; i++) {
      rawRows.push({
        row: from + i,
        text: rowToText(res.rows[i]),
        wrapped: Boolean(res.rows[i].wrapped),
      });
    }
  }

  const lines = [];
  let cur = null;
  for (const r of rawRows) {
    if (!cur) {
      cur = { row: r.row, text: r.text };
    } else {
      cur.text += r.text;
    }
    if (!r.wrapped) {
      lines.push(cur);
      cur = null;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

const isRuleLine = (text) => /^[─━]{10,}$/.test(text.trim());

function extractAgyPrompts(lines, total) {
  const items = [];
  for (let i = 1; i < lines.length; i++) {
    if (!isRuleLine(lines[i - 1].text)) continue;
    const m = lines[i].text.match(/^>\s+(.+)$/);
    if (!m) continue;
    const promptText = m[1].trim();
    if (!promptText) continue;

    const nextIsRule = i + 1 < lines.length && isRuleLine(lines[i + 1].text);
    if (nextIsRule && total - lines[i].row <= 8) continue;

    items.push({ row: lines[i].row, text: promptText });
  }
  return items;
}

function extractClaudePrompts(lines, total) {
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].text.match(/^\s*❯\s+(.+)$/);
    if (!m) continue;
    const promptText = m[1].trim();
    if (!promptText) continue;
    if (total - lines[i].row <= 5 && i + 1 < lines.length && isRuleLine(lines[i + 1].text)) continue;
    items.push({ row: lines[i].row, text: promptText });
  }
  return items;
}

function piSessionDir(cwd) {
  if (!cwd) return null;
  const encoded = `--${cwd.replace(/^\/+/, "").replace(/[\\/]/g, "-")}--`;
  return `${home()}/.pi/agent/sessions/${encoded}`;
}

const PI_PY_SCRIPT = `
import re, glob, json, os, sys
d = sys.argv[1]
files = sorted(glob.glob(os.path.join(d, "*.jsonl")), key=os.path.getmtime, reverse=True)
if not files:
    print("[]")
    sys.exit(0)
out = []
with open(files[0], "r", encoding="utf-8", errors="ignore") as f:
    for line in f:
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if obj.get("type") == "message" and obj.get("message", {}).get("role") == "user":
            content = obj["message"].get("content", "")
            if isinstance(content, list):
                parts = [p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text"]
                text = "\\n".join(parts).strip()
            else:
                text = str(content).strip()
            if not text:
                continue
            m = re.match(r'^<skill\\s+name="([^"]+)"[^>]*>[\\s\\S]*?</skill>\\s*(.*)$', text)
            if m:
                skill_name, rest = m.group(1), m.group(2).strip()
                text = (f"/{skill_name} {rest}").strip()
            out.append(text)
print(json.dumps(out, ensure_ascii=False))
`.trim();

async function loadPiSessionPrompts(cwd) {
  const dir = piSessionDir(cwd);
  if (!dir) return [];
  try {
    const res = await exec("python3", ["-c", PI_PY_SCRIPT, dir], { timeout: 3000 });
    if (res.code !== 0 || !res.stdout) return [];
    const arr = JSON.parse(res.stdout);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function matchPiPromptsInLines(lines, messages) {
  if (!messages.length || !lines.length) return [];
  const items = [];
  let searchFrom = 0;

  for (const rawMsg of messages) {
    const cleanMsg = rawMsg.replace(/\s+/g, " ").trim();
    if (!cleanMsg) continue;
    const firstLine = rawMsg.split(/\r?\n/)[0].trim();
    const needle = (firstLine || cleanMsg).slice(0, 28);
    if (!needle) continue;

    let foundIdx = -1;
    for (let i = searchFrom; i < lines.length; i++) {
      const t = lines[i].text.trim();
      if (!t) continue;
      if (t.includes(needle)) {
        foundIdx = i;
        break;
      }
    }
    if (foundIdx >= 0) {
      items.push({ row: lines[foundIdx].row, text: cleanMsg });
      searchFrom = foundIdx + 1;
    }
  }
  return items;
}

function computeActiveIndex(items, scroll, fallback = -1) {
  if (!items.length) return -1;
  if (!scroll) return fallback >= 0 && fallback < items.length ? fallback : items.length - 1;
  if (scroll.from_bottom === 0) return items.length - 1;
  const anchor = scroll.offset + Math.floor(scroll.len * 0.35);
  let active = 0;
  for (let i = 0; i < items.length; i++) {
    if (items[i].row <= anchor) active = i;
    else break;
  }
  return active;
}

function requestJump(termId, item, idx, totalItems) {
  const pane = panes().find((p) => p.terminal === termId);
  if (!pane) return;
  const kind = detectAgentKind(pane);
  run("pane.focus", { terminal: termId });
  const hasRealScrollback = pane.scroll && pane.scroll.total > pane.scroll.len + 10;
  if (hasRealScrollback && item.row >= 0) {
    const targetRow = Math.max(0, item.row - 2);
    const delta = targetRow - pane.scroll.offset;
    if (delta !== 0) {
      run("terminal.scroll", { terminal: termId, lines: delta });
    }
    return;
  }
  if (kind === "pi" && totalItems > 0) {
    setShared(PENDING_JUMP_KEY, { termId, idx, totalItems, seq: Date.now() });
  }
}

async function executePiKeyJump(cx, termId, idx, totalItems) {
  if (!termId || totalItems <= 0) return;
  await sleep(cx, 60);
  run("pane.focus", { terminal: termId });
  await sleep(cx, 60);
  if (idx <= Math.floor(totalItems / 2)) {
    const steps = idx + 1;
    run("terminal.send_key", { keys: "ctrl-home", terminal: termId });
    await sleep(cx, 80);
    for (let i = 0; i < steps; i++) {
      run("terminal.send_key", { keys: "ctrl-shift-down", terminal: termId });
      if (i + 1 < steps) await sleep(cx, 60);
    }
  } else {
    const steps = Math.max(1, totalItems - idx);
    run("terminal.send_key", { keys: "ctrl-end", terminal: termId });
    await sleep(cx, 80);
    for (let i = 0; i < steps; i++) {
      run("terminal.send_key", { keys: "ctrl-shift-up", terminal: termId });
      if (i + 1 < steps) await sleep(cx, 60);
    }
  }
}

export default class AcPromptNav extends View {
  constructor() {
    super();
    this.termId = null;
    this.kind = null;
    this.cwd = null;
    this.totalRows = -1;
    this.items = [];
    this.activeIndex = -1;
    this.scanning = false;
    this.polling = false;
    this.piCache = { key: "", messages: [] };
    this.pillHovered = false;
    this.popupId = null;
    this.lastBounds = null;
    this.closeScheduled = false;
    this.lastJumpSeq = 0;
    this.popupScroll = ScrollHandle.new();
    this.compactScroll = ScrollHandle.new();
    this.lastScrolledPopupIdx = -1;
    this.lastScrolledCompactIdx = -1;
    this.popupInitialScrolled = false;
  }

  init(_props, cx) {
    if (checking() || this.polling) return;
    if (props()?.mode === "popup") return;
    setShared(POPUP_OPEN_KEY, false);
    setShared(POPUP_HOVER_KEY, false);
    setShared(HOVER_IDX_KEY, -1);
    this.polling = true;
    cx.spawn(async (cx) => {
      await this.refresh(cx);
      let ticks = 0;
      for (;;) {
        await sleep(cx, 80);
        const pending = shared(PENDING_JUMP_KEY);
        if (pending && pending.seq && pending.seq !== this.lastJumpSeq && Date.now() - pending.seq < 5000) {
          this.lastJumpSeq = pending.seq;
          setShared(PENDING_JUMP_KEY, null);
          this.activeIndex = pending.idx;
          await executePiKeyJump(cx, pending.termId, pending.idx, pending.totalItems);
          cx.notify();
        }
        ticks++;
        if (ticks >= 11) {
          ticks = 0;
          if (window()?.visible !== false) {
            await this.refresh(cx);
          }
        }
      }
    });
  }

  currentTarget() {
    const foc = focused();
    const termId = foc?.shown || foc?.terminal;
    if (!termId) return null;
    const pane = panes().find((p) => p.terminal === termId || p.pane === foc?.pane);
    if (!pane || !pane.terminal) return null;
    const kind = detectAgentKind(pane);
    if (!kind) return null;
    if (!pane.scroll && kind !== "pi") return null;
    return { termId, pane, kind };
  }

  async refresh(cx) {
    if (this.scanning) return;
    const target = this.currentTarget();
    if (!target) {
      if (this.items.length || this.termId !== null) {
        this.termId = null;
        this.kind = null;
        this.totalRows = -1;
        this.items = [];
        this.activeIndex = -1;
        this.closePopup();
        cx.notify();
      }
      return;
    }

    const { termId, pane, kind } = target;
    const total = pane.scroll ? pane.scroll.total : -1;
    const nowBucket = Math.floor(Date.now() / 3000);
    const scanKey = kind === "pi" && total < 0 ? `pi-alt:${nowBucket}` : String(total);
    const needsScan = termId !== this.termId || kind !== this.kind || scanKey !== this.totalRows;

    if (!needsScan) {
      const nextActive = computeActiveIndex(this.items, pane.scroll, this.activeIndex);
      if (nextActive !== this.activeIndex) {
        this.activeIndex = nextActive;
        cx.notify();
      }
      return;
    }

    this.scanning = true;
    try {
      let nextItems = [];
      let viewReady = true;
      if (kind === "pi") {
        const cacheKey = `${termId}|${pane.cwd || ""}|${scanKey}`;
        if (this.piCache.key !== cacheKey) {
          const messages = await loadPiSessionPrompts(pane.cwd);
          this.piCache = { key: cacheKey, messages };
        }
        if (pane.scroll && total > 0) {
          const lines = readLogicalLines(termId, total);
          if (lines === null) {
            viewReady = false;
          } else {
            nextItems = matchPiPromptsInLines(lines, this.piCache.messages);
          }
        }
        if (!nextItems.length && this.piCache.messages.length) {
          nextItems = this.piCache.messages.map((msg) => ({
            row: -1,
            text: msg.replace(/\s+/g, " ").trim(),
          })).filter((it) => it.text);
        }
      } else {
        const lines = readLogicalLines(termId, total);
        if (lines === null) {
          viewReady = false;
        } else if (kind === "agy") {
          nextItems = extractAgyPrompts(lines, total);
        } else if (kind === "claude") {
          nextItems = extractClaudePrompts(lines, total);
        }
      }

      if (!viewReady && kind !== "pi") {
        return;
      }

      const nextActive = computeActiveIndex(nextItems, pane.scroll, this.activeIndex);
      const changed =
        termId !== this.termId ||
        nextActive !== this.activeIndex ||
        nextItems.length !== this.items.length ||
        nextItems.some((it, i) => it.row !== this.items[i]?.row || it.text !== this.items[i]?.text);

      this.termId = termId;
      this.kind = kind;
      this.cwd = pane.cwd;
      this.totalRows = viewReady ? scanKey : -1;
      this.items = nextItems;
      this.activeIndex = nextActive;

      if (changed) cx.notify();
    } catch {
      // Keep polling on transient read errors.
    } finally {
      this.scanning = false;
    }
  }

  openPopup(bounds) {
    if (!this.items.length || !this.termId || !bounds) return;
    if (this.popupId && shared(POPUP_OPEN_KEY)) return;
    this.popupId = null;

    const zoom = Number(settings()?.zoom ?? 1) || 1;
    const popupHeight = Math.min(360, this.items.length * 30 + 24);
    const onLeft = placement()?.edge === "left";
    const x = onLeft
      ? Math.round(bounds.x + bounds.width + 12)
      : Math.max(8, Math.round(bounds.x - POPUP_WIDTH * zoom - 16));
    const y = Math.max(8, Math.round(bounds.y + bounds.height / 2 - (popupHeight * zoom) / 2));

    const target = this.currentTarget();
    const activeIndex = target ? computeActiveIndex(this.items, target.pane.scroll, this.activeIndex) : this.activeIndex;

    setShared(POPUP_HOVER_KEY, false);
    setShared(POPUP_OPEN_KEY, true);
    this.popupId = openOverlay({
      mod: "ac-prompt-nav",
      kind: "popup",
      width: POPUP_WIDTH,
      height: popupHeight,
      at: { x, y },
      props: {
        mode: "popup",
        termId: this.termId,
        items: this.items,
        activeIndex,
      },
    });
  }

  closePopup() {
    if (!this.popupId) return;
    const id = this.popupId;
    this.popupId = null;
    setShared(POPUP_OPEN_KEY, false);
    setShared(POPUP_HOVER_KEY, false);
    setShared(HOVER_IDX_KEY, -1);
    closeOverlay(id);
  }

  async close() {
    if (props()?.mode === "popup") {
      setShared(POPUP_OPEN_KEY, false);
      setShared(POPUP_HOVER_KEY, false);
      setShared(HOVER_IDX_KEY, -1);
    }
  }

  scheduleMaybeClose(cx) {
    if (this.closeScheduled || !this.popupId) return;
    this.closeScheduled = true;
    cx.spawn(async (cx) => {
      await sleep(cx, 220);
      this.closeScheduled = false;
      if (!this.pillHovered && !shared(POPUP_HOVER_KEY)) {
        this.closePopup();
      }
    });
  }

  renderPopup(cx) {
    const p = props();
    const items = Array.isArray(p?.items) ? p.items : [];
    const activeIdx = typeof p?.activeIndex === "number" ? p.activeIndex : -1;
    const hoverIdx = shared(HOVER_IDX_KEY);
    const highlightIdx = typeof hoverIdx === "number" && hoverIdx >= 0 ? hoverIdx : activeIdx;
    const termId = p?.termId;
    const overlayId = p?.overlay;
    const t = theme();

    if (highlightIdx >= 0 && !shared(POPUP_HOVER_KEY) && highlightIdx !== this.lastScrolledPopupIdx) {
      this.lastScrolledPopupIdx = highlightIdx;
      this.popupScroll.scroll_to_item(highlightIdx);
      if (!this.popupInitialScrolled && cx?.timer) {
        this.popupInitialScrolled = true;
        cx.timer.after(25, (cx) => {
          const curHover = shared(HOVER_IDX_KEY);
          const targetIdx = typeof curHover === "number" && curHover >= 0 ? curHover : activeIdx;
          if (targetIdx >= 0) {
            this.popupScroll.scroll_to_item(targetIdx);
            cx.notify();
          }
        });
      }
    }

    return v_flex()
      .id("ac-prompt-nav-popup")
      .w_full()
      .h_full()
      .p(6)
      .gap(2)
      .overflow_y_scrollbar()
      .mode("hover")
      .track_scroll(this.popupScroll)
      .on_hover((over) => {
        setShared(POPUP_HOVER_KEY, Boolean(over));
      })
      .children(
        items.map((item, idx) => {
          const isHighlighted = idx === highlightIdx;
          return h_flex()
            .id(`ac-pnav-pop-${idx}`)
            .w_full()
            .h(28)
            .px(10)
            .items_center()
            .rounded(6)
            .cursor_pointer()
            .when(isHighlighted, (el) => el.bg(t.selected))
            .hover((el) => el.bg(t.hover))
            .tooltip(item.text)
            .on_hover((over) => {
              if (over) setShared(HOVER_IDX_KEY, idx);
            })
            .on_click(() => {
              setShared(POPUP_OPEN_KEY, false);
              setShared(POPUP_HOVER_KEY, false);
              setShared(HOVER_IDX_KEY, -1);
              if (termId) requestJump(termId, item, idx, items.length);
              if (overlayId) closeOverlay(overlayId);
            })
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(12.5)
                .text_color(isHighlighted ? t.foreground : t.muted)
                .when(isHighlighted, (el) => el.font_medium())
                .child(item.text),
            );
        }),
      );
  }

  render(cx) {
    if (props()?.mode === "popup") {
      return this.renderPopup(cx);
    }

    const target = this.currentTarget();
    if (!target) return div();

    const curScanKey = target.pane.scroll ? String(target.pane.scroll.total) : this.totalRows;
    if ((target.termId !== this.termId || curScanKey !== this.totalRows) && !this.scanning) {
      cx.spawn(async (cx) => this.refresh(cx));
    }

    if (!this.items.length) return div();

    const t = theme();
    const pos = placement();
    const vertical = pos ? pos.vertical : true;
    const activeIdx = computeActiveIndex(this.items, target.pane.scroll, this.activeIndex);

    if (!vertical) {
      return h_flex()
        .id("ac-prompt-nav-h")
        .max_w(420)
        .gap(4)
        .px(4)
        .overflow_x_scrollbar()
        .mode("hover")
        .children(
          this.items.map((item, idx) => {
            const isActive = idx === activeIdx;
            return div()
              .id(`ac-pnav-h-${idx}`)
              .max_w(140)
              .px(8)
              .py(3)
              .rounded(6)
              .truncate()
              .text_size(12)
              .cursor_pointer()
              .text_color(isActive ? t.foreground : t.muted)
              .when(isActive, (el) => el.bg(t.selected))
              .hover((el) => el.bg(t.hover))
              .tooltip(item.text)
              .on_click(() => {
              this.closePopup();
              requestJump(target.termId, item, idx, this.items.length);
            })
              .child(item.text);
          }),
        );
    }

    if (activeIdx >= 0 && !this.pillHovered && activeIdx !== this.lastScrolledCompactIdx) {
      this.lastScrolledCompactIdx = activeIdx;
      this.compactScroll.scroll_to_item(activeIdx);
    }

    return v_flex()
      .id("ac-prompt-nav-compact")
      .max_h(220)
      .gap(2)
      .py(2)
      .px(2)
      .overflow_y_scrollbar()
      .mode("hover")
      .track_scroll(this.compactScroll)
      .on_mouse_move((e) => {
        if (e?.bounds) {
          this.lastBounds = e.bounds;
          if (this.pillHovered && !shared(POPUP_OPEN_KEY)) {
            this.openPopup(e.bounds);
          }
        }
      })
      .on_hover((over, cx) => {
        this.pillHovered = Boolean(over);
        if (over) {
          if (!this.popupId) setShared(POPUP_OPEN_KEY, false);
          if (!shared(POPUP_OPEN_KEY)) this.popupId = null;
        } else {
          this.scheduleMaybeClose(cx);
        }
      })
      .children(
        this.items.map((item, idx) => {
          const hoverIdx = shared(HOVER_IDX_KEY);
          const isActive = idx === activeIdx;
          const isHoveredDash = idx === hoverIdx;
          const bright = isHoveredDash || (typeof hoverIdx !== "number" || hoverIdx < 0 ? isActive : false);
          return div()
            .id(`ac-pnav-c-${idx}`)
            .w(18)
            .h(9)
            .flex()
            .items_center()
            .justify_center()
            .rounded(3)
            .cursor_pointer()
            .hover((el) => el.bg(t.hover))
            .tooltip(item.text)
            .on_hover((over) => {
              if (over) setShared(HOVER_IDX_KEY, idx);
            })
            .on_click(() => {
              this.closePopup();
              requestJump(target.termId, item, idx, this.items.length);
            })
            .child(
              div()
                .w(bright ? 12 : 8)
                .h(bright ? 2.5 : 2)
                .rounded(2)
                .bg(bright ? t.foreground : t.dim),
            );
        }),
      );
  }
}
