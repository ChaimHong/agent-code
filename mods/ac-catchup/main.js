// Cross-agent coding-session handoff mod powered by `catchup` CLI.
// Lists recent sessions across Claude Code, Codex, Antigravity, OpenCode,
// Pi Agent, Cursor, Kimi, DeepSeek, etc., previews the transcript, and
// forks/hands off into a split pane, new tab, or clipboard.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import {
  spaces, panes, run, exec, checking, notify,
  theme, settings, props, closeOverlay,
} from "herdr";

const CATCHUP_BIN = "/opt/homebrew/bin/catchup";

const TARGET_AGENTS = [
  { id: "", label: "Native Resume" },
  { id: "claude", label: "claude" },
  { id: "codex", label: "codex" },
  { id: "opencode", label: "opencode" },
  { id: "pi-agent", label: "pi-agent" },
  { id: "kimi", label: "kimi" },
  { id: "deepseek", label: "deepseek" },
  { id: "cursor", label: "cursor" },
  { id: "agy", label: "agy" },
];

const SCOPE_MODES = [
  { id: "full", label: "Full" },
  { id: "last10", label: "--last 10" },
  { id: "compact", label: "--since-compact" },
];

const AGENT_COLORS = {
  claude: "#e3814f",
  codex: "#3fae6a",
  agy: "#5b8def",
  opencode: "#8b7cf6",
  "pi-agent": "#22a99a",
  cursor: "#4aa8d8",
  kimi: "#d9649a",
  deepseek: "#5271ff",
  cline: "#c88a36",
  copilot: "#6e7681",
};

function activeSpaceCwd() {
  const sp = spaces().find((s) => s.active);
  if (!sp) return "";
  const tabIds = new Set((sp.tabs ?? []).map((t) => t.id));
  const focused = panes().find((p) => p.focused && p.cwd);
  if (focused && tabIds.has(focused.tab)) return focused.cwd;
  return panes().find((p) => tabIds.has(p.tab) && p.cwd)?.cwd || sp.folder || "";
}

function relativeTime(iso) {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function baseName(p) {
  if (!p) return "";
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] || p;
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

export default class ChCatchup extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.cwd = activeSpaceCwd();
    this.allDirs = !this.cwd;
    this.sessions = [];
    this.loading = false;
    this.loadError = "";
    this.filter = "";
    this.at = 0;
    this.listScroll = 0;
    this.listHeight = 360;
    this.previewScroll = 0;
    this.previewSeq = 0;
    this.previewText = "";
    this.previewLoading = false;
    this.previewKey = "";
    this.targetAgent = "";
    this.scopeMode = "full";
    this.busyAction = "";

    this.input = InputState.new({ placeholder: "Filter sessions by title, agent, keyword, or folder…" });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      this.at = 0;
      this.listScroll = 0;
      cx.notify();
      this.schedulePreview(cx);
    });
    this.input.on("submit", (_e, cx) => {
      const list = this.filtered();
      const sel = list[this.at];
      if (sel) this.launch(sel, "split", cx);
    });
    this.input.focus();
    cx.timer.after(200, () => this.input.focus());

    if (!checking()) {
      this.loadSessions(cx);
    }
  }

  close() {
    closeOverlay(props()?.overlay);
  }

  async loadSessions(cx) {
    this.loading = true;
    this.loadError = "";
    cx.notify();

    const args = ["--list", "--json", "-n", "40"];
    if (this.allDirs || !this.cwd) {
      args.push("--all-dirs");
    } else {
      args.push("--dir", this.cwd);
    }

    try {
      const r = await exec(CATCHUP_BIN, args, {
        cwd: this.cwd || undefined,
        env: { CATCHUP_NO_UPDATE_CHECK: "1" },
      });
      if (r.code !== 0) {
        this.sessions = [];
        this.loadError = (r.stderr || r.stdout || `catchup exited ${r.code}`).trim();
      } else {
        const parsed = JSON.parse(r.stdout || "[]");
        this.sessions = Array.isArray(parsed) ? parsed : [];
        this.at = 0;
        this.listScroll = 0;
      }
    } catch (err) {
      this.sessions = [];
      this.loadError = String(err?.message ?? err);
    }

    this.loading = false;
    cx.notify();
    this.schedulePreview(cx);
  }

  filtered() {
    const q = this.filter.trim().toLowerCase();
    if (!q) return this.sessions;
    const tokens = q.split(/\s+/).filter(Boolean);
    return this.sessions.filter((s) => {
      const hay = `${s.agent ?? ""} ${s.title ?? ""} ${s.preview ?? ""} ${s.cwd ?? ""} ${s.session_id ?? ""}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }

  schedulePreview(cx) {
    const sel = this.filtered()[this.at];
    if (!sel) {
      this.previewText = "";
      this.previewKey = "";
      this.previewLoading = false;
      cx.notify();
      return;
    }
    const key = `${sel.agent}:${sel.session_id}:${sel.cwd ?? ""}`;
    if (key === this.previewKey && this.previewText) return;

    const seq = ++this.previewSeq;
    this.previewLoading = true;
    this.previewScroll = 0;
    cx.notify();

    cx.timer.after(120, async (cx) => {
      if (seq !== this.previewSeq) return;
      const args = [sel.agent, "--id", sel.session_id, "--last", "6", "--md"];
      try {
        const r = await exec(CATCHUP_BIN, args, {
          cwd: sel.cwd || this.cwd || undefined,
          env: { CATCHUP_NO_UPDATE_CHECK: "1" },
        });
        if (seq !== this.previewSeq) return;
        this.previewKey = key;
        this.previewText = r.code === 0
          ? (r.stdout || "(Empty session)").trim()
          : `Error (${r.code}): ${(r.stderr || r.stdout || "").trim()}`;
      } catch (err) {
        if (seq !== this.previewSeq) return;
        this.previewText = `Failed to load preview: ${String(err?.message ?? err)}`;
      }
      this.previewLoading = false;
      cx.notify();
    });
  }

  buildForkArgs(s) {
    const args = [CATCHUP_BIN, "fork", s.agent, "--id", s.session_id];
    if (this.targetAgent) args.push("--into", this.targetAgent);
    if (this.scopeMode === "last10") args.push("--last", "10");
    else if (this.scopeMode === "compact") args.push("--since-compact");
    return args;
  }

  launch(s, mode, cx) {
    if (!s) return;
    const cmdParts = this.buildForkArgs(s).map(shellQuote).join(" ");
    const wrapped = `${cmdParts} || { echo ""; echo "catchup fork failed (exit $?)"; read -k1 "?Press any key to close…"; }`;
    const argv = ["/bin/zsh", "-lc", wrapped];

    this.close();
    if (mode === "tab") {
      const label = this.targetAgent ? `${s.agent}→${this.targetAgent}` : `${s.agent} fork`;
      run("tab.new", {
        name: label,
        folder: s.cwd || this.cwd || undefined,
        argv,
      });
    } else {
      run("pane.split", {
        direction: "right",
        argv,
      });
    }
  }

  async copyAgentContext(s, cx) {
    if (!s || this.busyAction) return;
    this.busyAction = "copy";
    cx.notify();

    const args = [s.agent, "--id", s.session_id, "--agent"];
    if (this.scopeMode === "last10") args.push("--last", "10");
    else if (this.scopeMode === "compact") args.push("--since-compact");

    try {
      const r = await exec(CATCHUP_BIN, args, {
        cwd: s.cwd || this.cwd || undefined,
        env: { CATCHUP_NO_UPDATE_CHECK: "1" },
      });
      if (r.code !== 0) {
        notify({ title: "Catchup failed", body: (r.stderr || r.stdout || `exit ${r.code}`).trim(), level: "error" });
      } else {
        const script = `${this.buildCopyCmd(args)} | pbcopy`;
        const cp = await exec("/bin/zsh", ["-lc", script], {
          cwd: s.cwd || this.cwd || undefined,
          env: { CATCHUP_NO_UPDATE_CHECK: "1" },
        });
        if (cp.code === 0) {
          notify({
            title: "Copied handoff context",
            body: `${s.agent} · ${s.title || baseName(s.cwd) || s.session_id.slice(0, 8)}`,
            level: "info",
          });
          this.close();
        } else {
          notify({ title: "Copy failed", body: (cp.stderr || "pbcopy failed").trim(), level: "error" });
        }
      }
    } catch (err) {
      notify({ title: "Catchup error", body: String(err?.message ?? err), level: "error" });
    }

    this.busyAction = "";
    cx.notify();
  }

  buildCopyCmd(args) {
    return [CATCHUP_BIN, ...args].map(shellQuote).join(" ");
  }

  moveSelection(delta, cx) {
    const list = this.filtered();
    if (!list.length) return;
    this.at = (this.at + delta + list.length) % list.length;
    cx.notify();
    this.schedulePreview(cx);
  }

  renderSessionRow(t, s, idx, selected) {
    const badgeColor = AGENT_COLORS[s.agent] ?? t.accent;
    const title = (s.title || s.preview || s.session_id || "Untitled").replace(/\s+/g, " ").trim();
    const sub = (s.preview || "").replace(/\s+/g, " ").trim();
    const age = relativeTime(s.updated_at);
    const dirLabel = this.allDirs && s.cwd ? baseName(s.cwd) : "";

    return v_flex()
      .id(`cu-row-${s.agent}-${s.session_id}-${idx}`)
      .mx(4).px(10).py(7).rounded(7).gap(3).cursor_pointer()
      .when(selected, (el) => el.bg(t.hover))
      .hover((s2) => s2.bg(t.hover))
      .on_click((_e, cx) => {
        this.at = idx;
        cx.notify();
        this.schedulePreview(cx);
      })
      .child(
        h_flex().gap(6).items_center()
          .child(
            div().px(5).py(1).rounded(4).bg(badgeColor).text_size(10).font_semibold().text_color("#ffffff")
              .child(s.agent || "agent"),
          )
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().text_color(t.foreground).child(title))
          .when(Boolean(age), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(age))),
      )
      .child(
        h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(sub || s.session_id))
          .when(Boolean(dirLabel), (el) =>
            el.child(div().flex_none().px(4).py(0.5).rounded(4).bg(t.background).text_size(10).text_color(t.dim).child(dirLabel)),
          ),
      );
  }

  render() {
    const t = theme();
    const list = this.filtered();
    this.at = list.length ? Math.min(this.at, list.length - 1) : 0;
    const sel = list[this.at] ?? null;

    const ROW_H = 54;
    const totalH = list.length * ROW_H;
    const viewH = Math.max(160, this.listHeight || 360);
    const fixed = totalH > viewH;
    const maxScroll = Math.max(0, totalH - viewH);
    this.listScroll = Math.max(0, Math.min(this.listScroll, maxScroll));
    if (list.length) {
      const selTop = this.at * ROW_H;
      if (selTop < this.listScroll) this.listScroll = selTop;
      if (selTop + ROW_H > this.listScroll + viewH) this.listScroll = selTop + ROW_H - viewH;
    }

    const previewLines = (this.previewText || "").split("\n");

    return v_flex()
      .id("ac-catchup")
      .track_focus(this.handle)
      .w_full().h_full().min_h(0).p(16).gap(10).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") {
          this.close();
          return;
        }
        if (k === "down") this.moveSelection(1, cx);
        else if (k === "up") this.moveSelection(-1, cx);
        else return;
        cx.stop_propagation();
      })
      .child(
        h_flex().items_center().gap(8)
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child("Catchup · Agent Handoff"))
          .when(Boolean(this.cwd), (el) =>
            el.child(
              div().px(6).py(2).rounded(5).bg(t.background).text_size(11).text_color(t.dim)
                .child(baseName(this.cwd)),
            ),
          )
          .child(div().flex_1())
          .child(
            div().id("cu-scope-toggle").px(8).py(3).rounded(6).border_1().border_color(t.border).text_size(11.5).cursor_pointer()
              .bg(this.allDirs ? t.accent : t.background)
              .text_color(this.allDirs ? "#ffffff" : t.foreground)
              .on_click((_e, cx) => {
                if (!this.cwd) return;
                this.allDirs = !this.allDirs;
                this.loadSessions(cx);
              })
              .child(this.allDirs ? "All Dirs" : "Current Space"),
          )
          .child(
            div().id("cu-refresh").px(8).py(3).rounded(6).border_1().border_color(t.border).bg(t.background).text_size(11.5).text_color(t.foreground).cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.loadSessions(cx))
              .child("↻ Refresh"),
          )
          .child(
            div().id("cu-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.close())
              .child("Esc"),
          ),
      )
      .child(
        h_flex().h(36).flex_none().px(10).gap(8).items_center().rounded(9).border_1().border_color(t.accent).bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(15).text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground))
          .child(div().text_size(11).text_color(t.dim).child(this.loading ? "loading…" : `${list.length} sessions`)),
      )
      .child(
        h_flex().h(520).min_h(0).gap(12)
          .child(
            v_flex()
              .id("cu-list")
              .w(360).flex_none().h_full().min_h(0).rounded(8).border_1().border_color(t.border).bg(t.background).py(4)
              .on_size_change((size, cx) => {
                this.listHeight = size.height / settings().zoom;
                cx.notify();
              })
              .when(fixed, (el) =>
                el.overflow_hidden().on_scroll_wheel((e, cx) => {
                  this.listScroll = Math.max(0, Math.min(this.listScroll - e.delta.y, maxScroll));
                  cx.notify();
                }),
              )
              .when(this.loading && !list.length, (el) =>
                el.child(div().p(14).text_size(12).text_color(t.dim).child("Scanning local agent sessions…")),
              )
              .when(Boolean(this.loadError), (el) =>
                el.child(div().p(14).text_size(12).text_color("#e06c75").child(this.loadError)),
              )
              .when(!this.loading && !this.loadError && !list.length, (el) =>
                el.child(div().p(14).text_size(12).text_color(t.dim).child("No matching sessions found.")),
              )
              .children(
                list.map((s, i) => {
                  const top = i * ROW_H;
                  if (fixed && (top + ROW_H <= this.listScroll || top >= this.listScroll + viewH)) return null;
                  const el = this.renderSessionRow(t, s, i, i === this.at);
                  return fixed
                    ? el.absolute().left(0).right(0).top(top - this.listScroll).h(ROW_H)
                    : el;
                }).filter(Boolean),
              ),
          )
          .child(
            v_flex().flex_1().min_w(0).h_full().min_h(0).gap(8)
              .when(!sel, (el) =>
                el.child(
                  v_flex().flex_1().items_center().justify_center().rounded(8).border_1().border_color(t.border).bg(t.background)
                    .child(div().text_size(12.5).text_color(t.dim).child("Select a session to preview and hand off.")),
                ),
              )
              .when(Boolean(sel), (el) =>
                el
                  .child(
                    v_flex().p(10).gap(4).rounded(8).border_1().border_color(t.border).bg(t.background)
                      .child(
                        h_flex().gap(8).items_center()
                          .child(div().px(6).py(1).rounded(4).bg(AGENT_COLORS[sel.agent] ?? t.accent).text_size(10.5).font_semibold().text_color("#ffffff").child(sel.agent))
                          .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child(sel.title || baseName(sel.cwd) || sel.session_id))
                          .child(div().text_size(11).text_color(t.dim).child(relativeTime(sel.updated_at))),
                      )
                      .child(div().truncate().text_size(11).text_color(t.dim).child(`${sel.cwd || ""} · ${sel.session_id}`)),
                  )
                  .child(
                    v_flex()
                      .id("cu-preview")
                      .flex_1().min_h(0).p(10).rounded(8).border_1().border_color(t.border).bg(t.background).overflow_hidden()
                      .on_scroll_wheel((e, cx) => {
                        const maxP = Math.max(0, previewLines.length - 8);
                        const step = e.delta.y < 0 ? 3 : -3;
                        this.previewScroll = Math.max(0, Math.min(maxP, this.previewScroll + step));
                        cx.notify();
                      })
                      .child(
                        this.previewLoading
                          ? div().text_size(12).text_color(t.dim).child("Loading session recap…")
                          : v_flex().gap(2).children(
                              previewLines.slice(this.previewScroll, this.previewScroll + 60).map((line, idx) =>
                                div().id(`cu-pl-${idx}`).text_size(11.5).text_color(line.startsWith("#") || line.startsWith(">") ? t.foreground : t.muted).child(line || " "),
                              ),
                            ),
                      ),
                  )
                  .child(
                    v_flex().p(10).gap(8).rounded(8).border_1().border_color(t.border).bg(t.background)
                      .child(
                        h_flex().gap(6).items_center().flex_wrap()
                          .child(div().text_size(11).font_semibold().text_color(t.dim).child("Into:"))
                          .children(
                            TARGET_AGENTS.map((a) => {
                              const active = this.targetAgent === a.id;
                              return div()
                                .id(`cu-into-${a.id || "native"}`)
                                .px(7).py(3).rounded(5).text_size(11).cursor_pointer()
                                .bg(active ? t.accent : t.popover)
                                .text_color(active ? "#ffffff" : t.foreground)
                                .border_1().border_color(active ? t.accent : t.border)
                                .on_click((_e, cx) => {
                                  this.targetAgent = a.id;
                                  cx.notify();
                                })
                                .child(a.label);
                            }),
                          ),
                      )
                      .child(
                        h_flex().gap(6).items_center()
                          .child(div().text_size(11).font_semibold().text_color(t.dim).child("Context:"))
                          .children(
                            SCOPE_MODES.map((m) => {
                              const active = this.scopeMode === m.id;
                              return div()
                                .id(`cu-scope-${m.id}`)
                                .px(7).py(3).rounded(5).text_size(11).cursor_pointer()
                                .bg(active ? t.hover : t.popover)
                                .text_color(active ? t.foreground : t.dim)
                                .border_1().border_color(active ? t.accent : t.border)
                                .on_click((_e, cx) => {
                                  this.scopeMode = m.id;
                                  cx.notify();
                                })
                                .child(m.label);
                            }),
                          ),
                      )
                      .child(
                        h_flex().gap(8).pt(2)
                          .child(
                            div().id("cu-act-split").flex_1().py(6).rounded(6).bg(t.accent).text_size(12).font_semibold().text_color("#ffffff").text_center().cursor_pointer()
                              .on_click((_e, cx) => this.launch(sel, "split", cx))
                              .child(this.targetAgent ? `Split Right → ${this.targetAgent}` : "Split Right (Resume)"),
                          )
                          .child(
                            div().id("cu-act-tab").px(12).py(6).rounded(6).border_1().border_color(t.border).bg(t.popover).text_size(12).text_color(t.foreground).cursor_pointer()
                              .hover((s) => s.bg(t.hover))
                              .on_click((_e, cx) => this.launch(sel, "tab", cx))
                              .child("New Tab"),
                          )
                          .child(
                            div().id("cu-act-copy").px(12).py(6).rounded(6).border_1().border_color(t.border).bg(t.popover).text_size(12).text_color(t.foreground).cursor_pointer()
                              .hover((s) => s.bg(t.hover))
                              .on_click((_e, cx) => this.copyAgentContext(sel, cx))
                              .child(this.busyAction === "copy" ? "Copying…" : "Copy --agent"),
                          ),
                      ),
                  ),
              ),
          ),
      );
  }
}
