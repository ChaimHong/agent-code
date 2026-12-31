// Coding Buddy 工作助手对话：
//   - 默认挂载用户主工作入口（config.json 的 workDir），自动汇总工作总览、未完成待办、最近改动与周日志；
//   - 结合当前窗口目录 / 分支 / 今日统计，支持多轮对话、按需读取工作区文档、记录待办/提醒、执行任意调色板/应用命令。
//
// 本地配置：~/.config/herdr-app/data/ac-buddy/config.json（不入库）
//   { "workDir": "~/...", "todoPath": "~/.../TODO.md", "provider": "…", "baseUrl": "…", "decisionEndpoint": "…", "model": "…", "decisionModel": "…", "apiKey": "…" }

import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import {
  appHome,
  checking,
  closeOverlay,
  commands,
  exec,
  focused,
  home,
  panes,
  props,
  readTextFile,
  run,
  spaces,
  theme,
  writeTextFile,
} from "herdr";

const DEFAULT_MODEL = "deepseek-v4.1-flash";
const DEFAULT_DECISION_MODEL = "gemini-decision-2";
const DECISION_BREAKER_THRESHOLD = 3;
const DECISION_BREAKER_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_SECTION = "业务功能";
const MAX_ROUNDS = 5;
const MAX_TURNS = 24;
const MAX_SHOWN = 80;
const MAX_ABOUT = 110;

const DATA_DIR = () => `${appHome()}/data/ac-buddy`;
const CONFIG_FILE = () => `${DATA_DIR()}/config.json`;
const HISTORY_FILE = () => `${DATA_DIR()}/history.json`;
const USAGE_FILE = () => `${DATA_DIR()}/usage.jsonl`;
const AUTH_FILE = () => `${home()}/.pi/agent/auth.json`;
const PI_SETTINGS_FILE = () => `${home()}/.pi/agent/settings.json`;

const TODO_ITEM_RE = /^\s*[-*]\s*\[[ xX]\]\s*/;
const TODO_OPEN_RE = /^\s*[-*]\s*\[\s\]\s*/;
const TODO_DONE_RE = /^\s*[-*]\s*\[[xX]\]\s*/;
const HEADING_RE = /^#{1,6}\s/;

export function expandHome(p) {
  if (!p) return "";
  if (p === "~") return home();
  return p.startsWith("~/") ? `${home()}${p.slice(1)}` : p;
}

export function shortPath(p) {
  if (!p) return "";
  const h = home();
  return p.startsWith(h) ? `~${p.slice(h.length)}` : p;
}

function stripTodoMark(s) {
  return String(s ?? "").replace(TODO_ITEM_RE, "").trim();
}

function sectionNameOfHeading(line) {
  return line.replace(/^###\s+/, "").replace(/\[.*$/, "").trim();
}

export function sectionsOf(content) {
  return String(content ?? "")
    .split("\n")
    .filter((l) => /^###\s+/.test(l))
    .map(sectionNameOfHeading)
    .filter(Boolean);
}

export function insertTodo(content, text, section) {
  const line = `- [ ] ${text}`;
  const lines = content.split("\n");
  const wanted = String(section ?? "").trim();
  const findHead = (name) =>
    name
      ? lines.findIndex((l) => /^###\s+/.test(l) && sectionNameOfHeading(l).startsWith(name))
      : -1;
  let head = findHead(wanted);
  let used = wanted;
  if (head < 0) {
    head = findHead(DEFAULT_SECTION);
    used = DEFAULT_SECTION;
  }
  if (head < 0) {
    const base = content.replace(/\s*$/, "\n");
    const sec = used || "待办";
    return { content: `${base}\n### ${sec}\n${line}\n`, section: sec, line };
  }
  let end = lines.length;
  for (let i = head + 1; i < lines.length; i++) {
    if (HEADING_RE.test(lines[i])) {
      end = i;
      break;
    }
  }
  let insertAt = -1;
  for (let i = head + 1; i < end; i++) {
    if (TODO_ITEM_RE.test(lines[i])) insertAt = i + 1;
  }
  if (insertAt < 0) {
    insertAt = head + 1;
    for (let i = end - 1; i > head; i--) {
      if (lines[i].trim()) {
        insertAt = i + 1;
        break;
      }
    }
  }
  lines.splice(insertAt, 0, line);
  return { content: lines.join("\n"), section: used, line };
}

export async function addTodo(path, rawText, section, reminderAt) {
  const clean = stripTodoMark(rawText);
  if (!clean) throw new Error("待办内容为空");
  const when = String(reminderAt ?? "").trim();
  const text = when ? `⏰ [${when}] ${clean}` : clean;
  let before = await readTextFile(path).catch(() => null);
  if (before == null) {
    before = "## TODO\n\n### 待办\n";
    const slash = path.lastIndexOf("/");
    if (slash > 0) await exec("mkdir", ["-p", path.slice(0, slash)], { timeout: 4000 }).catch(() => null);
    await writeTextFile(path, before, null);
  }
  const existing = before
    .split("\n")
    .find((l) => TODO_ITEM_RE.test(l) && stripTodoMark(l) === text);
  if (existing) return { added: false, existed: true, section: section ?? "", line: existing.trim() };
  const { content, section: used, line } = insertTodo(before, text, section);
  await writeTextFile(path, content, before);
  return { added: true, existed: false, section: used, line };
}

function summarizeTodo(raw, maxChars = 1600) {
  if (!raw) return { openCount: 0, doneCount: 0, preview: "" };
  const lines = raw.split("\n");
  let cur = "默认";
  let openCount = 0;
  let doneCount = 0;
  const bySec = new Map();
  for (const l of lines) {
    if (/^###\s+/.test(l)) {
      cur = sectionNameOfHeading(l) || cur;
    } else if (TODO_OPEN_RE.test(l)) {
      openCount++;
      if (!bySec.has(cur)) bySec.set(cur, []);
      bySec.get(cur).push(stripTodoMark(l));
    } else if (TODO_DONE_RE.test(l)) {
      doneCount++;
    }
  }
  const chunks = [];
  let total = 0;
  for (const [sec, items] of bySec) {
    const head = `[${sec}](${items.length}项): `;
    const body = items.slice(0, 12).join("；");
    const row = `${head}${body}${items.length > 12 ? "…" : ""}`;
    if (total + row.length > maxChars) break;
    chunks.push(row);
    total += row.length;
  }
  return { openCount, doneCount, preview: chunks.join("\n") };
}

function latestWeeklySection(raw, maxChars = 1100) {
  if (!raw) return "";
  const lines = raw.split("\n");
  const out = [];
  let seenSub = 0;
  for (const l of lines) {
    if (/^###\s+/.test(l)) {
      seenSub++;
      if (seenSub > 2) break;
    }
    out.push(l);
    if (out.join("\n").length >= maxChars) break;
  }
  return out.join("\n").slice(0, maxChars).trim();
}

async function readConfig() {
  const out = {
    model: DEFAULT_MODEL,
    decisionEndpoint: "",
    decisionModel: DEFAULT_DECISION_MODEL,
    baseUrl: "",
    provider: "",
    apiKey: "",
    workDir: "",
    todoPath: "",
  };
  const raw = await readTextFile(CONFIG_FILE()).catch(() => null);
  if (raw) {
    try {
      const c = JSON.parse(raw) ?? {};
      if (c.model) out.model = String(c.model);
      if (c.decisionEndpoint) out.decisionEndpoint = String(c.decisionEndpoint);
      if (c.decisionModel) out.decisionModel = String(c.decisionModel);
      if (c.baseUrl) out.baseUrl = String(c.baseUrl);
      if (c.provider) out.provider = String(c.provider);
      if (c.apiKey) out.apiKey = String(c.apiKey);
      if (c.workDir) out.workDir = expandHome(String(c.workDir));
      if (c.todoPath) out.todoPath = expandHome(String(c.todoPath));
    } catch {}
  }
  if (!out.provider) {
    const st = await readTextFile(PI_SETTINGS_FILE()).catch(() => null);
    if (st) {
      try {
        out.provider = JSON.parse(st)?.defaultProvider ?? "";
      } catch {}
    }
  }
  if (!out.apiKey && out.provider) {
    const auth = await readTextFile(AUTH_FILE()).catch(() => null);
    if (auth) {
      try {
        out.apiKey = JSON.parse(auth)?.[out.provider]?.key ?? "";
      } catch {}
    }
  }
  return out;
}

async function runGit(cwd, args) {
  try {
    const r = await exec("git", args, { cwd, timeout: 4000 });
    return r.code === 0 ? r.stdout.trim() : "";
  } catch {
    return "";
  }
}

function pickCwd() {
  const f = focused();
  if (f?.cwd) return f.cwd;
  if (f?.pane) {
    const p = panes().find((x) => x.pane === f.pane);
    if (p?.cwd) return p.cwd;
  }
  const sp = spaces().find((s) => s.active) ?? spaces()[0];
  if (sp?.folder) return sp.folder;
  return panes().find((x) => x.cwd)?.cwd ?? home();
}

async function currentContext() {
  const f = focused();
  const space = f?.space ? spaces().find((s) => s.id === f.space) : null;
  const ctx = {
    cwd: pickCwd(),
    space: space?.name ?? "",
    repo: "",
    branch: "",
    dirty: [],
    log: [],
  };
  if (!ctx.cwd) return ctx;
  ctx.repo = await runGit(ctx.cwd, ["rev-parse", "--show-toplevel"]);
  if (!ctx.repo) return ctx;
  ctx.branch = await runGit(ctx.cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const dirty = await runGit(ctx.cwd, ["status", "--porcelain"]);
  ctx.dirty = dirty ? dirty.split("\n").slice(0, 12) : [];
  const log = await runGit(ctx.cwd, ["log", "-4", "--pretty=%h %s"]);
  ctx.log = log ? log.split("\n").filter(Boolean) : [];
  return ctx;
}

async function resolveTodoPath(cfg, workDir, cwd) {
  if (cfg.todoPath) return cfg.todoPath;
  const roots = [workDir, cwd].filter(Boolean);
  for (const base of roots) {
    let dir = base;
    for (let i = 0; dir && i < 6; i++) {
      const p = `${dir.replace(/\/+$/, "")}/TODO.md`;
      const raw = await readTextFile(p).catch(() => null);
      if (raw != null) return p;
      const slash = dir.replace(/\/+$/, "").lastIndexOf("/");
      if (slash <= 0) break;
      dir = dir.slice(0, slash) || "/";
    }
  }
  return `${(workDir || cwd || home()).replace(/\/+$/, "")}/TODO.md`;
}

// 扫描工作主入口的最近动态、总览、记忆与周日志（纯通用文件名，无硬编码隐私路径）
async function loadWorkSummary(workDir, todoPath) {
  const summary = {
    workDir: workDir || "",
    overview: "",
    memory: "",
    recentFiles: [],
    weeklyLog: "",
    todoStats: { openCount: 0, doneCount: 0, preview: "" },
    todayStats: "",
  };

  if (workDir) {
    for (const name of ["项目总览.md", "README.md"]) {
      const raw = await readTextFile(`${workDir}/${name}`).catch(() => null);
      if (raw) {
        summary.overview = raw.slice(0, 900).trim();
        break;
      }
    }
    const mem = await readTextFile(`${workDir}/MEMORY.md`).catch(() => null);
    if (mem) summary.memory = mem.slice(0, 500).trim();

    // 查找最近修改的 markdown 文件（排除归档与隐藏目录）
    try {
      const r = await exec(
        "python3",
        [
          "-c",
          [
            "import os, sys, datetime",
            "root = sys.argv[1]",
            "items = []",
            "for dp, dns, fns in os.walk(root):",
            "    dns[:] = [d for d in dns if not d.startswith('.') and '归档' not in d and d != 'node_modules']",
            "    for f in fns:",
            "        if not f.endswith('.md'): continue",
            "        p = os.path.join(dp, f)",
            "        try: mt = os.path.getmtime(p)",
            "        except OSError: continue",
            "        items.append((mt, os.path.relpath(p, root)))",
            "items.sort(reverse=True)",
            "for mt, rel in items[:10]:",
            "    d = datetime.datetime.fromtimestamp(mt).strftime('%m-%d %H:%M')",
            "    print(f'{d} {rel}')",
          ].join("\n"),
          workDir,
        ],
        { timeout: 4000 },
      );
      if (r.code === 0 && r.stdout.trim()) {
        summary.recentFiles = r.stdout.trim().split("\n");
      }
    } catch {}

    // 找最新的周日志 / 日报
    const logCandidates = [];
    if (todoPath) {
      const todoDir = todoPath.slice(0, todoPath.lastIndexOf("/"));
      if (todoDir) logCandidates.push(`${todoDir}/周日志.md`, `${todoDir}/日报.md`);
    }
    for (const rel of summary.recentFiles) {
      const relPath = rel.replace(/^\d{2}-\d{2}\s+\d{2}:\d{2}\s+/, "");
      if (relPath.includes("周日志") || relPath.includes("周报") || relPath.includes("日报")) {
        logCandidates.push(`${workDir}/${relPath}`);
      }
    }
    for (const p of logCandidates) {
      const raw = await readTextFile(p).catch(() => null);
      if (raw) {
        summary.weeklyLog = latestWeeklySection(raw, 1100);
        break;
      }
    }
  }

  if (todoPath) {
    const raw = await readTextFile(todoPath).catch(() => null);
    if (raw) summary.todoStats = summarizeTodo(raw);
  }

  // 今日编码统计（复用 ac-buddy 自己的 stats.py）
  try {
    const homeDir = appHome();
    const res = await exec("python3", [`${homeDir}/mods/ac-buddy/stats.py`, homeDir], { timeout: 4000 });
    if (res.code === 0 && res.stdout) {
      const s = JSON.parse(res.stdout.trim());
      if (s?.sessions) {
        summary.todayStats = `会话 ${s.sessions.total} 次，鞭策 ${s.prompts?.total ?? 0} 次，Token ${s.tokens?.total ?? 0}`;
      }
    }
  } catch {}

  return summary;
}

async function readWorkFile(workDir, relPath) {
  if (!workDir) throw new Error("未配置工作入口目录 (workDir)");
  const rel = String(relPath ?? "").trim().replace(/^\/+/, "");
  if (!rel || rel.includes("..")) throw new Error("非法路径");
  const full = `${workDir.replace(/\/+$/, "")}/${rel}`;
  const raw = await readTextFile(full).catch(() => null);
  if (raw == null) throw new Error(`找不到文件: ${rel}`);
  return { path: rel, fullPath: full, content: raw.slice(0, 3500), truncated: raw.length > 3500 };
}

function describeSpaces() {
  return spaces()
    .slice(0, 12)
    .map((s, i) => `${i}:${s.name}${s.active ? "(当前)" : ""}${s.branch ? `@${s.branch}` : ""}`)
    .join(" | ");
}

async function loadPaletteCatalog() {
  const rows = [];
  const cmds = new Set();
  let names = [];
  try {
    const r = await exec("ls", [`${appHome()}/mods`], { timeout: 4000 });
    if (r.code === 0) names = r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  } catch {}
  for (const name of names) {
    const raw = await readTextFile(`${appHome()}/mods/${name}/mod.json`).catch(() => null);
    if (!raw) continue;
    let j;
    try {
      j = JSON.parse(raw);
    } catch {
      continue;
    }
    for (const e of Array.isArray(j?.palette) ? j.palette : []) {
      if (!e?.title || !e?.command) continue;
      const args = e.args && Object.keys(e.args).length ? ` ${JSON.stringify(e.args)}` : "";
      rows.push(`- 「${e.title}」→ command=${e.command} args=${args || "{}"}${e.words ? ` 搜索词:${e.words}` : ""}`);
      if (typeof e.command === "string") cmds.add(e.command);
    }
  }
  return { rows, names: cmds };
}

function appCommandCatalog() {
  const rows = [];
  for (const c of commands()) {
    const args = (c.args ?? []).map((a) => (a.required ? a.name : `[${a.name}]`)).join(", ");
    const about = String(c.about ?? "").split("\n")[0].slice(0, MAX_ABOUT);
    rows.push(`- ${c.name}${args ? `(${args})` : ""} — ${about}`);
  }
  return rows;
}

function systemPrompt(ctx, workSummary, todoPath, sections, paletteRows, appRows) {
  const out = [
    "你是用户的个人工作助手「Coding Buddy」：了解用户的工作主入口、最近在忙什么、有什么未完成待办、今日编码统计，也能直接记待办/提醒或执行 herdr 命令。",
    "",
    "## 主工作入口与现状",
    `- 主工作目录: ${shortPath(workSummary.workDir) || "(未配置，当前按窗口目录工作)"}`,
    `- 今日编码统计: ${workSummary.todayStats || "(暂无)"}`,
    `- 当前窗口目录: ${shortPath(ctx.cwd) || "(未知)"} | git分支: ${ctx.branch || "(无)"} | space: ${ctx.space || "(无)"}`,
    `- 未提交改动: ${ctx.dirty?.length ? `${ctx.dirty.length} 处; ${ctx.dirty.slice(0, 5).join(" | ")}` : "无"}`,
    `- 窗口里的 space: ${describeSpaces() || "(无)"}`,
    `- 今天日期: ${new Date().toISOString().slice(0, 10)}`,
  ];

  if (workSummary.recentFiles.length) {
    out.push("", "### 最近更新的工作文档（可反映最近最忙的方向）", ...workSummary.recentFiles.map((f) => `- ${f}`));
  }
  if (workSummary.overview) {
    out.push("", "### 工作总览（摘录）", workSummary.overview);
  }
  if (workSummary.memory) {
    out.push("", "### 工作约定 / 记忆", workSummary.memory);
  }
  if (workSummary.weeklyLog) {
    out.push("", "### 最近周日志（最近都干了啥）", workSummary.weeklyLog);
  }
  if (workSummary.todoStats.preview) {
    out.push(
      "",
      `### 当前待办快照（未完成 ${workSummary.todoStats.openCount} 项 / 已完成 ${workSummary.todoStats.doneCount} 项）`,
      workSummary.todoStats.preview,
    );
  }

  out.push(
    "",
    "## 你可以用的工具",
    "",
    "### 1. add_todo — 记待办 / 提醒",
    `用户说「加个待办…」「记个 TODO…」「提醒我…」时，调用 add_todo 往 ${shortPath(todoPath)} 追加一条 - [ ] 条目。`,
    "- text: 简洁可读的正文，不要带 - [ ] 前缀；别编造细节。",
    `- section: 从这些分区里选最贴近的: ${sections.join(" / ") || DEFAULT_SECTION}；拿不准用「${DEFAULT_SECTION}」。`,
    "- reminder_at: 如果用户提到时间或「提醒」，填时间标签（如 2026-01-05 或 明天上午），否则省略。",
    "",
    "### 2. read_work_file — 按需读取主工作目录里的文档",
    "用户问某项目详情、周日志、里程碑或需要翻阅具体文档时调用，path 填相对主工作目录的路径（如 project/里程碑.md）。",
    "",
    "### 3. run_command — 执行 herdr 命令（=点调色板里那一条）",
    "用户说的事对应下面某个命令时，调用 run_command（command + args）。破坏性命令（*.close / *.reset / *.kill / app.restart / app.update）只在用户明确要求时才执行。",
    "",
    "#### 调色板自定义条目",
    ...(paletteRows.length ? paletteRows : ["- (无)"]),
    "",
    "#### 应用命令 (herdr 内置)",
    ...appRows,
    "",
    "### 4. 回答风格",
    "直接、简明、中文回答；概括「最近忙啥 / 需要做啥」时条理清晰，必要时先调 read_work_file 核实细节再回答。",
  );
  return out.join("\n");
}

async function callDecisionsAPI(cfg, recent, newText) {
  if (!cfg.decisionEndpoint) throw new Error("missing decisionEndpoint");
  if (!cfg.apiKey) throw new Error("missing API key");
  const res = await fetch(cfg.decisionEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model: cfg.decisionModel || DEFAULT_DECISION_MODEL,
      input: [{ type: "text", text: `上一段对话：\n${recent}\n\n新消息：${newText}` }],
      questions: {
        relation: {
          type: "choice",
          instructions: "判断用户的「新消息」是否延续「上一段对话」的话题",
          criteria: {
            continue: "延续上一段对话的话题，包括追问、补充、修正、或对上文结果的进一步操作",
            new: "开启了一个全新的、与上一段对话无关的话题或任务",
          },
        },
      },
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`decision HTTP ${res.status}: ${text.slice(0, 160)}`);
  const parsed = JSON.parse(text);
  const choice = parsed?.answers?.relation?.choice;
  if (choice !== "continue" && choice !== "new") throw new Error(`invalid decision choice: ${choice}`);
  return { choice, usage: parsed?.usage ?? null };
}

async function recordUsage(entry) {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const line = JSON.stringify({ day, ...entry });
    const before = await readTextFile(USAGE_FILE()).catch(() => null);
    if (before == null) await exec("mkdir", ["-p", DATA_DIR()], { timeout: 4000 }).catch(() => null);
    const next = before ? `${before.replace(/\s*$/, "\n")}${line}\n` : `${line}\n`;
    await writeTextFile(USAGE_FILE(), next, before);
  } catch {}
}

async function callModel(cfg, messages, tools, extra = {}) {
  if (!cfg.baseUrl) throw new Error("未配置 baseUrl（请在 data/ac-buddy/config.json 中配置）");
  if (!cfg.apiKey) throw new Error("没有找到 API key（请检查 data/ac-buddy/config.json 或 ~/.pi/agent/auth.json）");
  const res = await fetch(cfg.baseUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model: extra.model || cfg.model,
      messages,
      ...(tools?.length ? { tools, tool_choice: "auto" } : {}),
      ...(extra.max_tokens ? { max_tokens: extra.max_tokens } : {}),
      ...(extra.temperature !== undefined ? { temperature: extra.temperature } : {}),
      stream: false,
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`模型接口 ${res.status}: ${text.slice(0, 200)}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("模型返回不是 JSON");
  }
  const msg = data?.choices?.[0]?.message;
  if (!msg) throw new Error("模型没有返回内容");
  if (data?.usage) {
    await recordUsage({
      model: extra.model || cfg.model,
      input: data.usage.prompt_tokens || 0,
      output: data.usage.completion_tokens || 0,
      cache: data.usage.prompt_tokens_details?.cached_tokens || 0,
      total: data.usage.total_tokens || 0,
    });
  }
  return msg;
}

async function loadHistory() {
  const raw = await readTextFile(HISTORY_FILE()).catch(() => null);
  if (!raw) return { messages: [], turns: [] };
  try {
    const d = JSON.parse(raw) ?? {};
    return {
      messages: Array.isArray(d.messages) ? d.messages : [],
      turns: Array.isArray(d.turns) ? d.turns : [],
    };
  } catch {
    return { messages: [], turns: [] };
  }
}

async function saveHistory(messages, turns) {
  try {
    const payload = JSON.stringify({
      messages: messages.slice(-MAX_SHOWN),
      turns: turns.slice(-MAX_TURNS),
    });
    const before = await readTextFile(HISTORY_FILE()).catch(() => null);
    if (before == null) await exec("mkdir", ["-p", DATA_DIR()], { timeout: 4000 }).catch(() => null);
    await writeTextFile(HISTORY_FILE(), payload, before);
  } catch {}
}

export class BuddyChat {
  constructor(cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.scroll = ScrollHandle.new();

    this.messages = [];
    this.turns = [];
    this.busy = false;
    this.ready = false;
    this.cfg = null;
    this.context = null;
    this.workSummary = null;
    this.todoPath = "";
    this.todoSections = [];
    this.paletteRows = [];
    this.appRows = [];
    this.commandNames = new Set();
    this.inputFocused = false;
    this.decisionFailures = 0;
    this.decisionOpenUntil = 0;

    this.input = InputState.new({ placeholder: "问问最近忙啥、记个待办/提醒，或直接吩咐操作…" });
    this.input.on("change", (_e, cx) => cx.notify());
    this.input.on("submit", (_e, cx) => this.send(cx));
    this.input.on("focus", (_e, cx) => {
      this.inputFocused = true;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.inputFocused = false;
      cx.notify();
    });
    this.input.focus();
    cx.timer.after(500, () => this.input.focus());

    if (checking()) {
      this.ready = true;
      return;
    }
    cx.spawn(async (cx) => {
      const saved = await loadHistory();
      this.messages = saved.messages;
      this.turns = saved.turns;
      this.cfg = await readConfig();
      this.context = await currentContext();
      const workDir = this.cfg.workDir || this.context.cwd;
      this.todoPath = await resolveTodoPath(this.cfg, workDir, this.context.cwd);
      this.workSummary = await loadWorkSummary(workDir, this.todoPath);
      const raw = await readTextFile(this.todoPath).catch(() => null);
      this.todoSections = raw ? sectionsOf(raw) : [];
      const palette = await loadPaletteCatalog();
      this.paletteRows = palette.rows;
      this.appRows = appCommandCatalog();
      this.commandNames = new Set([...commands().map((c) => c.name), ...palette.names]);
      this.ready = true;
      cx.notify();
      if (this.messages.length) this.scrollToBottom(cx);
    });
  }

  scrollToBottom(cx) {
    const last = this.messages.length - 1;
    if (last < 0) return;
    cx.timer.after(30, () => {
      this.scroll.scroll_to_item(last);
    });
  }

  close() {
    const overlay = props()?.overlay;
    if (overlay) closeOverlay(overlay);
  }

  openFile(filePath) {
    if (!filePath) return;
    run("layout.show", { id: "panel" });
    run(`ac-workspace.open:${filePath}`);
    this.close();
  }

  clear(cx) {
    this.messages = [];
    this.turns = [];
    saveHistory([], []);
    cx.notify();
  }

  send(cx) {
    if (this.busy || !this.ready) return;
    const text = this.input.value().trim();
    if (!text) return;
    this.input.set_value("");
    this.messages = [...this.messages, { role: "user", text }];
    this.busy = true;
    cx.notify();
    this.scrollToBottom(cx);
    cx.spawn(async (cx) => {
      try {
        await this.answer(text, cx);
      } catch (err) {
        this.messages = [...this.messages, { role: "error", text: String(err?.message ?? err) }];
      } finally {
        this.busy = false;
        this.turns = this.turns.slice(-MAX_TURNS);
        this.messages = this.messages.slice(-MAX_SHOWN);
        await saveHistory(this.messages, this.turns);
        cx.notify();
        this.scrollToBottom(cx);
      }
    });
  }

  async isRelatedToPrevious(cfg, turns, newText) {
    const recent = turns
      .filter((m) => (m.role === "user" || m.role === "assistant") && String(m.content ?? "").trim())
      .slice(-4)
      .map((m) => `${m.role === "user" ? "用户" : "助手"}: ${String(m.content).slice(0, 180)}`)
      .join("\n");
    if (!recent || !cfg.decisionEndpoint) return true;

    const now = Date.now();
    if (this.decisionOpenUntil > now) return true;
    try {
      const { choice, usage } = await callDecisionsAPI(cfg, recent, newText);
      this.decisionFailures = 0;
      this.decisionOpenUntil = 0;
      if (usage) {
        await recordUsage({
          model: cfg.decisionModel || DEFAULT_DECISION_MODEL,
          input: usage.prompt_tokens || 0,
          output: usage.completion_tokens || 0,
          cache: usage.prompt_tokens_details?.cached_tokens || 0,
          total: usage.total_tokens || 0,
        });
      }
      return choice !== "new";
    } catch {
      this.decisionFailures++;
      if (this.decisionFailures >= DECISION_BREAKER_THRESHOLD) {
        this.decisionOpenUntil = now + DECISION_BREAKER_COOLDOWN_MS;
      }
    }
    return true;
  }

  async answer(text, cx) {
    this.cfg = this.cfg ?? (await readConfig());
    const cfg = this.cfg;
    let newTopic = this.turns.length === 0;
    if (this.turns.length > 0) {
      const related = await this.isRelatedToPrevious(cfg, this.turns, text);
      if (!related) {
        newTopic = true;
        this.turns = [];
        const sep = { role: "sep", text: "新话题 · 已开启新上下文" };
        if (this.messages.length >= 1) {
          this.messages = [...this.messages.slice(0, -1), sep, this.messages[this.messages.length - 1]];
        } else {
          this.messages = [sep];
        }
        cx.notify();
      }
    }
    await recordUsage({ prompt: 1, ...(newTopic ? { topic: 1 } : {}) });
    this.context = await currentContext();
    const ctx = this.context;
    const workDir = cfg.workDir || ctx.cwd;
    if (!this.todoPath) this.todoPath = await resolveTodoPath(cfg, workDir, ctx.cwd);
    this.workSummary = await loadWorkSummary(workDir, this.todoPath);
    const todoRaw = await readTextFile(this.todoPath).catch(() => null);
    this.todoSections = todoRaw ? sectionsOf(todoRaw) : [];

    const tools = [
      {
        type: "function",
        function: {
          name: "add_todo",
          description: "往 TODO.md 追加一条未完成待办或提醒（- [ ] 文本）。",
          parameters: {
            type: "object",
            properties: {
              text: { type: "string", description: "待办正文，简洁一条，不要带 - [ ] 前缀" },
              section: {
                type: "string",
                description: "TODO.md 的分区标题",
                enum: this.todoSections.length ? this.todoSections : [DEFAULT_SECTION],
              },
              reminder_at: { type: "string", description: "可选，提醒时间/日期（如 明天、2026-01-05）" },
            },
            required: ["text"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "read_work_file",
          description: "读取主工作目录内的某份文档（如周日志、里程碑、项目总览或具体方案）。",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "相对主工作目录的文件路径" },
            },
            required: ["path"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "run_command",
          description: "执行 herdr 命令（应用命令或调色板自定义条目），等价于点调色板里那一条。",
          parameters: {
            type: "object",
            properties: {
              command: { type: "string", description: "命令名，如 tab.new / mod.open / space.select" },
              args: { type: "object", description: "命令参数；没有就省略或 {}" },
              reason: { type: "string", description: "一句话说明为什么执行" },
            },
            required: ["command"],
          },
        },
      },
    ];

    this.turns = [...this.turns, { role: "user", content: text }];
    const sys = systemPrompt(ctx, this.workSummary, this.todoPath, this.todoSections, this.paletteRows, this.appRows);
    let finalText = "";

    for (let round = 0; round < MAX_ROUNDS; round++) {
      const msg = await callModel(cfg, [{ role: "system", content: sys }, ...this.turns], tools);
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      const assistant = { role: "assistant", content: msg.content ?? "" };
      if (calls.length) assistant.tool_calls = calls;
      this.turns = [...this.turns, assistant];
      if (!calls.length) {
        finalText = String(msg.content ?? "").trim();
        break;
      }
      for (const call of calls) {
        const name = call.function?.name;
        let result;
        try {
          const args = JSON.parse(call.function?.arguments || "{}");
          if (name === "add_todo") {
            result = await addTodo(this.todoPath, args.text, args.section, args.reminder_at);
            this.messages = [
              ...this.messages,
              {
                role: "note",
                text: result.existed
                  ? `TODO.md 里已有：${result.line}`
                  : `已记到 TODO.md（${result.section}）：${result.line}`,
                filePath: this.todoPath,
              },
            ];
          } else if (name === "read_work_file") {
            result = await readWorkFile(workDir, args.path);
            this.messages = [
              ...this.messages,
              {
                role: "note",
                text: `已读取：${result.path}${result.truncated ? "（部分）" : ""}`,
                filePath: result.fullPath,
              },
            ];
          } else if (name === "run_command") {
            const command = String(args.command ?? "").trim();
            const cmdArgs = args.args && typeof args.args === "object" ? args.args : {};
            if (!command) throw new Error("缺少 command");
            if (this.commandNames.size && !this.commandNames.has(command)) {
              throw new Error(`未知命令: ${command}`);
            }
            run(command, cmdArgs);
            result = { ok: true, command, args: cmdArgs };
            const shown = Object.keys(cmdArgs).length ? `${command} ${JSON.stringify(cmdArgs)}` : command;
            this.messages = [...this.messages, { role: "note", text: `已执行：${shown}` }];
          } else {
            throw new Error(`未知工具: ${name}`);
          }
        } catch (err) {
          result = { error: String(err?.message ?? err) };
          this.messages = [...this.messages, { role: "error", text: `执行失败：${result.error}` }];
        }
        this.turns = [
          ...this.turns,
          { role: "tool", tool_call_id: call.id, content: JSON.stringify(result) },
        ];
      }
      cx.notify();
      this.scrollToBottom(cx);
    }
    if (finalText) {
      this.messages = [...this.messages, { role: "bot", text: finalText }];
    }
  }

  renderMessage(m, i, t) {
    if (m.role === "sep") {
      return h_flex()
        .id(`buddy-msg-${i}`)
        .items_center()
        .gap(8)
        .py(4)
        .child(div().flex_1().h(1).bg(t.border))
        .child(div().text_size(10.5).text_color(t.dim).child(m.text))
        .child(div().flex_1().h(1).bg(t.border));
    }
    const meta =
      {
        user: { label: "我", color: t.foreground, bg: t.surface },
        bot: { label: "Buddy", color: t.foreground, bg: t.raised },
        note: { label: "DONE", color: t.done, bg: t.raised },
        error: { label: "错误", color: t.blocked, bg: t.raised },
      }[m.role] ?? { label: m.role, color: t.muted, bg: t.raised };
    const card = v_flex()
      .id(`buddy-msg-${i}`)
      .gap(2)
      .p(8)
      .rounded(7)
      .bg(meta.bg)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(8)
          .child(div().text_size(10.5).text_color(t.dim).child(meta.label))
          .when(Boolean(m.filePath), (el) =>
            el.child(
              div()
                .id(`buddy-open-${i}`)
                .px(6)
                .py(1)
                .rounded(4)
                .text_size(10.5)
                .text_color(t.accent)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click(() => this.openFile(m.filePath))
                .child("打开查看 ↗"),
            ),
          ),
      )
      .child(div().whitespace_normal().text_size(12.8).text_color(meta.color).child(m.text));
    return card;
  }

  render(cx) {
    const t = theme();
    const workLabel = this.workSummary?.workDir
      ? `工作入口: ${shortPath(this.workSummary.workDir)}`
      : "工作入口: 跟随当前目录";
    const ctxBits = [workLabel];
    if (this.context?.cwd) ctxBits.push(`窗口: ${shortPath(this.context.cwd)}${this.context.branch ? ` (${this.context.branch})` : ""}`);

    const button = (id, text, primary, action) =>
      h_flex()
        .id(id)
        .h(34)
        .px(14)
        .items_center()
        .rounded(8)
        .border_1()
        .border_color(primary ? t.solid : t.input)
        .bg(primary ? t.solid : t.raised)
        .text_color(primary ? t.solid_foreground : t.foreground)
        .text_size(12.5)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.opacity(0.88))
        .on_click(action)
        .child(text);

    return v_flex()
      .id("ac-buddy-chat")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          this.close();
          cx.stop_propagation();
        }
      })
      .size_full()
      .min_h(0)
      .p(16)
      .gap(10)
      .rounded(8)
      .bg(t.popover)
      .text_size(13)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child("Coding Buddy · 工作助手"))
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                div()
                  .id("buddy-clear")
                  .px(6)
                  .py(2)
                  .rounded(5)
                  .text_size(11)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => this.clear(cx))
                  .child("清空"),
              )
              .child(
                div()
                  .id("buddy-esc")
                  .px(6)
                  .py(2)
                  .rounded(5)
                  .text_size(11)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click(() => this.close())
                  .child("Esc"),
              ),
          ),
      )
      .child(
        v_flex()
          .gap(2)
          .child(div().text_size(11.5).text_color(t.dim).truncate().child(ctxBits.join(" · ")))
          .child(
            div()
              .text_size(11)
              .text_color(t.dim)
              .truncate()
              .child(
                `待办写入 ${shortPath(this.todoPath || "TODO.md")}${
                  this.workSummary?.todoStats?.openCount ? ` · 未完成 ${this.workSummary.todoStats.openCount} 项` : ""
                }`,
              ),
          ),
      )
      .child(
        v_flex()
          .id("buddy-messages")
          .flex_1()
          .min_h(0)
          .gap(6)
          .overflow_y_scrollbar()
          .track_scroll(this.scroll)
          .children(
            this.messages.length
              ? this.messages.map((m, i) => this.renderMessage(m, i, t))
              : [
                  div()
                    .p(10)
                    .text_size(12)
                    .text_color(t.dim)
                    .whitespace_normal()
                    .child(
                      "我是你的工作助手，已挂载你的主工作入口与今日统计。\n可以问我：「最近最忙啥」「还有哪些待办」「提醒我明天处理…」「打开打包发布」",
                    ),
                ],
          ),
      )
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(
            Input.new(this.input)
              .h(36)
              .flex_1()
              .px(10)
              .rounded(9)
              .border_1()
              .border_color(this.inputFocused ? t.accent : t.input)
              .bg(t.background)
              .text_size(12.8)
              .text_color(t.foreground),
          )
          .child(button("buddy-send", this.busy ? "…" : "发送", true, (_e, cx) => this.send(cx))),
      )
      .child(
        div()
          .text_size(11)
          .text_color(t.dim)
          .child(this.busy ? "Buddy 正在想…" : "Enter 发送 · Esc 关闭"),
      );
  }
}
