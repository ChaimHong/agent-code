// Quick repository switcher overlay for ac-workspace (role: "repo-picker").
// Works both when ac-workspace panel is shown (receives repos/status from Workspace)
// and when it is hidden (scans repos from focused folder + saved addedRepos).
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { props, closeOverlay, theme, run, notify, shared, setShared, spaces, settings, readTextFile, appHome } from "herdr";
import * as git from "./git.js";
import { location } from "./model.js";
import { nameOf } from "./tree.js";
import { STORE, blank } from "./store.js";
import { ignoredRepositoriesFromSettings } from "./graph/repos.js";

const ICON = (name) => `mods/ac-workspace/icons/${name}.svg`;
const spaceId = () => spaces().find((s) => s.active)?.id ?? "default";

export class RepoPicker {
  init(cx) {
    const p = props() ?? {};
    this.overlay = p.overlay;
    this.space = p.space ?? spaceId();
    this.place = p.cwd ? { cwd: p.cwd, on: p.on ?? null } : location();
    this.repos = Array.isArray(p.repos) ? p.repos : null;
    this.repoStatus = p.repoStatus ? { ...p.repoStatus } : {};
    this.current = p.current ?? null;
    this.picked = Boolean(p.picked);
    this.selected = 0;
    this.loading = this.repos === null;
    this.input = InputState.new({ placeholder: "Switch repository…" });
    this.input.on("change", (_e, cx) => { this.selected = 0; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.confirm(cx));
    this.handle = cx.focus_handle();
    this.input.focus();
    cx.timer.after(80, () => this.input.focus());

    if (this.repos === null) {
      cx.spawn(async (cx) => {
        try {
          const buckets = this.readBuckets();
          const bucket = buckets[this.space] ?? blank();
          if (!this.current && bucket.picked?.cwd) {
            this.current = bucket.picked.cwd;
            this.picked = true;
          }
          const ignored = [...ignoredRepositoriesFromSettings(settings())];
          const base = appHome();
          if (base) {
            for (const file of [`${base}/settings.json`, `${base}/ac-workspace.json`]) {
              try {
                const raw = await readTextFile(file, { on: null });
                if (raw) ignored.push(...ignoredRepositoriesFromSettings(JSON.parse(raw)));
              } catch {}
            }
          }
          const found = git.shouldScan(this.place.cwd, this.place.on)
            ? await git.scanRepositories(this.place.cwd, this.place.on, ignored)
            : [];
          const repos = [...found];
          for (const entry of bucket.addedRepos ?? []) {
            const on = entry.on ?? null;
            if (!repos.some((r) => r.path === entry.cwd && (r.on ?? null) === on)) {
              repos.push({ path: entry.cwd, name: nameOf(entry.cwd) ?? entry.cwd, group: "", added: true, on });
            }
          }
          this.repos = repos;
          this.loading = false;
          cx.notify();
          if (repos.length) {
            const bucketsByOn = new Map();
            for (const r of repos) {
              const on = (r.on !== undefined ? r.on : this.place.on) ?? null;
              const k = on ?? "";
              if (!bucketsByOn.has(k)) bucketsByOn.set(k, { on, paths: [] });
              bucketsByOn.get(k).paths.push(r.path);
            }
            const statuses = {};
            for (const b of bucketsByOn.values()) {
              Object.assign(statuses, await git.readRepositoryRows(b.paths, b.on));
            }
            this.repoStatus = statuses;
            cx.notify();
          }
        } catch {
          this.repos = this.repos ?? [];
          this.loading = false;
          cx.notify();
        }
      });
    }
  }

  readBuckets() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORE) ?? "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }

  items() {
    const q = this.input.value().trim().toLowerCase();
    const list = [];
    for (const r of this.repos ?? []) {
      const label = r.path === this.place.cwd ? "." : (r.group ? `${r.group}/${r.name}` : r.name);
      const st = this.repoStatus?.[r.path];
      if (q && !label.toLowerCase().includes(q) && !r.path.toLowerCase().includes(q) && !(st?.branch ?? "").toLowerCase().includes(q)) continue;
      list.push({ follow: false, repo: r, label, st, isCurrent: r.path === this.current });
    }
    if (this.picked && (!q || "follow focused folder".includes(q))) {
      list.push({ follow: true, label: "Follow the focused folder", isCurrent: false });
    }
    return list;
  }

  confirm(cx) {
    const list = this.items();
    if (!list.length) return;
    const idx = Math.max(0, Math.min(this.selected, list.length - 1));
    this.choose(list[idx], cx);
  }

  choose(item, _cx) {
    const picked = item.follow
      ? null
      : { cwd: item.repo.path, on: (item.repo.on !== undefined ? item.repo.on : this.place.on) ?? null };
    setShared("ac-workspace.picked", { ...(shared("ac-workspace.picked") ?? {}), [this.space]: picked });
    try {
      const buckets = this.readBuckets();
      const cur = buckets[this.space] ?? blank();
      buckets[this.space] = { ...cur, picked };
      localStorage.setItem(STORE, JSON.stringify(buckets));
    } catch {}
    run("ac-workspace.pick-repo:" + JSON.stringify(picked));
    notify({ title: picked ? `Repository: ${item.label}` : "Repository: Follow focused folder", level: "info", timeout: 2000 });
    closeOverlay(this.overlay);
  }

  render() {
    const t = theme();
    const list = this.items();
    const at = list.length ? Math.max(0, Math.min(this.selected, list.length - 1)) : 0;

    return v_flex()
      .id("ac-repo-picker")
      .track_focus(this.handle)
      .w_full().min_h(0).p(16).gap(10).bg(t.popover).text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") { closeOverlay(this.overlay); return; }
        if (!list.length) return;
        if (k === "down" || (k === "n" && e.modifiers?.control) || (k === "j" && e.modifiers?.control)) {
          this.selected = (at + 1) % list.length;
        } else if (k === "up" || (k === "p" && e.modifiers?.control) || (k === "k" && e.modifiers?.control)) {
          this.selected = (at + list.length - 1) % list.length;
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex().items_center()
          .child(div().flex_1().text_size(14).font_semibold().text_color(t.foreground).child("Switch Repository"))
          .child(
            div().id("repo-picker-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => closeOverlay(this.overlay))
              .child("Esc"),
          ),
      )
      .child(
        h_flex().h(34).flex_none().px(10).gap(8).items_center().rounded(8).border_1().border_color(t.accent).bg(t.background)
          .child(svg(ICON("search")).size(13).flex_none().text_color(t.dim))
          .child(Input.new(this.input).flex_1().text_size(13).text_color(t.foreground)),
      )
      .child(
        v_flex().id("repo-picker-list").flex_1().min_h(0).overflow_y_scrollbar().gap(2)
          .when(this.loading, (e) => e.child(div().px(10).py(12).text_size(12).text_color(t.dim).child("Scanning repositories…")))
          .when(!this.loading && !list.length, (e) => e.child(div().px(10).py(12).text_size(12).text_color(t.dim).child("No matching repositories")))
          .when(!this.loading && list.length > 0, (e) => e.children(list.map((item, i) => {
            const focused = i === at;
            const st = item.st;
            const branch = item.follow ? "" : (!st ? "…" : st.error ? "!" : st.detached ? "detached" : (st.branch ?? ""));
            const sync = !st || st.error ? "" : `${st.ahead ? `↑${st.ahead}` : ""}${st.behind ? ` ↓${st.behind}` : ""}`.trim();
            return h_flex().id(`repo-opt-${i}`).h(30).flex_none().px(10).gap(8).items_center().rounded(6).cursor_pointer()
              .when(focused, (el) => el.bg(t.selected))
              .when(!focused, (el) => el.hover((s) => s.bg(t.hover)))
              .on_click((_e, cx) => this.choose(item, cx))
              .child(svg(ICON(item.follow ? "refresh" : "folder")).size(13).flex_none().text_color(item.isCurrent ? t.accent : t.muted))
              .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(item.isCurrent ? t.accent : t.foreground).child(item.label))
              .when(Boolean(st?.dirty), (el) => el.child(div().text_size(11).text_color(t.blocked).child(`●${st.dirty}`)))
              .when(Boolean(sync), (el) => el.child(div().text_size(11).text_color(t.ansi2).child(sync)))
              .when(Boolean(branch), (el) => el.child(div().max_w(140).truncate().text_size(11.5).text_color(t.muted).child(branch)))
              .when(item.isCurrent, (el) => el.child(svg(ICON("check")).size(12).flex_none().text_color(t.accent)));
          }))),
      );
  }
}
