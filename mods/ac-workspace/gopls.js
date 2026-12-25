import { exec, appHome, checking } from "herdr";

const BRIDGE_URL = "http://127.0.0.1:47391";
const BRIDGE_VERSION = 4;

export const isGoPath = (path) => /\.go$/i.test(String(path ?? ""));

export function offsetToLineCol(text, offset) {
  const s = String(text ?? "");
  const target = Math.max(0, Math.min(offset ?? 0, s.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < target; i++) {
    if (s.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: target - lineStart };
}

export function lineColToOffset(text, line1, col1 = 1, endLine1 = line1, endCol1 = col1) {
  const s = String(text ?? "");
  const lines = s.split("\n");
  const clampLine = (n) => Math.max(1, Math.min(n || 1, lines.length));
  const l1 = clampLine(line1);
  const l2 = clampLine(endLine1 || l1);
  let startLineOff = 0;
  for (let i = 1; i < l1; i++) startLineOff += lines[i - 1].length + 1;
  let endLineOff = startLineOff;
  if (l2 !== l1) {
    endLineOff = 0;
    for (let i = 1; i < l2; i++) endLineOff += lines[i - 1].length + 1;
  }
  const c1 = Math.max(0, Math.min((col1 || 1) - 1, lines[l1 - 1].length));
  const c2 = Math.max(0, Math.min((endCol1 || col1 || 1) - 1, lines[l2 - 1].length));
  const start = startLineOff + c1;
  const end = Math.max(start, endLineOff + c2);
  return { start, end };
}

let startingPromise = null;

async function httpJson(method, path, payload = null, timeoutSec = 25) {
  const args = ["-sS", "--noproxy", "*", "-m", String(timeoutSec)];
  if (method === "POST") {
    args.push("-X", "POST", "-H", "Content-Type: application/json");
    if (payload !== null) args.push("--data-raw", JSON.stringify(payload));
  }
  args.push(`${BRIDGE_URL}${path}`);
  const r = await exec("curl", args, { timeout: (timeoutSec + 2) * 1000 });
  if (r.code !== 0) {
    throw new Error((r.stderr || `curl exit ${r.code}`).trim());
  }
  return JSON.parse(r.stdout || "{}");
}

async function checkHealth() {
  try {
    const data = await httpJson("GET", "/health", null, 2);
    return data?.ok ? data : null;
  } catch {
    return null;
  }
}

export async function ensureGoplsBridge(cx = null) {
  const h = await checkHealth();
  if (h && h.version === BRIDGE_VERSION) return true;
  if (checking()) return false;
  if (startingPromise) return startingPromise;

  startingPromise = (async () => {
    try {
      if (h && h.version !== BRIDGE_VERSION) {
        await httpJson("POST", "/shutdown", {}, 2).catch(() => {});
        if (cx?.sleep) await cx.sleep(120);
        else await exec("sleep", ["0.12"]);
      }
      const script = `${appHome()}/mods/ac-workspace/gopls-bridge.mjs`;
      const cmd = `NODE_BIN="$(command -v node || echo /opt/homebrew/bin/node)"; nohup "$NODE_BIN" "${script}" >/tmp/herdr-gopls-bridge.log 2>&1 </dev/null &`;
      await exec("sh", ["-c", cmd], { timeout: 5000 });
      for (let i = 0; i < 20; i++) {
        if (cx?.sleep) await cx.sleep(100);
        else await exec("sleep", ["0.1"]);
        const next = await checkHealth();
        if (next && next.version === BRIDGE_VERSION) return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      startingPromise = null;
    }
  })();
  return startingPromise;
}

export async function warmupGopls(file, root, text = null, cx = null) {
  const up = await ensureGoplsBridge(cx);
  if (!up) return { ok: false, error: "gopls bridge unavailable" };
  try {
    const safeText = typeof text === "string" && text.length <= 65536 ? text : null;
    return await httpJson("POST", "/warmup", { file, root, text: safeText }, 30);
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

export async function goDefinition(file, root, line, character, text = null, cx = null) {
  const up = await ensureGoplsBridge(cx);
  if (!up) return { ok: false, error: "gopls bridge unavailable" };
  try {
    const safeText = typeof text === "string" && text.length <= 65536 ? text : null;
    return await httpJson("POST", "/definition", { file, root, line, character, text: safeText }, 25);
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

export async function goImplementation(file, root, line, character, text = null, cx = null) {
  const up = await ensureGoplsBridge(cx);
  if (!up) return { ok: false, error: "gopls bridge unavailable" };
  try {
    const safeText = typeof text === "string" && text.length <= 65536 ? text : null;
    return await httpJson("POST", "/implementation", { file, root, line, character, text: safeText }, 25);
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

export async function goReferences(file, root, line, character, text = null, cx = null, includeDeclaration = true) {
  const up = await ensureGoplsBridge(cx);
  if (!up) return { ok: false, error: "gopls bridge unavailable" };
  try {
    const safeText = typeof text === "string" && text.length <= 65536 ? text : null;
    return await httpJson("POST", "/references", { file, root, line, character, text: safeText, includeDeclaration }, 25);
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

export async function goHover(file, root, line, character, text = null, cx = null) {
  const up = await ensureGoplsBridge(cx);
  if (!up) return { ok: false, error: "gopls bridge unavailable" };
  try {
    const safeText = typeof text === "string" && text.length <= 65536 ? text : null;
    return await httpJson("POST", "/hover", { file, root, line, character, text: safeText }, 20);
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}
