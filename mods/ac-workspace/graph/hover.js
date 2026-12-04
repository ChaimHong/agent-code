// The history row's hover card, opened as a popup with props { role: "hover", commit }.
// Everything is already collected by graph.js: the commit, its labels and its file stats.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, theme, exec, notify } from "herdr";

// The module's one card, so graph.js can leave it open while the pointer is over it.
let inside = false;
export const hoverInside = () => inside;

export class CommitHover {
  init() {
    this.c = props()?.commit ?? {};
    inside = false;
  }

  copy(cx) {
    const hash = this.c.hash ?? "";
    if (!hash) return;
    cx.spawn(async (cx) => {
      const r = await exec("sh", ["-c", `printf '%s' '${hash}' | pbcopy`]).catch(() => null);
      notify(r && r.code === 0 ? { title: "Commit copied", body: hash, level: "success", timeout: 2000 }
        : { title: "Couldn't copy", body: hash, level: "warning", timeout: 2000 });
    });
  }

  render(cx) {
    const t = theme(), c = this.c, s = c.stats ?? {};
    const files = Number(s.files ?? 0), add = Number(s.add ?? 0), del = Number(s.del ?? 0);
    const labels = Array.isArray(c.labels) ? c.labels : [];
    const lines = String(c.message ?? "").split("\n").slice(1).map((l) => l.trim()).filter(Boolean);
    const mono = "JetBrains Mono";
    return v_flex().id("graph-hover").w(360).max_w(360).p(11).gap(6).text_size(12)
      .on_hover((on) => { inside = on; })
      // Author, with a lettered avatar and the relative time beside the absolute one.
      .child(h_flex().gap(7).items_center()
        .child(div().size(21).flex_none().rounded(11).flex().items_center().justify_center()
          .bg(t.accent + "33").text_color(t.accent).text_size(11).font_semibold()
          .child(String(c.author ?? "?").slice(0, 1).toUpperCase()))
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(c.author ?? ""))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(`${c.when ?? ""} (${c.at ?? ""})`)))
      // Subject, then any body lines the commit carried.
      .child(div().text_size(12.5).text_color(t.foreground).child(c.subject ?? ""))
      .when(lines.length > 0, (e) => e.child(v_flex().gap(1).children(lines.slice(0, 12)
        .map((line) => div().text_size(11.5).text_color(t.muted).child(line)))))
      // The same numbers Git Graph reads for an expanded commit.
      .when(c.stats != null, (e) => e.child(h_flex().gap(4).items_center().text_size(11.5).text_color(t.muted)
        .child(`已更改 ${files} 个文件，`)
        .child(div().text_color(t.ansi2).child(`${add} 行插入(+)`))
        .child(",")
        .child(div().text_color(t.ansi1).child(`${del} 行删除(-)`))))
      .when(labels.length > 0, (e) => e.child(h_flex().gap(5).items_center().children(labels
        .map((l) => div().px(7).py(2).rounded(10).bg(t.accent + "26").text_color(t.accent)
          .text_size(11).font_semibold().child(l.name ?? "")))))
      .child(h_flex().gap(8).items_center().pt(2)
        .child(div().font_family(mono).text_size(11).text_color(t.dim).child(c.short ?? ""))
        .child(div().id("graph-hover-copy").px(5).py(1).rounded(4).cursor_pointer()
          .text_size(10.5).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Copy commit hash").on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.copy(cx)).child("⧉"))
        .child(div().flex_1())
        .child(div().id("graph-hover-close").px(5).py(1).rounded(4).cursor_pointer()
          .text_size(10.5).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => closeOverlay(props()?.overlay)).child("Close")))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation());
  }

  async close() { inside = false; }
}
