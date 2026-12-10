// "Don't ask again" for Push, kept per repository. `setShared` persists this for
// every mod and every Herdr client; a stored copy is untrusted, so only real
// booleans count. A remote-space repository is keyed by its machine as well:
// two machines can have the same path without sharing a preference.

const KEY = "git-graph.push-quiet";

// Shared snapshots are plain JSON; a malformed one is treated as no choice.
export function quietPushes(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

const repoKey = (ctx) => {
  const root = typeof ctx?.root === "string" ? ctx.root : "";
  if (!root) return null;
  return ctx.on ? `${ctx.on}/${root}` : root;
};

export function quietPush(value, ctx) {
  const key = repoKey(ctx);
  return key ? quietPushes(value)[key] === true : false;
}

export function rememberQuietPush(value, ctx, quiet) {
  const key = repoKey(ctx);
  if (!key) return value;
  const next = { ...quietPushes(value) };
  if (quiet) next[key] = true;
  else delete next[key];
  return next;
}
