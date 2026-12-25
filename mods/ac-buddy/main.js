import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  agents,
  appHome,
  checking,
  exec,
  spaces,
  terminals,
  theme,
  window,
} from "herdr";

const POLL_MS = 15000;
const REACT_MS = 3500;

const REACTIONS = {
  happy: {
    img: "mods/ac-buddy/avatar-happy.png",
    frames: ["(≧◡≦) ♡ 好舒服", "✨ 摸头灵感 +1", "🌟 状态极佳~"],
    tooltip: "头顶：摸头互动",
  },
  scan: {
    img: "mods/ac-buddy/avatar-scan.png",
    frames: ["(⌐■_■) 雷达全开", "🔍 扫描会话中...", "⚡ 已刷新数据"],
    tooltip: "眼镜：扫描并刷新状态",
  },
  shy: {
    img: "mods/ac-buddy/avatar-shy.png",
    frames: ["(⁄•⁄ω⁄•⁄) 别捏脸", "(>_<) 掉 Token 啦", "💢 哼~ 再戳生气了"],
    tooltip: "脸颊：戳戳捏脸",
  },
};

function fmtTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

function fmtDuration(secs) {
  const s = Math.max(0, Math.floor(Number(secs) || 0));
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? `${h}h${rem}m` : `${h}h`;
}

export default class CodingBuddy extends View {
  init(_props, cx) {
    this.expanded = false;
    this.busy = false;
    this.reaction = null;
    this.reactGen = 0;
    this.stats = {
      day: "",
      sessions: { total: 0, pi: 0, agy: 0, agy_steps: 0, claude: 0, codex: 0 },
      tokens: { total: 0, input: 0, output: 0, cache: 0, cost: 0 },
      telemetry: { open_secs: 0, foreground_secs: 0, startups: 0 },
    };
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx);
    });
  }

  react(kind, cx) {
    this.reaction = kind;
    const gen = ++this.reactGen;
    if (kind === "scan") {
      this.refresh(cx);
    }
    cx.notify();
    cx.timer.after(REACT_MS, (cx) => {
      if (this.reactGen !== gen) return;
      this.reaction = null;
      cx.notify();
    });
  }

  async refresh(cx) {
    if (this.busy) return;
    this.busy = true;
    try {
      const homeDir = appHome();
      const script = `${homeDir}/mods/ac-buddy/stats.py`;
      const res = await exec("python3", [script, homeDir]).catch(() => null);
      if (res && res.code === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout.trim());
        if (parsed && typeof parsed === "object") {
          this.stats = parsed;
          cx.notify();
        }
      }
    } catch {
      // ignore parse errors
    } finally {
      this.busy = false;
    }
  }

  getAgentSummary() {
    const list = agents() ?? [];
    let working = 0;
    let blocked = 0;
    let done = 0;
    let idle = 0;
    for (const a of list) {
      if (a.status === "working") working++;
      else if (a.status === "blocked") blocked++;
      else if (a.status === "done") done++;
      else idle++;
    }
    const mood = blocked > 0 ? "blocked" : working > 0 ? "working" : "idle";
    return { total: list.length, working, blocked, done, idle, mood };
  }

  scriptFor(mood) {
    if (this.reaction && REACTIONS[this.reaction]) {
      return REACTIONS[this.reaction].frames;
    }
    if (mood === "blocked") {
      return ["(⊙_⊙;) 等你确认", "(•́_•̀)? 卡住了~", "(!•̀ᴗ•́) 快来看看"];
    }
    if (mood === "working") {
      return ["(•̀ᴗ•́)و 敲码中", "⚡ 狂飙 Token", "(ง •̀_•́)ง 冲!", "✨ 思考中..."];
    }
    return ["(˘ω˘) ☕ 摸鱼中", "(˘ᴗ˘) ♪ 听歌中", "(•‿•) ✧ 待命中", "(￣▽￣)~* 巡逻"];
  }

  hitZone(id, topPx, heightPx, tooltip, onHit) {
    return div()
      .id(id)
      .absolute()
      .left(0)
      .top(topPx)
      .w(44)
      .h(heightPx)
      .cursor_pointer()
      .tooltip(tooltip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onHit(cx);
      });
  }

  avatarBadge(t, mood) {
    const dot =
      mood === "working"
        ? svg("mods/workspace-chrome/spinner.svg").size(10).text_color(t.working).spin(1000)
        : mood === "blocked"
          ? div().size(8).rounded(4).bg(t.blocked).loop("opacity", { from: 0.35, to: 1, period: 700 })
          : div().size(8).rounded(4).bg(t.done ?? "#22d3ee");

    const imgPath = (this.reaction && REACTIONS[this.reaction]?.img) || "mods/ac-buddy/avatar.png";
    const borderCol =
      this.reaction === "happy"
        ? "#fbbf24"
        : this.reaction === "scan"
          ? "#22d3ee"
          : this.reaction === "shy"
            ? "#fb7185"
            : mood === "blocked"
              ? t.blocked
              : mood === "working"
                ? t.working
                : t.border;

    return div()
      .relative()
      .size(44)
      .flex_none()
      .loop("top", { from: 1.5, to: -2, period: 1200 })
      .child(
        image(imgPath)
          .size(44)
          .rounded(12)
          .border(1.5)
          .border_color(borderCol),
      )
      .child(this.hitZone("ac-buddy-hit-head", 0, 15, "摸摸头 / 耳朵", (cx) => this.react("happy", cx)))
      .child(this.hitZone("ac-buddy-hit-eyes", 15, 12, "点眼镜：赛博扫描 & 刷新", (cx) => this.react("scan", cx)))
      .child(this.hitZone("ac-buddy-hit-cheek", 27, 10, "捏捏脸 / 戳鼻子", (cx) => this.react("shy", cx)))
      .child(
        this.hitZone("ac-buddy-hit-chest", 37, 7, "展开 / 收起状态面板", (cx) => {
          this.expanded = !this.expanded;
          if (this.expanded) this.refresh(cx);
          cx.notify();
        }),
      )
      .child(
        div()
          .absolute()
          .right(-2)
          .bottom(-2)
          .size(14)
          .rounded(7)
          .bg(t.chrome)
          .border(1)
          .border_color(t.border)
          .flex()
          .items_center()
          .justify_center()
          .child(dot),
      );
  }

  metricRow(t, label, value, accentColor) {
    return h_flex()
      .items_center()
      .justify_between()
      .gap(10)
      .py(2)
      .child(div().flex_none().text_size(11.5).text_color(t.dim).child(label))
      .child(
        div()
          .flex_1()
          .min_w(0)
          .text_right()
          .truncate()
          .text_size(11.5)
          .font_medium()
          .text_color(accentColor ?? t.foreground)
          .child(value),
      );
  }

  render() {
    const t = theme();
    const ag = this.getAgentSummary();
    const spCount = (spaces() ?? []).length;
    const termCount = (terminals() ?? []).length;
    const { sessions, tokens, telemetry } = this.stats;
    const script = this.scriptFor(ag.mood);
    const scriptColor =
      this.reaction === "happy"
        ? "#fbbf24"
        : this.reaction === "scan"
          ? "#22d3ee"
          : this.reaction === "shy"
            ? "#fb7185"
            : ag.mood === "blocked"
              ? t.blocked
              : ag.mood === "working"
                ? t.accent
                : t.foreground;

    if (!this.expanded) {
      const tip = [
        `今日会话: ${sessions.total} (pi ${sessions.pi} / agy ${sessions.agy || 0} / claude ${sessions.claude} / codex ${sessions.codex})`,
        `今日 Token: ${fmtTokens(tokens.total)} (In ${fmtTokens(tokens.input)} / Out ${fmtTokens(tokens.output)} / Cache ${fmtTokens(tokens.cache)})`,
        `Herdr: ${spCount} spaces · ${termCount} terminals · ${ag.working}/${ag.total} agents working`,
        `点头像不同部位可互动 · 点文字展开详情 · 可全窗口拖动`,
      ].join("\n");

      return h_flex()
        .id("ac-buddy-compact")
        .px(8)
        .py(4)
        .gap(10)
        .items_center()
        .cursor_pointer()
        .rounded(8)
        .hover((s) => s.bg(t.hover))
        .tooltip(tip)
        .on_click((_e, cx) => {
          this.expanded = true;
          this.refresh(cx);
          cx.notify();
        })
        .child(this.avatarBadge(t, ag.mood))
        .child(
          v_flex()
            .gap(2)
            .min_w(104)
            .child(
              div()
                .text_size(11.5)
                .font_medium()
                .text_color(scriptColor)
                .frames(script, 600),
            )
            .child(
              h_flex()
                .gap(7)
                .items_center()
                .text_size(11)
                .text_color(t.muted)
                .child(div().child(`💬 ${sessions.total}`))
                .child(div().child(`⚡ ${fmtTokens(tokens.total)}`))
                .child(div().text_color(ag.working > 0 ? t.working : t.dim).child(`🤖 ${ag.working}/${ag.total}`)),
            ),
        );
    }

    const sessionDetail = [
      sessions.pi ? `pi:${sessions.pi}` : null,
      sessions.agy ? `agy:${sessions.agy}` : null,
      sessions.claude ? `claude:${sessions.claude}` : null,
      sessions.codex ? `codex:${sessions.codex}` : null,
    ]
      .filter(Boolean)
      .join(" ");

    return v_flex()
      .id("ac-buddy-expanded")
      .w(296)
      .px(10)
      .py(6)
      .gap(6)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .items_center()
              .gap(10)
              .child(this.avatarBadge(t, ag.mood))
              .child(
                v_flex()
                  .gap(2)
                  .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child("Coding Buddy"))
                  .child(
                    div()
                      .text_size(11)
                      .text_color(scriptColor)
                      .frames(script, 600),
                  ),
              ),
          )
          .child(
            h_flex()
              .gap(2)
              .items_center()
              .child(
                div()
                  .id("ac-buddy-refresh")
                  .px(5)
                  .py(2)
                  .rounded(4)
                  .text_size(11.5)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .tooltip("Refresh stats")
                  .on_click((e, cx) => {
                    e?.stop_propagation?.();
                    cx.stop_propagation();
                    this.refresh(cx);
                  })
                  .child("↻"),
              )
              .child(
                div()
                  .id("ac-buddy-collapse")
                  .px(5)
                  .py(2)
                  .rounded(4)
                  .text_size(11.5)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .tooltip("Collapse")
                  .on_click((_e, cx) => {
                    this.expanded = false;
                    cx.notify();
                  })
                  .child("▾"),
              ),
          ),
      )
      .child(div().h(1).bg(t.border))
      .child(
        v_flex()
          .gap(1)
          .child(
            this.metricRow(
              t,
              "今日会话",
              sessionDetail ? `${sessions.total} (${sessionDetail})` : String(sessions.total),
              t.foreground,
            ),
          )
          .child(this.metricRow(t, "今日 Token", fmtTokens(tokens.total), t.accent))
          .child(
            this.metricRow(
              t,
              "Token 明细",
              `In ${fmtTokens(tokens.input)} / Out ${fmtTokens(tokens.output)} / C ${fmtTokens(tokens.cache)}`,
              t.muted,
            ),
          )
          .when(tokens.cost > 0, (el) =>
            el.child(this.metricRow(t, "估算费用 (pi)", `$${Number(tokens.cost).toFixed(2)}`, t.muted)),
          ),
      )
      .child(div().h(1).bg(t.border))
      .child(
        v_flex()
          .gap(1)
          .child(this.metricRow(t, "Spaces / Terminals", `${spCount} / ${termCount}`))
          .child(
            this.metricRow(
              t,
              "Agents 状态",
              `${ag.working} 工作中 · ${ag.blocked} 待确认 · ${ag.idle + ag.done} 空闲`,
              ag.blocked > 0 ? t.blocked : ag.working > 0 ? t.working : t.muted,
            ),
          )
          .child(
            this.metricRow(
              t,
              "今日运行 / 前台",
              `${fmtDuration(telemetry.open_secs)} / ${fmtDuration(telemetry.foreground_secs)} (${telemetry.startups}次启动)`,
              t.muted,
            ),
          ),
      );
  }
}
