#!/usr/bin/env node
// Local pre-warmed gopls LSP bridge for Herdr (ac-workspace).
// Maintains one warm `gopls` process per (workspaceRoot, gvmGoVersion) and exposes
// a lightweight HTTP JSON API on 127.0.0.1:47391.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";

const HOST = "127.0.0.1";
const PORT = Number(process.env.HERDR_GOPLS_BRIDGE_PORT || 47391);
const HOME = os.homedir();
const GVM_ROOT = process.env.GVM_ROOT || path.join(HOME, ".gvm");
const MAX_SERVERS = 6;
const BRIDGE_VERSION = 4;

function parseSemver(raw) {
  const s = String(raw || "").trim().replace(/^go/, "");
  const m = s.match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: m[3] !== undefined ? Number(m[3]) : null,
    raw: `go${m[1]}.${m[2]}${m[3] !== undefined ? "." + m[3] : ""}`,
  };
}

function cmpSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return (a.patch ?? 0) - (b.patch ?? 0);
}

function listGvmGoVersions() {
  const gosDir = path.join(GVM_ROOT, "gos");
  try {
    return fs.readdirSync(gosDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^go\d+\.\d+/.test(d.name))
      .map((d) => ({ name: d.name, ver: parseSemver(d.name), dir: path.join(gosDir, d.name) }))
      .filter((x) => x.ver !== null)
      .sort((a, b) => cmpSemver(a.ver, b.ver));
  } catch {
    return [];
  }
}

function readGvmDefaultVersion() {
  try {
    const text = fs.readFileSync(path.join(GVM_ROOT, "environments", "default"), "utf8");
    const m = text.match(/gvm_go_name="([^"]+)"/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function parseGoDirective(filePath) {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    const m = text.match(/^\s*go\s+(\d+\.\d+(?:\.\d+)?)\b/m);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function parseVersionFile(filePath) {
  try {
    const text = fs.readFileSync(filePath, "utf8").trim();
    const m = text.match(/(?:go)?(\d+\.\d+(?:\.\d+)?)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function isExecutable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function findGoplsBinary(goVersionName) {
  if (goVersionName) {
    const globalBin = path.join(GVM_ROOT, "pkgsets", goVersionName, "global", "bin", "gopls");
    if (isExecutable(globalBin)) return { path: globalBin, source: `gvm:${goVersionName}` };
    const pkgsetsDir = path.join(GVM_ROOT, "pkgsets", goVersionName);
    try {
      for (const entry of fs.readdirSync(pkgsetsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = path.join(pkgsetsDir, entry.name, "bin", "gopls");
        if (isExecutable(candidate)) return { path: candidate, source: `gvm:${goVersionName}/${entry.name}` };
      }
    } catch { /* ignore */ }
  }
  const fallbacks = [
    process.env.GOPLS_BIN,
    path.join(HOME, "goproj", "bin", "gopls"),
    path.join(HOME, "go", "bin", "gopls"),
    "/opt/homebrew/bin/gopls",
    "/usr/local/bin/gopls",
  ].filter(Boolean);
  for (const p of fallbacks) {
    if (isExecutable(p)) return { path: p, source: "fallback" };
  }
  return { path: "gopls", source: "PATH" };
}

function resolveGoToolchain(filePath, fallbackRoot) {
  let dir = filePath ? path.dirname(path.resolve(filePath)) : path.resolve(fallbackRoot || HOME);
  let goWorkDir = null;
  let goModDir = null;
  let requested = null;
  let requestedFrom = null;

  for (let i = 0; i < 30; i++) {
    if (!goWorkDir) {
      const workFile = path.join(dir, "go.work");
      if (fs.existsSync(workFile)) {
        goWorkDir = dir;
        const v = parseGoDirective(workFile);
        if (v && !requested) { requested = v; requestedFrom = "go.work"; }
      }
    }
    if (!goModDir) {
      const modFile = path.join(dir, "go.mod");
      if (fs.existsSync(modFile)) {
        goModDir = dir;
        const v = parseGoDirective(modFile);
        if (v && !requested) { requested = v; requestedFrom = "go.mod"; }
      }
    }
    for (const vf of [".go-version", ".gvmrc"]) {
      const p = path.join(dir, vf);
      if (fs.existsSync(p)) {
        const v = parseVersionFile(p);
        if (v) { requested = v; requestedFrom = vf; }
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const workspaceRoot = goWorkDir || goModDir || (fallbackRoot ? path.resolve(fallbackRoot) : path.dirname(path.resolve(filePath || HOME)));
  const installed = listGvmGoVersions();
  const defaultName = readGvmDefaultVersion();

  let chosen = null;
  if (requested && installed.length) {
    const req = parseSemver(requested);
    if (req) {
      // 1. Exact major.minor.patch match
      if (req.patch !== null) {
        chosen = installed.find((g) => g.ver.major === req.major && g.ver.minor === req.minor && g.ver.patch === req.patch) || null;
      }
      // 2. Highest patch for matching major.minor
      if (!chosen) {
        const sameMinor = installed.filter((g) => g.ver.major === req.major && g.ver.minor === req.minor);
        if (sameMinor.length) chosen = sameMinor[sameMinor.length - 1];
      }
      // 3. Smallest installed >= requested
      if (!chosen) {
        chosen = installed.find((g) => cmpSemver(g.ver, req) >= 0) || null;
      }
    }
  }
  if (!chosen && defaultName) {
    chosen = installed.find((g) => g.name === defaultName) || null;
    if (chosen && !requestedFrom) requestedFrom = "gvm:default";
  }
  if (!chosen && installed.length) {
    chosen = installed[installed.length - 1];
    if (!requestedFrom) requestedFrom = "gvm:latest";
  }

  const goVersion = chosen ? chosen.name : null;
  const gopls = findGoplsBinary(goVersion);
  return {
    workspaceRoot,
    goVersion,
    goRoot: chosen ? chosen.dir : null,
    requested,
    requestedFrom: requestedFrom || "system",
    goplsPath: gopls.path,
    goplsSource: gopls.source,
  };
}

class GoplsClient {
  constructor(toolchain) {
    this.toolchain = toolchain;
    this.key = `${toolchain.workspaceRoot}::${toolchain.goVersion || "system"}`;
    this.nextId = 1;
    this.pending = new Map();
    this.docVersions = new Map();
    this.docTexts = new Map();
    this.buffer = Buffer.alloc(0);
    this.lastUsed = Date.now();
    this.closed = false;
    this.readyPromise = null;
    this.start();
  }

  start() {
    const env = { ...process.env };
    if (this.toolchain.goRoot) {
      env.GOROOT = this.toolchain.goRoot;
      const gvmGlobal = path.join(GVM_ROOT, "pkgsets", this.toolchain.goVersion, "global");
      if (fs.existsSync(gvmGlobal)) env.GOPATH = gvmGlobal;
      if (!env.GOMODCACHE) {
        const sharedModCache = path.join(HOME, "goproj", "pkg", "mod");
        if (fs.existsSync(sharedModCache)) env.GOMODCACHE = sharedModCache;
      }
      const pathParts = [
        path.join(gvmGlobal, "bin"),
        path.join(this.toolchain.goRoot, "bin"),
        env.PATH || "/usr/bin:/bin",
      ];
      env.PATH = pathParts.join(":");
    }

    this.proc = spawn(this.toolchain.goplsPath, ["-rpc.trace=false"], {
      cwd: this.toolchain.workspaceRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stdout.on("data", (chunk) => this.onData(chunk));
    this.proc.stderr.on("data", (chunk) => {
      // Keep stderr quiet unless needed for debugging.
      if (process.env.HERDR_GOPLS_DEBUG) process.stderr.write(`[${this.key}] ${chunk}`);
    });
    this.proc.on("exit", (code) => {
      this.closed = true;
      for (const [, p] of this.pending) {
        p.reject(new Error(`gopls exited (${code})`));
      }
      this.pending.clear();
      servers.delete(this.key);
    });
    this.proc.on("error", (err) => {
      this.closed = true;
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
      servers.delete(this.key);
    });
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const headerStr = this.buffer.subarray(0, headerEnd).toString("ascii");
      const m = headerStr.match(/Content-Length:\s*(\d+)/i);
      if (!m) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const len = Number(m[1]);
      const total = headerEnd + 4 + len;
      if (this.buffer.length < total) break;
      const body = this.buffer.subarray(headerEnd + 4, total).toString("utf8");
      this.buffer = this.buffer.subarray(total);
      try {
        this.handleMessage(JSON.parse(body));
      } catch { /* ignore malformed JSON */ }
    }
  }

  handleMessage(msg) {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || "LSP error"));
      else p.resolve(msg.result);
      return;
    }
    // Server-to-client request: reply null so gopls never stalls.
    if (msg.id !== undefined && msg.method) {
      let result = null;
      if (msg.method === "workspace/configuration" && Array.isArray(msg.params?.items)) {
        result = msg.params.items.map(() => ({}));
      }
      this.send({ jsonrpc: "2.0", id: msg.id, result });
    }
  }

  send(obj) {
    if (this.closed || !this.proc?.stdin?.writable) return;
    const json = JSON.stringify(obj);
    const bytes = Buffer.byteLength(json, "utf8");
    this.proc.stdin.write(`Content-Length: ${bytes}\r\n\r\n${json}`, "utf8");
  }

  request(method, params, timeoutMs = 20000) {
    this.lastUsed = Date.now();
    if (this.closed) return Promise.reject(new Error("gopls is closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`gopls timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method, params) {
    this.lastUsed = Date.now();
    this.send({ jsonrpc: "2.0", method, params });
  }

  async ensureReady() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = (async () => {
      const rootUri = pathToFileURL(this.toolchain.workspaceRoot).href;
      await this.request("initialize", {
        processId: process.pid,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: path.basename(this.toolchain.workspaceRoot) }],
        capabilities: {
          textDocument: {
            definition: { linkSupport: true },
            references: { dynamicRegistration: false },
            synchronization: { dynamicRegistration: false, didSave: true },
          },
          workspace: { workspaceFolders: true },
        },
      }, 30000);
      this.notify("initialized", {});
    })();
    return this.readyPromise;
  }

  syncDocument(filePath, textOverride = null) {
    const abs = path.resolve(filePath);
    const uri = pathToFileURL(abs).href;
    const text = typeof textOverride === "string" ? textOverride : fs.readFileSync(abs, "utf8");
    const prevVersion = this.docVersions.get(uri);
    if (prevVersion === undefined) {
      this.docVersions.set(uri, 1);
      this.docTexts.set(uri, text);
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: "go", version: 1, text },
      });
    } else if (this.docTexts.get(uri) !== text) {
      const nextVer = prevVersion + 1;
      this.docVersions.set(uri, nextVer);
      this.docTexts.set(uri, text);
      this.notify("textDocument/didChange", {
        textDocument: { uri, version: nextVer },
        contentChanges: [{ text }],
      });
    }
    return uri;
  }

  async definition(filePath, line, character, textOverride = null) {
    await this.ensureReady();
    const uri = this.syncDocument(filePath, textOverride);
    const res = await this.request("textDocument/definition", {
      textDocument: { uri },
      position: { line, character },
    });
    const list = !res ? [] : Array.isArray(res) ? res : [res];
    return list.map((item) => {
      const targetUri = item.targetUri || item.uri;
      const range = item.targetSelectionRange || item.targetRange || item.range;
      return {
        file: fileURLToPath(targetUri),
        line: (range?.start?.line ?? 0) + 1,
        col: (range?.start?.character ?? 0) + 1,
        endLine: (range?.end?.line ?? 0) + 1,
        endCol: (range?.end?.character ?? 0) + 1,
      };
    });
  }

  readLineSnippet(fileUri, filePath, line0) {
    let lines = this._snippetCache?.get(fileUri);
    if (!lines) {
      let text = this.docTexts.get(fileUri);
      if (text === undefined) {
        try { text = fs.readFileSync(filePath, "utf8"); } catch { text = ""; }
      }
      lines = text.split("\n");
      this._snippetCache?.set(fileUri, lines);
    }
    const raw = lines[line0] ?? "";
    return raw.length > 240 ? raw.slice(0, 240) + "…" : raw;
  }

  mapLocationsWithSnippets(list) {
    this._snippetCache = new Map();
    try {
      const mapped = list
        .filter((item) => item?.targetUri || item?.uri)
        .map((item) => {
          const targetUri = item.targetUri || item.uri;
          const range = item.targetSelectionRange || item.targetRange || item.range;
          const file = fileURLToPath(targetUri);
          const startLine = range?.start?.line ?? 0;
          const startCol = range?.start?.character ?? 0;
          const endLine = range?.end?.line ?? startLine;
          const endCol = range?.end?.character ?? startCol;
          return {
            file,
            line: startLine + 1,
            col: startCol + 1,
            endLine: endLine + 1,
            endCol: endCol + 1,
            text: this.readLineSnippet(targetUri, file, startLine),
          };
        });
      mapped.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.col - b.col);
      return mapped;
    } finally {
      this._snippetCache = null;
    }
  }

  async implementation(filePath, line, character, textOverride = null) {
    await this.ensureReady();
    const uri = this.syncDocument(filePath, textOverride);
    const res = await this.request("textDocument/implementation", {
      textDocument: { uri },
      position: { line, character },
    });
    const list = !res ? [] : Array.isArray(res) ? res : [res];
    return this.mapLocationsWithSnippets(list);
  }

  async references(filePath, line, character, textOverride = null, includeDeclaration = true) {
    await this.ensureReady();
    const uri = this.syncDocument(filePath, textOverride);
    const res = await this.request("textDocument/references", {
      textDocument: { uri },
      position: { line, character },
      context: { includeDeclaration },
    });
    const list = !res ? [] : Array.isArray(res) ? res : [];
    return this.mapLocationsWithSnippets(list);
  }

  async hover(filePath, line, character, textOverride = null) {
    await this.ensureReady();
    const uri = this.syncDocument(filePath, textOverride);
    const res = await this.request("textDocument/hover", {
      textDocument: { uri },
      position: { line, character },
    });
    if (!res || !res.contents) return { markdown: "", range: null };
    const norm = (c) => {
      if (!c) return "";
      if (typeof c === "string") return c;
      if (Array.isArray(c)) return c.map(norm).filter(Boolean).join("\n\n---\n\n");
      if (typeof c.value === "string") {
        return c.language ? `\`\`\`${c.language}\n${c.value}\n\`\`\`` : c.value;
      }
      return "";
    };
    const markdown = norm(res.contents).trim();
    return { markdown, range: res.range ?? null };
  }

  shutdown() {
    this.closed = true;
    try { this.proc?.kill("SIGTERM"); } catch { /* ignore */ }
  }
}

const servers = new Map();

function getServer(filePath, root) {
  const toolchain = resolveGoToolchain(filePath, root);
  const key = `${toolchain.workspaceRoot}::${toolchain.goVersion || "system"}`;
  let client = servers.get(key);
  if (client && !client.closed) {
    client.lastUsed = Date.now();
    return client;
  }
  if (servers.size >= MAX_SERVERS) {
    let oldestKey = null;
    let oldestTime = Infinity;
    for (const [k, s] of servers) {
      if (s.lastUsed < oldestTime) { oldestTime = s.lastUsed; oldestKey = k; }
    }
    if (oldestKey) {
      servers.get(oldestKey)?.shutdown();
      servers.delete(oldestKey);
    }
  }
  client = new GoplsClient(toolchain);
  servers.set(key, client);
  return client;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > 8 * 1024 * 1024) { reject(new Error("Body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

const httpServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        version: BRIDGE_VERSION,
        pid: process.pid,
        servers: [...servers.values()].map((s) => ({
          workspaceRoot: s.toolchain.workspaceRoot,
          goVersion: s.toolchain.goVersion,
          goplsPath: s.toolchain.goplsPath,
          goplsSource: s.toolchain.goplsSource,
          requested: s.toolchain.requested,
          requestedFrom: s.toolchain.requestedFrom,
          lastUsed: s.lastUsed,
        })),
      });
    }

    if (req.method === "POST" && url.pathname === "/warmup") {
      const body = await readJson(req);
      const client = getServer(body.file, body.root);
      await client.ensureReady();
      if (body.file && fs.existsSync(body.file)) {
        client.syncDocument(body.file, typeof body.text === "string" ? body.text : null);
      }
      return sendJson(res, 200, { ok: true, toolchain: client.toolchain });
    }

    if (req.method === "POST" && url.pathname === "/definition") {
      const body = await readJson(req);
      if (!body.file || typeof body.line !== "number" || typeof body.character !== "number") {
        return sendJson(res, 400, { ok: false, error: "file, line, character required" });
      }
      const client = getServer(body.file, body.root);
      const locations = await client.definition(
        body.file,
        body.line,
        body.character,
        typeof body.text === "string" ? body.text : null,
      );
      return sendJson(res, 200, { ok: true, locations, toolchain: client.toolchain });
    }

    if (req.method === "POST" && url.pathname === "/implementation") {
      const body = await readJson(req);
      if (!body.file || typeof body.line !== "number" || typeof body.character !== "number") {
        return sendJson(res, 400, { ok: false, error: "file, line, character required" });
      }
      const client = getServer(body.file, body.root);
      const locations = await client.implementation(
        body.file,
        body.line,
        body.character,
        typeof body.text === "string" ? body.text : null,
      );
      return sendJson(res, 200, { ok: true, locations, toolchain: client.toolchain });
    }

    if (req.method === "POST" && url.pathname === "/references") {
      const body = await readJson(req);
      if (!body.file || typeof body.line !== "number" || typeof body.character !== "number") {
        return sendJson(res, 400, { ok: false, error: "file, line, character required" });
      }
      const client = getServer(body.file, body.root);
      const locations = await client.references(
        body.file,
        body.line,
        body.character,
        typeof body.text === "string" ? body.text : null,
        body.includeDeclaration !== false,
      );
      return sendJson(res, 200, { ok: true, locations, toolchain: client.toolchain });
    }

    if (req.method === "POST" && url.pathname === "/hover") {
      const body = await readJson(req);
      if (!body.file || typeof body.line !== "number" || typeof body.character !== "number") {
        return sendJson(res, 400, { ok: false, error: "file, line, character required" });
      }
      const client = getServer(body.file, body.root);
      const hoverRes = await client.hover(
        body.file,
        body.line,
        body.character,
        typeof body.text === "string" ? body.text : null,
      );
      return sendJson(res, 200, { ok: true, ...hoverRes, toolchain: client.toolchain });
    }

    if (req.method === "POST" && url.pathname === "/shutdown") {
      sendJson(res, 200, { ok: true });
      for (const s of servers.values()) s.shutdown();
      setTimeout(() => process.exit(0), 50);
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (e) {
    sendJson(res, 500, { ok: false, error: String(e?.message || e) });
  }
});

httpServer.listen(PORT, HOST, () => {
  if (process.env.HERDR_GOPLS_DEBUG) {
    console.log(`gopls-bridge listening on http://${HOST}:${PORT}`);
  }
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    for (const s of servers.values()) s.shutdown();
    httpServer.close(() => process.exit(0));
  });
}
