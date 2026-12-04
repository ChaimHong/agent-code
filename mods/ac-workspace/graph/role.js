import { View } from "gpui-kit";
import { props } from "herdr";
import { Graph } from "./graph.js";
import { Menu } from "./menu.js";
import { Dialog } from "./dialog.js";
import { Update } from "./update.js";
import { Settings } from "./settings.js";
import { CommitHover } from "./hover.js";

// The graph's own parts, reached as overlays of this mod (its menus, dialogs, the
// update window and its settings), opened with props { role }. The history itself is
// drawn inside the workspace (main.js), not through this.
export default class GraphRole extends View {
  init(_props, cx) {
    const role = props()?.role;
    this.part = role === "menu" ? new Menu() : role === "dialog" ? new Dialog() : role === "update" ? new Update() : role === "settings" ? new Settings() : role === "hover" ? new CommitHover() : new Graph();
    this.part.init(cx);
  }

  render(cx) { return this.part.render(cx); }
}
