import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { spaces, panes, run, openOverlay, closeOverlay, props, theme, window, shared, layout, settings, nextCommand, checking } from "herdr";
import { readPins, pinsOf, writePins, barOrder } from "./pins.js";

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
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

export default class Tabs extends View {
  init(_props, cx) {
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    // Whether a space had the panel open, so switching spaces puts it back that way. Which
    // page it showed is ac-workspace's own (it keeps its view and tabs itself).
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
        // ⌘⇧X: pin or unpin the shown tab without opening the tab menu.
        else if (command === "pin") this.togglePin(undefined, cx);
        else if (command.startsWith("pin:")) this.togglePin(command.slice(4), cx);
        // ⌘W in this layout comes here (keys.json), so a pinned tab can stay put.
        else if (command === "close") this.closeActive();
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

  revealActive(cx) {
    const root = layout(), panel = find(root, "panel");
    if (!panel) return;
    run("layout.show", { id: "panel" });
    run("ac-workspace.reveal-active", {});
  }

  // ⌘W in this layout comes here (keys.json). A pinned tab is left alone by it: that
  // is the point of pinning (VS Code's pinned tabs are the ones you keep around).
  // Unpin with ⌘⇧X, or use the tab menu's Close, which closes either kind.
  closeActive() {
    const space = spaces().find(p => p.active);
    const tab = space?.tabs.find(c => c.active);
    if (!space || !tab) return;
    if (!pinsOf(space.id).includes(tab.id)) run("tab.close", { id: tab.id });
  }

  // A tab pinned or unpinned: without an id, the shown one (⌘⇧X comes here).
  togglePin(id, cx) {
    const space = spaces().find(p => p.active);
    if (!space) return;
    const tab = id ? space.tabs.find(c => c.id === id) : space.tabs.find(c => c.active);
    if (tab) this.setPin(space, tab.id, !pinsOf(space.id).includes(tab.id));
    if (cx) cx.notify();
  }

  // Herdr has no pinned flag, so a pin is this bar's own: the bar shows pinned tabs
  // first, and the tab is moved to Herdr's first place too, so ⌘1..9 and tab.next
  // count the same order the bar draws.
  setPin(space, id, on) {
    const pins = pinsOf(space.id);
    if (on === pins.includes(id)) return;
    if (on) {
      writePins(space.id, [id, ...pins]);
      run("tab.move", { id, index: 1 });
      run("tab.select", { id });
    } else {
      writePins(space.id, pins.filter(p => p !== id));
    }
  }

  // A pinned tab that went away (closed, or its space closed it) stops being pinned, so a
  // name Herdr gives another tab later can't come back already pinned. Only once a space has
  // listed tabs: while it starts they aren't there yet and the pins must wait.
  prunePins(tabs, spaceId) {
    if (!tabs.length) return;
    const pins = pinsOf(spaceId), live = new Set(tabs.map(c => c.id));
    const kept = pins.filter(id => live.has(id));
    if (kept.length !== pins.length) writePins(spaceId, kept);
  }

  // A drag across the bar. Pinned tabs keep the front: dragging one reorders the pins,
  // and a pinned tab dropped among the rest stays pinned and first of them (VS Code's).
  dragTo(from, target) {
    const order = this.order ?? [], moved = order[from];
    if (!moved) return;
    if (moved.id === target.id) return run("tab.select", { id: moved.id });
    const space = spaces().find(p => p.active);
    if (!space) return;
    const pins = pinsOf(space.id);
    const isPin = (id) => pins.includes(id);
    if (isPin(moved.id)) {
      const next = pins.filter(p => p !== moved.id);
      if (!isPin(target.id)) {
        // Dropped past the last pin: it becomes the last pinned tab.
        next.push(moved.id);
      } else {
        // Before or after the tab it was dropped on, as the drag crossed it.
        const at = next.indexOf(target.id) + (from < order.indexOf(target) ? 1 : 0);
        next.splice(at, 0, moved.id);
      }
      writePins(space.id, next);
      return run("tab.select", { id: moved.id });
    }
    // The place among the unpinned tabs, then Herdr's own index after the pinned ones.
    const free = order.filter(c => !isPin(c.id)).map(c => c.id).filter(id => id !== moved.id);
    let at = free.indexOf(target.id);
    if (at < 0) at = isPin(target.id) ? 0 : free.length;
    else if (from < order.indexOf(target)) at += 1;
    free.splice(at, 0, moved.id);
    const want = [...order.filter(c => isPin(c.id)).map(c => c.id).filter(id => id !== moved.id), ...free];
    run("tab.move", { id: moved.id, index: want.indexOf(moved.id) + 1 });
    run("tab.select", { id: moved.id });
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

  // The panel is remembered per space, open or not: switching shows that space's choice (closed
  // if it never had one), and opening or closing it records it.
  syncPanel(space, panel) {
    if (!space || !panel) return;
    const open = !panel.hidden;
    if (space.id !== this.space) {
      const first = this.space === undefined;
      this.space = space.id; this.pending = null;
      if (!(first && !(space.id in this.panels))) {
        const want = Boolean(this.panels[space.id]);
        if (want !== open) {
          this.pending = { want, until: Date.now() + 1000 };
          run(want ? "layout.show" : "layout.hide", { id: "panel" });
          return;
        }
      }
    }
    // Until the restore lands (or something else won), the old state isn't a choice.
    if (this.pending) {
      if (this.pending.want !== open && Date.now() < this.pending.until) return;
      this.pending = null;
    }
    if (this.panels[space.id] === open) return;
    this.panels[space.id] = open;
    localStorage.setItem("panels", JSON.stringify(this.panels));
  }

  // The tab bar's own tab menu (a second copy of this mod as a popup): pinning is this
  // bar's, so its menu lists its items next to Herdr's Rename / New tab / Close.
  tabMenu(t, cx) {
    const { id, space: spaceId } = props().tabMenu;
    const on = pinsOf(spaceId).includes(id);
    const items = [
      { id: "pin", label: on ? "Unpin Tab" : "Pin Tab", icon: on ? "pin-off" : "pin", run: () => this.togglePin(id, cx) },
      { id: "rename", label: "Rename", icon: "square-pen", run: () => run("tab.rename", { id }) },
      { id: "new", label: "New Tab", icon: "plus", run: () => run("tab.new", { space: spaceId }) },
      { id: "close", label: "Close", icon: "x", run: () => run("tab.close", { id }) },
    ];
    return v_flex().w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .children(items.map((it) => v_flex()
        .when(it.id === "close", el => el.child(div().mx(7).my(4).h(1).bg(t.border)))
        .child(h_flex().id(`tm-${it.id}`).h(31).px(8).gap(9).rounded(7).items_center().text_color(t.foreground)
          .hover(el => el.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(() => { closeOverlay(props().overlay); it.run(); })
          .child(svg(`mods/workspace-chrome/${it.icon}.svg`).size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().child(it.label))))
      );
  }

  render() {
    const t = theme();
    if (props()?.tabMenu) return this.tabMenu(t);
    const space = spaces().find(p => p.active);
    const shown = space?.tabs ?? [];
    // Pinned tabs first, in the order they were pinned; the rest after them. `active`
    // stays the index in Herdr's own order: ⌘1..9 and tab.next still count that way.
    if (space) this.prunePins(shown, space.id);
    const pins = space ? pinsOf(space.id).filter(p => shown.some(c => c.id === p)) : [];
    const order = space ? barOrder(shown, pins) : shown;
    this.order = order;
    const active = shown.findIndex(tab => tab.active);
    const selected = shown[active]?.id;
    const at = order.findIndex(tab => tab.active);
    if (selected !== this.selected) {
      this.selected = selected;
      if (at >= 0) this.scroll.scroll_to_item(at);
    }
    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, label, action) => div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", stop).on_click(action).child(label);
    const pinned = (c) => pins.includes(c.id);
    const item = (c, i) => {
      const lead = panes().find(p => p.tab === c.id && p.program?.agent) ?? panes().find(p => p.tab === c.id);
      const program = lead?.program;
      const name = label(c, lead);
      const isPinned = pinned(c);
      return h_flex().id(`tab-${c.id}`).h(29).px(10).gap(7).rounded(7).items_center().flex_none().text_size(12.8)
        // A rename or status dot on this or an earlier tab can push the active one out.
        .when(i <= at, el => el.on_size_change((_size, cx) => { this.scroll.scroll_to_item(at); cx.notify(); }))
        .border(1).border_color(c.active ? t.border : t.chrome).bg(c.active ? t.raised : t.chrome).text_color(c.active ? t.foreground : t.muted)
        .hover(s => s.bg(t.hover))
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = i; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed; this.pressed = null;
          if (from !== null && from !== i) this.dragTo(from, c);
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "ac-tabs", kind: "popup", width: 200, height: isPinned ? 168 : 132, props: { tabMenu: { id: c.id, space: space.id } } }); })
        .when(isPinned, el => el.child(svg("mods/ac-tabs/pin.svg").size(11).flex_none().text_color(t.accent)))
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
        .on_size_change((_size, cx) => { if (at >= 0) { this.scroll.scroll_to_item(at); cx.notify(); } })
        .children(order.flatMap((c, i) => {
          const el = item(c, i);
          // VS Code's line between the pinned tabs and the rest, when there are both.
          const afterPins = pins.includes(c.id) && !pins.includes(order[i + 1]?.id ?? "");
          return afterPins ? [el, div().id("pins-divider").w(1).h(16).flex_none().mx(3).bg(t.border)] : [el];
        })))
      .child(button("tab-new", "+", () => openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 })))
      // The workspace's three views. Icons only: the panel already names the one it shows, and
      // three words here would crowd the tabs off the bar.
      .when(find(root, "panel-body")?.content?.mod === "ac-workspace", el => el
        .child(h_flex().h(26).px(6).gap(2).flex_none().items_center().rounded(6).bg(t.chrome)
          .child(panelButton("files", "", "mods/ac-workspace/icons/folder.svg"))
          .child(panelButton("changes", "", "mods/ac-workspace/icons/commit.svg"))
          .child(panelButton("search", "", "mods/ac-workspace/icons/search.svg"))))
      .when(w?.buttons, el => el.child(button("minimize", w.platform === "windows" ? svg("mods/ac-tabs/win-min.svg").size(16) : "−", () => run("window.minimize")))
        .child(button("maximize", w.platform === "windows" ? svg(`mods/ac-tabs/${w.maximized ? "win-restore" : "win-max"}.svg`).size(16) : "□", () => run("window.maximize")))
        .child(button("close-window", w.platform === "windows" ? svg("mods/ac-tabs/win-close.svg").size(16) : svg("mods/pane/close.svg").size(13), () => run("window.close"))));
  }
}
