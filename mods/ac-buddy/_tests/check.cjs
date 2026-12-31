// Headless checks for ac-buddy chat & work-hub assistant:
//   - workDir summary (overview, memory, weekly log, open TODO snapshot, today stats)
//   - add_todo (plain & reminder_at) + dedup
//   - read_work_file (allowed relative path & path traversal rejection)
//   - run_command (valid & unknown rejection)
//   - CodingBuddy panel vs overlay dispatch in main.js
// Run directly: node mods/ac-buddy/_tests/check.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const chatSrc = fs.readFileSync(path.join(__dirname, "..", "chat.js"), "utf8");
const mainSrc = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");

const stripModule = (s, exportDefaultAs) =>
  s
    .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];\r?\n/gm, "")
    .replace(/^export\s+(?!default )/gm, "")
    .replace("export default class", `globalThis.${exportDefaultAs} = class`);

function elements() {
  function element(kind = "div") {
    const node = { kind, key: null, items: [], handlers: {}, style: {} };
    const proxy = new Proxy(node, {
      get(target, key) {
        if (key in target) return target[key];
        return (...a) => {
          if (key === "when") {
            if (a[0]) a[1](proxy);
          } else if (key === "child" || key === "content" || key === "trigger") node.items.push(a[0]);
          else if (key === "children") node.items.push(...a[0]);
          else if (key === "id") node.key = a[0];
          else if (String(key).startsWith("on_")) node.handlers[key] = a[0];
          else if (key === "hover") a[0](element());
          else node.style[key] = a[0];
          return proxy;
        };
      },
    });
    return proxy;
  }
  return element;
}

class FakeInputState {
  constructor(opts) {
    this._v = opts?.value ?? "";
    this._handlers = {};
  }
  on(ev, fn) {
    this._handlers[ev] = fn;
    return true;
  }
  value() {
    return this._v;
  }
  set_value(v) {
    this._v = v;
  }
  focus() {}
}

function makeHarness(opts = {}) {
  const HOME = "/home/u";
  const APPHOME = "/app";
  const workDir = `${HOME}/vault/work`;
  const todoPath = `${workDir}/proj/TODO.md`;
  const files = new Map();
  files.set(`${HOME}/.pi/agent/auth.json`, JSON.stringify({ "test-provider": { key: "test-key" } }));
  files.set(
    `${APPHOME}/data/ac-buddy/config.json`,
    JSON.stringify({
      provider: "test-provider",
      baseUrl: "https://example.invalid/v1/chat/completions",
      decisionEndpoint: "https://example.invalid/v1/decisions",
      workDir: "~/vault/work",
      todoPath: "~/vault/work/proj/TODO.md",
    }),
  );
  files.set(
    `${APPHOME}/mods/ac-buddy/mod.json`,
    JSON.stringify({
      palette: [{ title: "Buddy: 快速对话（工作助手）", command: "mod.open", args: { name: "ac-buddy" }, words: "buddy" }],
    }),
  );
  files.set(`${workDir}/项目总览.md`, "# 工作总览\n主责服务端架构与稳定交付。");
  files.set(`${workDir}/MEMORY.md`, "# Memory\n先读规范再改代码。");
  files.set(`${workDir}/proj/周日志.md`, "### **12.21 - 12.27**\n1. 主线引导与驿站建设\n2. devcli 部署监控");
  files.set(`${workDir}/proj/里程碑.md`, "# 里程碑\n- 2026-12 线上测试");
  files.set(
    todoPath,
    [
      "## TODO",
      "",
      "### 框架",
      "- [ ] 老待办",
      "",
      "### 业务功能",
      "- [ ] 已有功能",
      "",
      "### 运维部署",
      "- [x] 干过的",
      "",
    ].join("\n"),
  );

  const ran = [];
  const requests = [];
  const urls = [];
  const responses = [];
  const pending = [];

  const herdr = {
    appHome: () => APPHOME,
    home: () => HOME,
    checking: () => false,
    openOverlay: () => null,
    closeOverlay: () => null,
    props: () => (opts.overlay ? { overlay: "ov1" } : {}),
    theme: () => new Proxy({}, { get: () => "#ffffff" }),
    spaces: () => [{ id: "sp1", name: "proj", active: true, folder: `${HOME}/code/proj`, branch: "main" }],
    panes: () => [],
    terminals: () => [],
    agents: () => [],
    nextCommand: () => new Promise(() => {}),
    window: () => ({ visible: true }),
    focused: () => ({ space: "sp1", tab: "tb1", pane: "p1", terminal: "t1", cwd: `${HOME}/code/proj` }),
    commands: () => [
      { name: "tab.new", args: [{ name: "name", required: false }], about: "Open a new tab." },
      { name: "mod.open", args: [{ name: "name", required: true }], about: "Toggle a mod as its overlay." },
    ],
    run: (name, args) => {
      ran.push({ name, args });
      return null;
    },
    readTextFile: async (p) => (files.has(p) ? files.get(p) : null),
    writeTextFile: async (p, text, expected) => {
      const before = files.has(p) ? files.get(p) : null;
      if (before !== expected) throw new Error("stale snapshot");
      files.set(p, text);
      return null;
    },
    exec: async (cmd, args) => {
      if (cmd === "git") {
        const joined = (args ?? []).join(" ");
        if (joined.includes("--show-toplevel")) return { code: 0, stdout: `${HOME}/code/proj\n` };
        if (joined.includes("--abbrev-ref")) return { code: 0, stdout: "main\n" };
        if (joined.includes("--porcelain")) return { code: 0, stdout: "" };
        if (joined.includes("log")) return { code: 0, stdout: "abc1234 init\n" };
        return { code: 0, stdout: "" };
      }
      if (cmd === "python3" && String(args?.[0] ?? "") === "-c") {
        return { code: 0, stdout: "12-31 09:49 proj/TODO.md\n12-28 10:12 proj/周日志.md\n" };
      }
      if (cmd === "python3" && String(args?.[0] ?? "").endsWith("stats.py")) {
        return { code: 0, stdout: JSON.stringify({ day: "2026-12-31", sessions: { total: 3 }, prompts: { total: 12 }, tokens: { total: 5000 } }) };
      }
      if (cmd === "ls") return { code: 0, stdout: "ac-buddy\n" };
      if (cmd === "mkdir") return { code: 0, stdout: "" };
      return { code: 1, stdout: "" };
    },
  };

  const context = {
    console,
    fetch: async (url, opts) => {
      urls.push(url);
      requests.push(JSON.parse(opts.body));
      const next = responses.shift();
      if (!next) throw new Error("no scripted response");
      return { status: 200, ok: true, text: async () => JSON.stringify(next), json: async () => next };
    },
    gpuiElements: elements(),
    herdrStub: herdr,
    InputStateStub: { new: (o) => new FakeInputState(o) },
    ScrollHandleStub: { new: () => ({ scroll_to_item() {} }) },
  };
  vm.createContext(context);

  const code = `
    const div = gpuiElements, v_flex = gpuiElements, h_flex = gpuiElements, image = gpuiElements, svg = gpuiElements;
    const InputState = InputStateStub, ScrollHandle = ScrollHandleStub;
    class View {}
    const { agents, appHome, checking, closeOverlay, commands, exec, focused, home, nextCommand, openOverlay, panes, props, readTextFile, run, spaces, terminals, theme, window, writeTextFile } = herdrStub;
    ${stripModule(chatSrc, "ChatUnused")}
    ${stripModule(mainSrc, "CodingBuddy")}
  `;
  vm.runInContext(code, context);

  const cx = {
    focus_handle: () => ({ focus() {} }),
    notify() {},
    spawn(fn) {
      const p = fn(cx);
      if (p && typeof p.then === "function") pending.push(p);
      return p;
    },
    timer: { after() {}, every() {} },
  };

  const Buddy = context.CodingBuddy;
  const mod = new Buddy();
  mod.init({}, cx);

  const flush = async () => {
    for (let i = 0; i < 12; i++) {
      await Promise.all(pending.splice(0, pending.length));
      await new Promise((r) => setImmediate(r));
    }
  };

  return { mod, chat: mod.chat, cx, files, ran, requests, urls, responses, flush, todoPath, workDir };
}

const plain = (v) => JSON.parse(JSON.stringify(v));

function toolCall(id, name, args) {
  return {
    choices: [
      {
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  };
}
const finalReply = (text, usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 }) => ({
  choices: [{ message: { role: "assistant", content: text } }],
  usage,
});

(async () => {
  // 1) Panel mode vs Overlay mode dispatch (compact card has ✦ chat button)
  {
    const panel = makeHarness({ overlay: false });
    assert.equal(panel.chat, null, "panel mode does not initialize chat");
    const tree = panel.mod.render(panel.cx);
    assert.equal(tree.key, "ac-buddy-compact", "panel mode renders compact dino card");
    const hasKey = (n, k) => n && (n.key === k || (Array.isArray(n.items) && n.items.some((c) => hasKey(c, k))));
    assert.ok(hasKey(tree, "ac-buddy-compact-chat"), "compact card has top-right chat button");
  }

  // 2) Work hub summary + add_todo with reminder_at + filePath clickable openFile
  {
    const h = makeHarness({ overlay: true });
    await h.flush();
    assert.ok(h.chat && h.chat.ready, "overlay mode initializes BuddyChat");
    assert.equal(h.chat.todoPath, h.todoPath, "todoPath loaded from config");

    h.responses.push(toolCall("c1", "add_todo", { text: "打包测试加密版本", section: "运维部署", reminder_at: "明天上午" }));
    h.responses.push(finalReply("已记到运维部署并加上提醒。"));
    h.chat.input.set_value("提醒我明天上午打包测试加密版本");
    h.chat.send(h.cx);
    await h.flush();

    const doc = h.files.get(h.todoPath);
    assert.ok(doc.includes("- [ ] ⏰ [明天上午] 打包测试加密版本\n"), "reminder formatted in TODO.md:\n" + doc);
    const note = h.bot?.messages?.find?.((m) => m.role === "note") || h.chat.messages.find((m) => m.role === "note");
    assert.equal(note.filePath, h.todoPath, "add_todo attaches filePath for click-to-open");
    h.chat.openFile(note.filePath);
    assert.deepEqual(plain(h.ran.slice(-2)), [
      { name: "layout.show", args: { id: "panel" } },
      { name: `ac-workspace.open:${h.todoPath}` },
    ]);

    const sys = h.requests[0].messages[0].content;
    assert.ok(sys.includes("~/vault/work"), "workDir in system prompt");
    assert.ok(sys.includes("主责服务端架构"), "work overview in system prompt");
    assert.ok(sys.includes("主线引导与驿站建设"), "weekly log in system prompt");
    assert.ok(sys.includes("老待办"), "open TODO items in system prompt");
    assert.ok(sys.includes("会话 3 次"), "today stats in system prompt");
    assert.equal(h.requests[0].tools.length, 3, "add_todo + read_work_file + run_command");

    // Follow-up: /v1/decisions (gemini-decision-2) says "new" -> clears turns & inserts sep
    h.responses.push({ answers: { relation: { choice: "new", confidence: 0.96 } } });
    h.responses.push(finalReply("好的，新话题。")); // main reply
    h.chat.input.set_value("帮我查一下部署状态");
    h.chat.send(h.cx);
    await h.flush();

    assert.ok(h.urls[h.urls.length - 2].endsWith("/v1/decisions"), "uses /v1/decisions endpoint");
    assert.equal(h.requests[h.requests.length - 2].model, "gemini-decision-2", "uses gemini-decision-2 model");
    assert.ok(h.chat.messages.some((m) => m.role === "sep" && m.text.includes("新话题")), "sep inserted on new topic");
    const mainReqAfterReset = h.requests[h.requests.length - 1];
    assert.equal(mainReqAfterReset.messages.length, 2, "only system + new user message after topic reset");

    // Usage tracking recorded prompt + topic + tokens
    const usageLines = h.files.get("/app/data/ac-buddy/usage.jsonl").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(usageLines.some((u) => u.prompt === 1 && u.topic === 1), "prompt & topic recorded in usage.jsonl");
    assert.ok(usageLines.some((u) => u.input === 120 && u.output === 30), "token usage recorded in usage.jsonl");

    // Decision failure does NOT fall back to chat completions; keeps previous context
    const reqCountBefore = h.requests.length;
    h.responses.push({ invalid: true }); // /v1/decisions fails
    h.responses.push(finalReply("继续上文。")); // main model called directly
    h.chat.input.set_value("继续说说");
    h.chat.send(h.cx);
    await h.flush();
    assert.equal(h.requests.length - reqCountBefore, 2, "no fallback decision call on /v1/decisions error");
    assert.ok(h.requests[h.requests.length - 1].messages.length > 2, "previous context kept when decision fails");
  }

  // 3) read_work_file allowed & path traversal blocked
  {
    const h = makeHarness({ overlay: true });
    await h.flush();
    h.responses.push(toolCall("c1", "read_work_file", { path: "proj/里程碑.md" }));
    h.responses.push(toolCall("c2", "read_work_file", { path: "../../etc/passwd" }));
    h.responses.push(finalReply("已查阅里程碑。"));
    h.chat.input.set_value("看看里程碑");
    h.chat.send(h.cx);
    await h.flush();

    assert.ok(h.chat.messages.some((m) => m.role === "error" && m.text.includes("非法路径")), "path traversal rejected");
    const toolMsgs = h.chat.turns.filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
    assert.ok(toolMsgs[0].content.includes("2026-12 线上测试"), "allowed work file read");
  }

  // 4) run_command & unknown command rejection
  {
    const h = makeHarness({ overlay: true });
    await h.flush();
    h.responses.push(toolCall("c1", "run_command", { command: "tab.new", args: { name: "test tab" } }));
    h.responses.push(toolCall("c2", "run_command", { command: "nope.cmd", args: {} }));
    h.responses.push(finalReply("已开 tab。"));
    h.chat.input.set_value("开个新 tab 叫 test tab");
    h.chat.send(h.cx);
    await h.flush();

    assert.deepEqual(plain(h.ran), [{ name: "tab.new", args: { name: "test tab" } }]);
    assert.ok(h.chat.messages.some((m) => m.role === "error" && m.text.includes("未知命令")));
  }

  console.log("ac-buddy checks passed");
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
