import { View, div, svg, image } from "gpui-kit";
import { h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, focused, run, openOverlay, theme, window, shared, setShared, layout, settings, nextCommand, checking, exec, notify } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Same as the agents mod: drops a status glyph, keeps a leading bracket or quote.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// A tab Herdr named (unnamed, or after its program) follows its agent's live
// title, as the agents list does; a name the person gave stays.
function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== lead.program && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

// The panel's width, as it is on screen now (a weighted node has none).
const widthOf = (panel) => {
  const px = Number(panel?.size?.px);
  return px > 0 ? Math.round(px) : null;
};

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    // Whether a space had the panel open and how wide it was dragged, so switching spaces
    // puts it back that way. Herdr keeps one layout for every space (its `.state` holds the
    // last drag for the whole layout), so each space's width lives here instead. Which page
    // the panel showed is ac-workspace's own (it keeps its view and tabs itself).
    try { this.panels = JSON.parse(localStorage.getItem("panels") ?? "{}"); } catch { this.panels = {}; }
    if (!this.panels || typeof this.panels !== "object" || Array.isArray(this.panels)) this.panels = {};
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    // VS Code-style view shortcuts (Cmd/Ctrl+Shift+E / G) arrive as mod commands.
    if (checking()) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "files") this.toggleView("files", cx);
        else if (command === "reveal-active") this.revealActive(cx);
        else if (command === "changes") this.toggleView("changes", cx);
        else if (command === "search") this.toggleView("search", cx);
        else if (command === "services") this.toggleView("services", cx);
        else if (command === "panel") this.togglePanel(cx);
        else if (command === "git-pull") this.gitSync("pull", cx);
        else if (command === "git-push") this.gitSync("push", cx);
        else if (command === "git-pull-all") this.gitSyncAll("pull", cx);
        else if (command === "git-push-all") this.gitSyncAll("push", cx);
        else if (command === "switch-repo") this.switchRepo(cx);
        else continue;
        cx.notify();
      }
    });
  }

  // Show the right panel on a view, or hide it when that view is already showing.
  // Shared by the tab-bar buttons and the keyboard shortcuts.
  toggleView(view, cx) {
    const root = layout(), panel = find(root, "panel");
    if (!panel) return;
    const showing = shared("ac-workspace.view");
    if (!panel.hidden && showing === view) run("layout.hide", { id: "panel" });
    else {
      run("layout.show", { id: "panel" });
      run(`ac-workspace.show:${view}`);
      // Search lives in an editor: hand it the keyboard so Cmd+Shift+F lands the caret in
      // the box. The panel sits right of the panes, so pane.go walks the keyboard onto it
      // (a block's Input only takes focus while its pane holds the keyboard).
      if (view === "search" && cx?.timer) cx.timer.after(80, () => run("pane.go", { direction: "right" }));
    }
  }

  // Show/hide the panel without changing the view it is on (VS Code's ⌘B).
  togglePanel(cx) {
    const root = layout(), panel = find(root, "panel");
    if (!panel) return;
    if (panel.hidden) {
      run("layout.show", { id: "panel" });
      // Search is an editor: focus its box once the panel is in place.
      if (shared("ac-workspace.view") === "search" && cx?.timer) cx.timer.after(80, () => run("pane.go", { direction: "right" }));
    } else run("layout.hide", { id: "panel" });
  }

  revealActive(cx) {
    const root = layout(), panel = find(root, "panel");
    if (!panel) return;
    run("layout.show", { id: "panel" });
    run("ac-workspace.reveal-active", {});
  }

  switchRepo(_cx) {
    const root = layout(), panel = find(root, "panel");
    if (panel && !panel.hidden && find(root, "panel-body")?.content?.mod === "ac-workspace") {
      run("ac-workspace.switch-repo");
      return;
    }
    openOverlay({ mod: "ac-workspace", kind: "popup", at: "top", offset: 48, width: 480, height: 340, props: { role: "repo-picker" } });
  }

  gitSyncAll(kind, cx) {
    const root = layout(), panel = find(root, "panel");
    if (panel && !panel.hidden && find(root, "panel-body")?.content?.mod === "ac-workspace") {
      run(`ac-workspace.git-${kind}-all`);
      return;
    }
    if (this.gitSyncing) return;
    const space = spaces().find((s) => s.active), f = focused();
    const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
    const cwd = pane?.cwd || f?.cwd || space?.folder;
    const cachedRepos = space?.id ? shared("ac-workspace.repos")?.[space.id] : null;
    if (!cwd && !cachedRepos?.length) {
      notify({ title: "No folder", body: "Focus a terminal in a repository first.", level: "warning", timeout: 3000 });
      return;
    }
    this.gitSyncing = true;
    cx.spawn(async () => {
      try {
        const repos = [];
        const seen = new Set();
        const addRepo = (path, repoOn) => {
          const k = `${repoOn ?? ""}\0${path}`;
          if (!path || seen.has(k)) return;
          seen.add(k);
          repos.push({ path, on: repoOn ?? null });
        };
        if (Array.isArray(cachedRepos)) {
          for (const r of cachedRepos) addRepo(r.path, r.on ?? null);
        }
        if (cwd) {
          const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => ({ code: 1 }));
          if (top.code === 0 && top.stdout?.trim()) addRepo(top.stdout.trim(), on);
          const found = await exec("find", [cwd, "-maxdepth", "4", "-name", ".git", "-not", "-path", "*/node_modules/*"], { on }).catch(() => ({ code: 1 }));
          if (found.code === 0) {
            for (const line of (found.stdout ?? "").split(/\r?\n/)) {
              const p = line.trim().replace(/\/\.git$/, "");
              if (p) addRepo(p, on);
            }
          }
        }
        if (!repos.length) {
          notify({ title: "No repositories found", body: cwd || "", level: "warning", timeout: 3000 });
          return;
        }
        let okCount = 0, skipped = 0;
        const failures = [];
        for (const r of repos) {
          const br = await exec("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd: r.path, on: r.on });
          if (br.code !== 0 || !br.stdout?.trim()) { skipped++; continue; }
          const branch = br.stdout.trim();
          const name = r.path.split("/").filter(Boolean).pop() || r.path;
          if (kind === "pull") {
            const up = await exec("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { cwd: r.path, on: r.on });
            if (up.code !== 0 || !up.stdout?.trim()) { skipped++; continue; }
            const res = await exec("git", ["pull", "--ff-only", "--quiet"], { cwd: r.path, on: r.on });
            if (res.code === 0) okCount++;
            else failures.push(`${name}: ${(res.stderr || res.stdout || "Pull failed").trim().split("\n")[0]}`);
          } else {
            const rem = await exec("git", ["remote"], { cwd: r.path, on: r.on });
            const remotes = (rem.stdout ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            if (!remotes.length) { skipped++; continue; }
            const up = await exec("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { cwd: r.path, on: r.on });
            const remote = remotes.includes("origin") ? "origin" : remotes[0];
            const args = up.code === 0 ? ["push"] : ["push", "--set-upstream", remote, branch];
            const res = await exec("git", args, { cwd: r.path, on: r.on });
            if (res.code === 0) okCount++;
            else failures.push(`${name}: ${(res.stderr || res.stdout || "Push failed").trim().split("\n")[0]}`);
          }
        }
        setShared("git-graph.changed", Date.now());
        const verb = kind === "pull" ? "Pulled" : "Pushed";
        const verbTitle = kind === "pull" ? "Pull All" : "Push All";
        if (failures.length) {
          notify({ title: `${verbTitle}: ${okCount} ok, ${failures.length} failed`, body: failures.slice(0, 4).join("\n"), level: "error" });
        } else if (okCount > 0) {
          notify({ title: `${verb} ${okCount} ${okCount === 1 ? "repository" : "repositories"}`, body: skipped ? `${skipped} skipped` : undefined, level: "success", timeout: 3500 });
        } else {
          notify({ title: `No repositories to ${kind}`, body: skipped ? `${skipped} skipped (no upstream/remote or detached)` : undefined, level: "warning", timeout: 3500 });
        }
      } catch (e) {
        notify({ title: "Git didn't run", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.gitSyncing = false;
      }
    });
  }

  gitSync(kind, cx) {
    const root = layout(), panel = find(root, "panel");
    if (panel && !panel.hidden && find(root, "panel-body")?.content?.mod === "ac-workspace") {
      run(`ac-workspace.git-${kind}`);
      return;
    }
    if (this.gitSyncing) return;
    const space = spaces().find((s) => s.active), f = focused();
    const picked = space?.id ? shared("ac-workspace.picked")?.[space.id] : null;
    const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    const on = picked?.cwd ? (picked.on ?? null) : (f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null);
    const cwd = picked?.cwd || pane?.cwd || f?.cwd || space?.folder;
    if (!cwd) {
      notify({ title: "Not a git repository", body: "Focus a terminal in a repository first.", level: "warning", timeout: 3000 });
      return;
    }
    this.gitSyncing = true;
    cx.spawn(async () => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (top.code !== 0 || !top.stdout?.trim()) {
          notify({ title: "Not a git repository", body: cwd, level: "warning", timeout: 3000 });
          return;
        }
        const repo = top.stdout.trim();
        const br = await exec("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd: repo, on });
        if (br.code !== 0 || !br.stdout?.trim()) {
          notify({ title: "Detached HEAD", body: "Checkout a branch before pulling or pushing.", level: "warning", timeout: 3500 });
          return;
        }
        const branch = br.stdout.trim();
        if (kind === "pull") {
          const up = await exec("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { cwd: repo, on });
          if (up.code !== 0 || !up.stdout?.trim()) {
            notify({ title: "No upstream branch", body: `Branch ${branch} has no upstream configured.`, level: "warning", timeout: 3500 });
            return;
          }
          const upstream = up.stdout.trim();
          const res = await exec("git", ["pull", "--ff-only", "--quiet"], { cwd: repo, on });
          if (res.code === 0) {
            setShared("git-graph.changed", Date.now());
            notify({ title: `Pulled ${upstream}`, level: "success", timeout: 3000 });
          } else {
            notify({ title: "Git pull failed", body: (res.stderr || res.stdout || "Pull failed").trim(), level: "error" });
          }
          return;
        }
        const rem = await exec("git", ["remote"], { cwd: repo, on });
        const remotes = (rem.stdout ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        if (!remotes.length) {
          notify({ title: "No remote configured", body: "Add a remote before pushing.", level: "warning", timeout: 3500 });
          return;
        }
        const up = await exec("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { cwd: repo, on });
        const hasUpstream = up.code === 0;
        const remote = remotes.includes("origin") ? "origin" : remotes[0];
        const args = hasUpstream ? ["push"] : ["push", "--set-upstream", remote, branch];
        const res = await exec("git", args, { cwd: repo, on });
        if (res.code === 0) {
          setShared("git-graph.changed", Date.now());
          notify({ title: hasUpstream ? `Pushed ${branch}` : `Pushed ${branch} to ${remote}`, level: "success", timeout: 3000 });
        } else {
          notify({ title: "Git push failed", body: (res.stderr || res.stdout || "Push failed").trim(), level: "error" });
        }
      } catch (e) {
        notify({ title: "Git didn't run", body: String(e?.message ?? e), level: "error" });
      } finally {
        this.gitSyncing = false;
      }
    });
  }

  // One tab per wheel notch. A touchpad or smooth-scrolling mouse sends many
  // small events per gesture: a short swipe or one smoothed notch (about
  // 25 px) switches one tab, a longer swipe keeps going a tab per 60 px, at
  // most one every 100 ms so each shows.
  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe, now = Date.now();
    // Phases often arrive only as moves (a macOS touchpad included): a pause
    // or a turn starts a new gesture.
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps++;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  // One space's saved panel: `{ open, width }`. A boolean is the older shape, saved before
  // the width was kept; it still says whether the panel was open, just not how wide.
  read(id) {
    const v = this.panels[id];
    if (typeof v === "boolean") return { open: v, width: null };
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const width = Number(v.width);
    return { open: Boolean(v.open), width: width > 0 ? Math.round(width) : null };
  }

  write(id, { open, width }) {
    this.panels[id] = width > 0 ? { open, width: Math.round(width) } : { open };
    try { localStorage.setItem("panels", JSON.stringify(this.panels)); } catch { /* not fatal */ }
  }

  // The panel is remembered per space, open or not and at the width it was dragged to:
  // entering a space puts its choice back, and leaving one records what it looks like now.
  syncPanel(space, panel) {
    if (!space || !panel) return;
    const open = !panel.hidden, width = widthOf(panel);
    if (space.id !== this.space) {
      const first = this.space === undefined;
      const restoring = this.pending;
      // The space being left keeps the width it shows right now, before the layout is resized
      // for the next one. A session's first space has not been left yet, and a space whose own
      // restore has not landed still shows another space's width: neither is a choice.
      if (!first && !restoring) this.write(this.space, { open, width });
      this.space = space.id; this.pending = null;
      const saved = this.read(space.id);
      // A space that has been here before puts back its own choice. (Herdr's layout state
      // usually already holds it, since it is that space's last drag; a restore that matches
      // runs nothing.) A space never seen here keeps the layout it is entered with.
      if (saved) {
        const want = saved.open, px = saved.width;
        const moveWidth = px !== null && px !== width;
        if (want !== open || moveWidth) {
          // Until the restore lands the layout still shows the space we came from, so what
          // it holds is not this space's choice.
          this.pending = { want, width: px, until: Date.now() + 1500 };
          if (moveWidth) run("layout.resize", { id: "panel", px });
          if (want !== open) run(want ? "layout.show" : "layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      const moved = this.pending.width === null || this.pending.width === width;
      if ((this.pending.want !== open || !moved) && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    const saved = this.read(space.id);
    if (saved && saved.open === open && saved.width === width) return;
    this.write(space.id, { open, width });
  }

  render() {
    const t = theme();
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const item = (c, i) => {
      const lead = panes().find(p => p.tab === c.id && p.program?.agent) ?? panes().find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= active, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(active); cx.notify(); }))
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) run("tab.move", { id: shown[from].id, index: space.tabs.findIndex(x => x.id === c.id) + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(program?.icon), el => el.child(program.tint ? svg(program.icon).size(14).text_color(t.muted) : image(program.icon).size(14)))
        .child(div().max_w(170).truncate().child(c.zoomed ? `${name} Z` : name))
        .when(c.status === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(c.status === "blocked" || c.status === "done", el => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active, el => el.child(div().id(`close-${c.id}`).text_color(t.dim).on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
    };
    const root = layout(), sidebar = find(root, "sidebar"), w = window();
    // Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(10, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0))
      : 10;
    const panel = find(root, "panel");
    // Each space comes back with the panel as it left it (open or not). Which page it showed is
    // the workspace's own business now: it keeps its view and tabs itself.
    this.syncPanel(space, panel);
    // The tab bar's view buttons speak to the workspace: it is one panel mod (ac-workspace)
    // with a view each, so a press shows the panel and tells it which view. Which one it shows
    // now is its own report (it publishes `ac-workspace.view`).
    const showing = shared("ac-workspace.view");
    const panelButton = (view, label, icon) => {
      const on = panel && !panel.hidden && showing === view;
      return h_flex().id(`panel-${view}`).h(26).px(8).gap(5).flex_none().items_center().rounded(6)
        .text_size(12).bg(on ? t.selected : t.chrome).text_color(on ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click((_e, cx) => this.toggleView(view, cx)).child(svg(icon).size(14)).child(label);
    };
    return h_flex().size_full().min_w(0).px(10).pl(lightsPadding).gap(3).items_center().bg(t.chrome).border_b(1).border_color(t.border)
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel(e => this.wheel(e))
      .child(h_flex().id("tab-scroll").flex_1().min_w(0).h_full().items_center().gap(3).overflow_x_scrollbar().track_scroll(this.scroll)
        .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } })
        .children(shown.map(item)))
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      // The workspace's views. Icons only: the panel already names the one it shows, and
      // three words here would crowd the tabs off the bar.
      .when(find(root, "panel-body")?.content?.mod === "ac-workspace", el => el
        .child(h_flex().h(26).px(6).gap(2).flex_none().items_center().rounded(6).bg(t.chrome)
          .child(panelButton("files", "", "mods/ac-workspace/icons/folder.svg"))
          .child(panelButton("changes", "", "mods/ac-workspace/icons/commit.svg"))
          .child(panelButton("search", "", "mods/ac-workspace/icons/search.svg"))
          .when(shared("ac-workspace.services") === true,
            el => el.child(panelButton("services", "", "mods/ac-workspace/icons/play.svg")))))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/ac-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/ac-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/ac-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
