import { exec, notify, shared, setShared, openOverlay, run } from "herdr";
import { dialogFor, dialogHeight, doneText, defaultRemote } from "./gitgraph.js";
import { executeAction } from "./execute.js";
import { quietPush, rememberQuietPush } from "./push-prefs.js";
import { graphHooks } from "./graph.js";

// Runs an action's git commands in order, stopping at the first failure. Every
// graph copy refreshes after, whether or not its folder watch saw the change.
export async function perform(action, values, ctx, { toast = true } = {}) {
  try {
    const result = await executeAction(action, values, ctx, exec);
    if (!result.ok) {
      if (toast) notify({ title: "Couldn't do that", body: result.message, level: "error" });
      return result;
    }
    notify({ title: doneText(action, values), level: "success", timeout: 3000 });
    // A Manygit row that failed in Fetch all reads as fetched again.
    if (action.type === "fetch") setShared("git-graph.fetched", { root: ctx.root, at: Date.now() });
    return { ok: true };
  } catch (e) {
    const message = String(e?.message ?? e);
    if (toast) notify({ title: "Git didn't run", body: message, level: "error" });
    return { ok: false, message };
  } finally {
    setShared("git-graph.changed", Date.now());
  }
}

// Pulls run at once: they are fast-forward-only and non-destructive, so there is
// nothing to confirm. A Push skips its dialog once that repository has been
// marked "don't ask again"; its values then come from silentValues so the caller
// uses the same remote and upstream choice the dialog would have preselected.
export function openDialog(action, ctx) {
  if (action.type === "pull") return false;
  if (action.type === "push" && quietPush(shared("git-graph.push-quiet"), ctx)) return false;
  const spec = dialogFor(action, ctx);
  if (!spec) return false;
  openOverlay({ mod: "ac-workspace", kind: "dialog", width: 420, height: dialogHeight(spec), props: { role: "dialog", action, ctx } });
  return true;
}

// Values for an action that ran without a dialog: a silent Push uses the remote
// the dialog preselects and still sets upstream, as it did when confirmed there.
export function silentValues(action, ctx) {
  if (action.type === "push") return { remote: defaultRemote(ctx), upstream: true };
  return {};
}

// Called by the dialog on a confirmed push, before closing it.
export function rememberPushChoice(ctx, values) {
  if (!values?.quiet) return;
  setShared("git-graph.push-quiet", rememberQuietPush(shared("git-graph.push-quiet"), ctx, true));
}

// "Show in Changes panel": the workspace opens its Source control view. Without a
// workspace (this graph drawn on its own) the layout's own stack is selected.
export function showChanges() {
  if (graphHooks.showChanges) return graphHooks.showChanges();
  run("layout.select", { stack: "panel-body", child: "changes" });
  run("layout.show", { id: "panel" });
}
