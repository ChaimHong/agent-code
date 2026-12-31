import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  agents,
  appHome,
  checking,
  exec,
  nextCommand,
  openOverlay,
  props,
  spaces,
  terminals,
  theme,
  window,
} from "herdr";
import { BuddyChat } from "./chat.js";

const POLL_MS = 15000;
const REACT_MS = 3500;

const REACTIONS = {
  happy: {
    img: "mods/ac-buddy/dino-happy.png",
    frames: ["🦖 起飞跳跃!", "✨ 摸头 +1", "🌟 状态极佳~"],
  },
  scan: {
    img: "mods/ac-buddy/dino-crash.png",
    frames: ["🦖 哎呀! 刷新中", "(⊙_⊙) 扫描会话", "⚡ 数据已同步"],
  },
  turbo: {
    img: "mods/ac-buddy/dino-body.png",
    frames: ["💨 涡轮加速跑!", "⚡ 冲刺模式!", "🔥 狂飙中~"],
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
    if (props()?.overlay) {
      this.chat = new BuddyChat(cx);
      return;
    }
    this.chat = null;
    this.expanded = false;
    this.busy = false;
    this.reaction = null;
    this.reactGen = 0;
    this.stats = {
      day: "",
      sessions: { total: 0, pi: 0, agy: 0, agy_steps: 0, claude: 0, codex: 0, buddy: 0 },
      prompts: { total: 0, pi: 0, agy: 0, claude: 0, codex: 0, buddy: 0 },
      tokens: { total: 0, input: 0, output: 0, cache: 0, cost: 0 },
      telemetry: { open_secs: 0, foreground_secs: 0, startups: 0 },
    };
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx);
    });
    cx.spawn(async (cx) => {
      while (true) {
        const command = await nextCommand();
        if (command === "toggle" || command === "ac-buddy.toggle") this.toggle(cx);
      }
    });
  }

  toggle(cx) {
    this.expanded = !this.expanded;
    if (this.expanded) {
      this.refresh(cx);
    }
    cx.notify();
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
      return ["🦖 遇到仙人掌!", "(•́_•̀)? 等你确认", "(!•̀ᴗ•́) 快来看看"];
    }
    if (mood === "working") {
      return ["🦖 狂奔敲码中", "⚡ 狂飙 Token", "💨 冲刺中..."];
    }
    return ["🦖 悠闲慢跑中", "(˘ω˘) ♪ 巡逻中", "🌵 躲避 Bug 中"];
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

  dinoLeg(leftPx, fromTop, toTop, periodMs) {
    return div()
      .absolute()
      .left(leftPx)
      .w(4)
      .h(6)
      .loop("top", { from: fromTop, to: toTop, period: periodMs, easing: "linear" })
      .child(div().w(2.5).h(5).bg("#e2e8f0"))
      .child(div().w(4).h(1.5).bg("#e2e8f0"));
  }

  avatarBadge(t, mood) {
    const dot =
      mood === "working"
        ? svg("mods/workspace-chrome/spinner.svg").size(10).text_color(t.working).spin(1000)
        : mood === "blocked"
          ? div().size(8).rounded(4).bg(t.blocked).loop("opacity", { from: 0.35, to: 1, period: 700 })
          : div().size(8).rounded(4).bg(t.done ?? "#22d3ee");

    const imgPath = (this.reaction && REACTIONS[this.reaction]?.img) || "mods/ac-buddy/dino-body.png";
    const strideMs =
      this.reaction === "turbo"
        ? 150
        : this.reaction === "happy"
          ? 200
          : mood === "working"
            ? 220
            : mood === "blocked"
              ? 650
              : 340;
    const borderCol =
      this.reaction === "happy"
        ? "#fbbf24"
        : this.reaction === "scan"
          ? "#22d3ee"
          : this.reaction === "turbo"
            ? "#34d399"
            : mood === "blocked"
              ? t.blocked
              : mood === "working"
                ? t.working
                : t.border;

    return div()
      .relative()
      .size(44)
      .flex_none()
      .rounded(12)
      .bg("#0f172a")
      .border(1.5)
      .border_color(borderCol)
      .child(
        div()
          .relative()
          .size(42)
          .loop("top", {
            from: this.reaction === "happy" ? -4 : 0.5,
            to: this.reaction === "happy" ? 0 : -2,
            period: strideMs,
            easing: "ease-in-out",
          })
          .child(image(imgPath).size(42)),
      )
      .child(this.dinoLeg(17, 30.5, 27.5, strideMs))
      .child(this.dinoLeg(22, 27.5, 30.5, strideMs))
      .child(div().absolute().left(4).top(37).w(36).h(1).bg("#475569"))
      .child(
        div()
          .absolute()
          .top(38.5)
          .w(3)
          .h(1.5)
          .bg("#64748b")
          .loop("left", { from: 35, to: 5, period: strideMs * 2.5, easing: "linear" }),
      )
      .child(
        div()
          .absolute()
          .top(39.5)
          .w(2)
          .h(1.5)
          .bg("#475569")
          .loop("left", { from: 24, to: 4, period: strideMs * 2.1, easing: "linear" }),
      )
      .child(this.hitZone("ac-buddy-hit-head", 0, 15, "点小恐龙脑袋：跳跃开心", (cx) => this.react("happy", cx)))
      .child(this.hitZone("ac-buddy-hit-eyes", 15, 11, "点眼睛：惊讶 & 刷新状态", (cx) => this.react("scan", cx)))
      .child(this.hitZone("ac-buddy-hit-legs", 26, 18, "点小腿/尾巴：涡轮加速跑", (cx) => this.react("turbo", cx)))
      .child(
        div()
          .absolute()
          .right(-3)
          .bottom(-3)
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

  chatButton(t, id) {
    return div()
      .id(id)
      .size(20)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(5)
      .cursor_pointer()
      .text_size(12)
      .font_semibold()
      .text_color(t.accent)
      .hover((s) => s.bg(t.hover))
      .tooltip("打开工作助手对话 (⌘⇧P → Buddy)")
      .accessibility_label("Open Buddy chat")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((e, cx) => {
        e?.stop_propagation?.();
        cx.stop_propagation();
        openOverlay({ mod: "ac-buddy", kind: "dialog", width: 680, height: 620 });
      })
      .child("✦");
  }

  render(cx) {
    if (this.chat) return this.chat.render(cx);
    const t = theme();
    const ag = this.getAgentSummary();
    const spCount = (spaces() ?? []).length;
    const termCount = (terminals() ?? []).length;
    const { sessions, tokens, telemetry } = this.stats;
    const prompts = this.stats.prompts ?? { total: 0, pi: 0, agy: 0, claude: 0, codex: 0 };
    const script = this.scriptFor(ag.mood);
    const scriptColor =
      this.reaction === "happy"
        ? "#fbbf24"
        : this.reaction === "scan"
          ? "#22d3ee"
          : this.reaction === "turbo"
            ? "#34d399"
            : ag.mood === "blocked"
              ? t.blocked
              : ag.mood === "working"
                ? t.accent
                : t.foreground;

    if (!this.expanded) {
      const costLine =
        tokens.cost > 0 ? `估算费用: $${Number(tokens.cost).toFixed(2)}` : null;
      const tip = [
        `今日会话: ${sessions.total} (pi ${sessions.pi} / agy ${sessions.agy || 0} / buddy ${sessions.buddy || 0} / claude ${sessions.claude} / codex ${sessions.codex})`,
        `决策鞭策次数: ${prompts.total} (pi ${prompts.pi || 0} / agy ${prompts.agy || 0} / buddy ${prompts.buddy || 0} / claude ${prompts.claude || 0} / codex ${prompts.codex || 0})`,
        `今日 Token: ${fmtTokens(tokens.total)} (In ${fmtTokens(tokens.input)} / Out ${fmtTokens(tokens.output)} / Cache ${fmtTokens(tokens.cache)})`,
        costLine,
        `Herdr: ${spCount} spaces · ${termCount} terminals · ${ag.working}/${ag.total} agents working`,
        `点头像不同部位可互动 · 点击卡片展开/收起 · 可全窗口拖动`,
      ]
        .filter(Boolean)
        .join("\n");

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
        .on_click((_e, cx) => this.toggle(cx))
        .child(this.avatarBadge(t, ag.mood))
        .child(
          v_flex()
            .gap(2)
            .min_w(104)
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .gap(6)
                .child(
                  div()
                    .text_size(11.5)
                    .font_medium()
                    .text_color(scriptColor)
                    .frames(script, 600),
                )
                .child(this.chatButton(t, "ac-buddy-compact-chat")),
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
      sessions.buddy ? `buddy:${sessions.buddy}` : null,
      sessions.claude ? `claude:${sessions.claude}` : null,
      sessions.codex ? `codex:${sessions.codex}` : null,
    ]
      .filter(Boolean)
      .join(" ");

    const promptDetail = [
      prompts.pi ? `pi:${prompts.pi}` : null,
      prompts.agy ? `agy:${prompts.agy}` : null,
      prompts.buddy ? `buddy:${prompts.buddy}` : null,
      prompts.claude ? `claude:${prompts.claude}` : null,
      prompts.codex ? `codex:${prompts.codex}` : null,
    ]
      .filter(Boolean)
      .join(" ");

    return v_flex()
      .id("ac-buddy-expanded")
      .w(296)
      .px(10)
      .py(6)
      .gap(6)
      .cursor_pointer()
      .on_click((_e, cx) => this.toggle(cx))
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
              .child(this.chatButton(t, "ac-buddy-open-chat"))
              .child(
                div()
                  .id("ac-buddy-refresh")
                  .size(22)
                  .flex_none()
                  .flex()
                  .items_center()
                  .justify_center()
                  .rounded(5)
                  .cursor_pointer()
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .tooltip("Refresh stats")
                  .accessibility_label("Refresh stats")
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((e, cx) => {
                    e?.stop_propagation?.();
                    cx.stop_propagation();
                    this.refresh(cx);
                  })
                  .child(svg("mods/ac-buddy/refresh.svg").size(13)),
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
          .child(
            this.metricRow(
              t,
              "决策鞭策次数",
              promptDetail ? `${prompts.total} (${promptDetail})` : String(prompts.total),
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
          .when(tokens.cost > 0, (el) => {
            const parts = [];
            if (tokens.cost_pi > 0) parts.push(`pi $${Number(tokens.cost_pi).toFixed(2)}`);
            if (tokens.cost_agy > 0) parts.push(`agy $${Number(tokens.cost_agy).toFixed(2)}`);
            if (tokens.cost_buddy > 0) parts.push(`buddy $${Number(tokens.cost_buddy).toFixed(2)}`);
            const detail = parts.length > 0 ? ` (${parts.join(" / ")})` : "";
            return el.child(
              this.metricRow(t, "估算费用", `$${Number(tokens.cost).toFixed(2)}${detail}`, t.muted),
            );
          }),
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
