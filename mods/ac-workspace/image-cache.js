// Image caching for file previews and image diffs. `gpui-kit`'s `image(path)` only reads
// paths relative to `appHome()`, so local and remote images are copied or extracted into
// `cache/ac-workspace/` with unique sequence-numbered names (busting GPUI's path cache on
// reload) and deleted when their tab closes.
import * as fs from "fs/promises";
import { Buffer } from "buffer";
import { exec, appHome, checking } from "herdr";
import { nameOf } from "./tree.js";

export const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"]);
export const CACHE_DIR = "cache/ac-workspace";
export const REMOTE_IMAGE_MAX = 2 * 1024 * 1024;

let seq = 0;

export const extOf = (path) => String(path ?? "").split(".").pop()?.toLowerCase() ?? "";
export const isImagePath = (path) => IMAGE_EXTS.has(extOf(path));

function nextCacheRel(filePath) {
  seq += 1;
  const safe = (nameOf(filePath) || "image").replace(/[^\w.-]/g, "_");
  return `${CACHE_DIR}/${Date.now()}-${seq}-${safe}`;
}

export async function clearImageCache() {
  if (checking()) return;
  await fs.rm(`${appHome()}/${CACHE_DIR}`, { recursive: true, force: true }).catch(() => null);
}

export function uncacheImage(relPath) {
  if (!relPath) return;
  fs.unlink(`${appHome()}/${relPath}`).catch(() => null);
}

export function uncacheTabImages(tab) {
  if (!tab) return;
  if (tab.image) {
    uncacheImage(tab.image);
    tab.image = null;
  }
  if (tab.imageDiff) {
    uncacheImage(tab.imageDiff.before?.path);
    uncacheImage(tab.imageDiff.after?.path);
    tab.imageDiff = null;
  }
}

async function ensureCacheDir() {
  await fs.mkdir(`${appHome()}/${CACHE_DIR}`, { recursive: true }).catch(() => null);
}

/** Copy a local or remote image file into `cache/ac-workspace/` and return `{ path }` or `{ error }`. */
export async function cacheDiskImage(absPath, { on = null } = {}) {
  const rel = nextCacheRel(absPath);
  const dest = `${appHome()}/${rel}`;
  await ensureCacheDir();
  if (on) {
    const probe = await exec("sh", ["-c", 'wc -c < "$1"', "probe", absPath], { on });
    if (probe.code !== 0) return { error: "This image can't be read." };
    const bytes = Number(probe.stdout.trim());
    if (bytes > REMOTE_IMAGE_MAX) {
      return { error: `This image is larger than 2 MB, too large to bring over from ${on}.` };
    }
    const r = await exec("sh", ["-c", 'base64 < "$1"', "image", absPath], { on, timeout: 60000 });
    if (r.code !== 0) return { error: "This image can't be read." };
    await fs.writeFile(dest, Buffer.from(r.stdout.replace(/\s+/g, ""), "base64"));
    return { path: rel };
  }
  const r = await exec("cp", [absPath, dest]);
  if (r.code !== 0) return { error: "This image can't be read." };
  return { path: rel };
}

/** Extract a git object (`revSpec`, e.g. `HEAD:a.png` or `:0:a.png`) into `cache/ac-workspace/`. */
export async function cacheGitImage(root, on, revSpec, filePath) {
  const probe = await exec("git", ["-C", root, "cat-file", "-s", revSpec], { on });
  if (probe.code !== 0) return null;
  const bytes = Number(probe.stdout.trim());
  if (on && bytes > REMOTE_IMAGE_MAX) {
    return { error: `This image is larger than 2 MB, too large to bring over from ${on}.` };
  }
  const rel = nextCacheRel(filePath);
  const dest = `${appHome()}/${rel}`;
  await ensureCacheDir();
  if (on) {
    const r = await exec("sh", ["-c", 'git -C "$1" show "$2" | base64', "gitimg", root, revSpec], { on, timeout: 60000 });
    if (r.code !== 0) return { error: "This image can't be read." };
    await fs.writeFile(dest, Buffer.from(r.stdout.replace(/\s+/g, ""), "base64"));
    return { path: rel };
  }
  const r = await exec("sh", ["-c", 'git -C "$1" show "$2" > "$3"', "gitimg", root, revSpec, dest]);
  if (r.code !== 0) {
    uncacheImage(rel);
    return { error: "This image can't be read." };
  }
  return { path: rel };
}

/** Determine the before/after image sources for a diff tab. */
export function diffImageSpecs(tab) {
  const path = tab.path;
  const oldPath = tab.file?.from || path;
  const st = tab.file?.status ?? tab.status ?? "M";
  if (tab.commit) {
    const hasParent = Array.isArray(tab.commit.parents) && tab.commit.parents.length > 0;
    const before = hasParent && st !== "A" ? { kind: "git", rev: `${tab.commit.parents[0]}:${oldPath}`, path: oldPath } : null;
    const after = st !== "D" ? { kind: "git", rev: `${tab.commit.hash}:${path}`, path } : null;
    return { before, after };
  }
  const f = tab.file ?? {};
  if (tab.side === "index") {
    const added = Boolean(f.fresh) || f.indexStatus === "A" || (!tab.hasHead && st === "A");
    const deleted = f.indexStatus === "D" || (st === "D" && !f.indexStatus);
    const before = tab.hasHead && !added ? { kind: "git", rev: `HEAD:${oldPath}`, path: oldPath } : null;
    const after = !deleted ? { kind: "git", rev: `:0:${path}`, path } : null;
    return { before, after };
  }
  if (tab.side === "worktree") {
    const added = Boolean(f.fresh) || f.worktreeStatus === "A" || (st === "A" && !f.indexStatus);
    const deleted = f.worktreeStatus === "D" || (st === "D" && !f.worktreeStatus);
    const before = !added ? { kind: "git", rev: `:0:${oldPath}`, path: oldPath } : null;
    const after = !deleted ? { kind: "disk", absPath: `${tab.root}/${path}`, path } : null;
    return { before, after };
  }
  const added = Boolean(f.fresh) || st === "A";
  const deleted = st === "D";
  const before = tab.hasHead && !added ? { kind: "git", rev: `HEAD:${oldPath}`, path: oldPath } : null;
  const after = !deleted ? { kind: "disk", absPath: `${tab.root}/${path}`, path } : null;
  return { before, after };
}

export async function loadDiffImages(tab) {
  const specs = diffImageSpecs(tab);
  const loadSide = (spec) => {
    if (!spec) return Promise.resolve(null);
    if (spec.kind === "git") return cacheGitImage(tab.root, tab.on ?? null, spec.rev, spec.path);
    return cacheDiskImage(spec.absPath, { on: tab.on ?? null });
  };
  const [before, after] = await Promise.all([loadSide(specs.before), loadSide(specs.after)]);
  return { before, after };
}
