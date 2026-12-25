import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { checking, layout, nextCommand, notify, run, shared, theme } from "herdr";
import { BgTasks } from "./tasks.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

function duration(ms) {
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export default class Tasks extends View {
  init(_props, cx) {
    this.hovered = null;
    this.bgTasks = new BgTasks();
    if (checking()) return;
    this.bgTasks.start(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "clear-tasks" || command === "clear-all-tasks") {
          const count = await this.bgTasks.clear(command === "clear-all-tasks", cx);
          notify({
            title: count > 0 ? `🧹 已清理 ${count} 条任务消息` : "没有可清理的任务消息",
            level: "info",
            timeout: 2500,
          });
        }
      }
    });
    cx.timer.every(30000, (cx) => cx.notify());
  }

  status(t, st) {
    if (st === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (st === "blocked") return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (st === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(st === "done" ? t.done : t.dim + "00");
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const items = this.bgTasks?.items ?? [];
    const now = Date.now();
    const finishedCount = items.filter((x) => x.status !== "working").length;

    const row = (task, i) => {
      const st = task.status === "error" ? "blocked" : (task.status || "working");
      if (collapsed) {
        return h_flex()
          .id(`task-${task.id}`)
          .h(26)
          .mx(6)
          .px(2)
          .rounded(6)
          .flex_none()
          .items_center()
          .gap(4)
          .hover((s) => s.bg(t.hover))
          .when(Boolean(task.detail || task.title), (el) => el.tooltip(`${task.title}${task.detail ? "\n" + task.detail : ""}`))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, st)));
      }
      const when = task.updatedAt || task.startedAt;
      const hoverId = task.id;
      const dismissBtn = div()
        .id(`task-dismiss-${task.id}`)
        .flex_none()
        .px(4)
        .py(1)
        .rounded(4)
        .text_size(11)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Dismiss")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.hovered = null;
          this.bgTasks.dismiss(task.id, cx);
        })
        .child("×");

      return h_flex()
        .id(`task-${task.id}`)
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = hoverId;
          else if (this.hovered === hoverId) this.hovered = null;
          cx.notify();
        })
        .when(Boolean(task.logPath), (el) => el.on_click(() => run("ac-workspace.open", { path: task.logPath })))
        .when(Boolean(task.detail), (el) => el.tooltip(task.detail))
        .child(svg("mods/workspace-chrome/server.svg").size(15).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().text_color(st === "done" ? t.muted : t.foreground).child(task.title))
        .when(this.hovered === hoverId, (el) => el.child(dismissBtn))
        .when(this.hovered !== hoverId && Boolean(when), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(this.status(t, st));
    };

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(36)
            .pt(10)
            .pb(4)
            .flex_none()
            .items_center()
            .justify_between()
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Tasks"))
                .when(items.length > 0, (el) => el.child(div().text_size(11).text_color(t.dim).child(String(items.length)))),
            )
            .when(finishedCount > 0, (el) =>
              el.child(
                div()
                  .id("tasks-clear-finished")
                  .px(5)
                  .py(2)
                  .rounded(4)
                  .text_size(11)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .tooltip("Clear finished tasks")
                  .on_click((_e, cx) => this.bgTasks.clear(false, cx))
                  .child("Clear"),
              ),
            ),
        ),
      )
      .when(items.length === 0 && !collapsed, (el) =>
        el.child(div().px(16).py(4).text_size(12).text_color(t.dim).child("No background tasks")),
      )
      .child(v_flex().id("task-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(items.map(row)));
  }
}
