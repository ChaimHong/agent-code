import { exec, notify, shared, setShared, openOverlay, run } from "herdr";
import { dialogFor, dialogHeight, doneText, defaultRemote, isNonFastForwardError } from "./gitgraph.js";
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
// nothing to confirm. When a pull cannot fast-forward, performInteractive falls back
// to the pullDiverged dialog. A Push skips its dialog once that repository has been
// marked "don't ask again"; its values then come from silentValues so the caller
// uses the same remote and upstream choice the dialog would have preselected.
export function openDialog(action, ctx, { initialError = null, forceOpen = false } = {}) {
  if (!forceOpen && action.type === "pull") return false;
  if (!forceOpen && action.type === "push" && quietPush(shared("git-graph.push-quiet"), ctx)) return false;
  const spec = dialogFor(action, ctx);
  if (!spec) return false;
  const extra = action.type === "push" ? 130 : initialError ? 80 : 0;
  const height = dialogHeight(spec) + extra;
  openOverlay({
    mod: "ac-workspace",
    kind: "dialog",
    width: 440,
    height,
    props: { role: "dialog", action, ctx, ...(initialError ? { initialError } : {}) },
  });
  return true;
}

// Values for an action that ran without a dialog: a silent Push uses the remote
// the dialog preselects and sets upstream only when none is configured yet.
export function silentValues(action, ctx) {
  if (action.type === "push") return { remote: defaultRemote(ctx), upstream: !ctx.upstream };
  return {};
}

// Runs a dialogless action (such as fast-forward Pull or quiet Push) and opens
// a recovery dialog when Git rejects it as non-fast-forward.
export async function performInteractive(action, values, ctx) {
  const result = await perform(action, values, ctx, { toast: false });
  if (result.ok) return result;
  if (action.type === "pull" && isNonFastForwardError(result.message)) {
    openDialog({ type: "pullDiverged", upstream: action.upstream, reason: "Local branch and remote have diverged and cannot fast-forward." }, ctx, { forceOpen: true });
    return result;
  }
  if (action.type === "push" && isNonFastForwardError(result.message)) {
    openDialog(action, ctx, { initialError: result.message, forceOpen: true });
    return result;
  }
  notify({ title: "Couldn't do that", body: result.message, level: "error" });
  return result;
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
