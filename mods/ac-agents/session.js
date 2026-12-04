// What a session is about, for the agents list: the name its agent gave the session, else the
// first thing the person asked it. Read from the agent's own transcript, never guessed.
//
// Pi, Claude Code, Codex and Antigravity keep session transcripts under the home folder:
//   pi      ~/.pi/agent/sessions/--<cwd>--/<start>_<id>.jsonl   (a session_info entry for /name)
//   claude  ~/.claude/projects/-<cwd>/<id>.jsonl
//   codex   ~/.codex/sessions/<y>/<m>/<d>/rollout-<start>_<id>.jsonl   (its meta holds the cwd)
//   agy     ~/.gemini/antigravity-cli/conversation_summaries.db -> brain/<id>/.system_generated/logs/transcript.jsonl
// The session a terminal is on is the newest file of the folder its agent runs in — the
// foreground's cwd, not the shell's: a shell sitting in the agent's folder is not that agent.
//
// Reading goes through `sh`: a mod's `fs/promises` has no stat and is held to the folders it
// declares, while `exec` runs with the user's own environment, as the agents' own folders need.
import { agents, terminals, hc, home, exec, checking, window } from "herdr";

const REFRESH = 10000; // ms between sweeps; a file is only read again when it grew
const HEAD = 160 * 1024; // bytes from a session's start: the first ask
const TAIL = 16 * 1024; // bytes from its end: the last /name
const MAX = 120; // characters of an intent shown

const sh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// The agents this can read, by the name the agent reports (or the program, for a plain `pi`).
const kindOf = (a) => {
  for (const s of [a.app, a.program?.key]) {
    const k = String(s ?? "").toLowerCase();
    if (k === "pi" || k.startsWith("pi-")) return "pi";
    if (k.includes("claude")) return "claude";
    if (k.includes("codex")) return "codex";
    if (k === "agy" || k.includes("antigravity")) return "agy";
  }
  return null;
};

const textOf = (content) => (Array.isArray(content)
  ? content.filter((c) => c?.type === "text" || c?.type === "input_text").map((c) => c.text).filter((t) => typeof t === "string").join(" ")
  : typeof content === "string" ? content : "");

// Context an agent puts in before the person's own words reads as noise on one line.
const NOISE = /^\s*(#\s*AGENTS\.md|<(environment_context|user_instructions|permissions|command-name|command-message|local-command|INSTRUCTIONS))/i;

const tidy = (text) => String(text ?? "")
  .replace(/```[\s\S]{0,4000}?```/g, " ")
  .replace(/<[^>]{0,400}>/g, " ")
  .replace(/\[[^\]\n]{0,80}\]\([^)\n]{0,200}\)/g, " ")
  .replace(/[#>*`]+/g, " ")
  .replace(/\s+/g, " ")
  .trim();

const cut = (s, n = MAX) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);

function firstAsk(lines, userOf) {
  for (const line of lines) {
    if (!line.includes("user")) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const raw = userOf(entry);
    if (!raw || NOISE.test(raw)) continue;
    const text = tidy(raw);
    if (text.length >= 3) return cut(text);
  }
  return null;
}

// Pi keeps its whole session as one ledger: the newest session_info is the current name.
function piName(tail) {
  let name = null;
  for (const line of tail.split("\n")) {
    if (!line.includes("session_info")) continue;
    try {
      const e = JSON.parse(line);
      if (e?.type === "session_info" && e.name?.trim()) name = cut(tidy(e.name), 60);
    } catch { /* the cut first line of the tail */ }
  }
  return name;
}

function read(kind, head, tail) {
  if (kind === "pi") {
    const first = firstAsk(head.split("\n"), (e) =>
      (e?.type === "message" && e.message?.role === "user" ? textOf(e.message.content) : null));
    return { name: piName(tail), first };
  }
  if (kind === "claude") {
    const first = firstAsk(head.split("\n"), (e) =>
      (e?.type === "user" && !e.isMeta && e.message?.role === "user" ? textOf(e.message.content) : null));
    return { name: null, first };
  }
  if (kind === "agy") {
    const first = firstAsk(head.split("\n"), (e) => {
      if (e?.type !== "USER_INPUT" || typeof e.content !== "string") return null;
      const req = e.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      if (req) return req[1];
      return e.content
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
        .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, " ");
    });
    return { name: null, first };
  }
  const first = firstAsk(head.split("\n"), (e) => {
    const p = e?.payload;
    if (e?.type !== "response_item" || p?.type !== "message" || p.role !== "user") return null;
    return textOf(p.content ?? p.text);
  });
  return { name: null, first };
}

// The newest session file for a folder, as "file mtime", or "" when there is none.
const NEWEST = `
d=$1
[ -d "$d" ] || exit 0
f=$(ls -t "$d"/*.jsonl 2>/dev/null | head -1)
[ -n "$f" ] || exit 0
m=$(stat -f %m "$f" 2>/dev/null || stat -c %Y "$f" 2>/dev/null)
printf '%s %s\\n' "$f" "\${m:-0}"`;

// Codex files by date, not by folder: the newest rollouts, of the ones started in this folder.
const CODEX = `
f=$(ls -t "$HOME"/.codex/sessions/*/*/*/*.jsonl 2>/dev/null | head -80 |
  while IFS= read -r c; do
    head -c 4096 "$c" | grep -qF "\\"cwd\\":\\"$1\\"" && { echo "$c"; break; }
  done)
[ -n "$f" ] || exit 0
m=$(stat -f %m "$f" 2>/dev/null || stat -c %Y "$f" 2>/dev/null)
printf '%s %s\\n' "$f" "\${m:-0}"`;

// All of an agent's intents, swept off the UI thread and kept until its session file grows.
export class Intents {
  constructor() {
    this.byAddress = new Map(); // address -> { intent, also }
    this.reads = new Map(); // session file -> { stamp, value }
    this.busy = false;
  }

  get(address) {
    return this.byAddress.get(address) ?? null;
  }

  start(cx) {
    if (checking()) return;
    this.sweep(cx);
    cx.timer.every(REFRESH, (cx) => this.sweep(cx));
  }

  sweep(cx) {
    // One sweep at a time, and none for a window nobody sees: the next tick catches up.
    if (this.busy || window()?.visible === false) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const local = new Set(terminals().filter((t) => t.state === "live" && !t.address.includes("/")).map((t) => t.address));
        const next = new Map();
        for (const a of agents()) {
          const kind = kindOf(a);
          if (!local.has(a.address) || !kind) continue;
          const found = await this.say(a, kind).catch(() => null);
          if (found) next.set(a.address, found);
        }
        this.byAddress = next;
      } finally {
        this.busy = false;
      }
      cx.notify();
    });
  }

  // One agent: where its program runs, which session file that is, and what it says.
  async say(a, kind) {
    const got = await hc(["get", a.address, "--json"]);
    if (got.code !== 0) return null;
    const terminal = JSON.parse(got.stdout);
    const cwd = String(terminal.foreground?.cwd ?? terminal.cwd ?? "").replace(/\/+$/, "");
    if (!cwd || cwd === "/") return null;

    if (kind === "agy") return this.sayAgy(cwd);

    const dir = kind === "pi" ? `${home()}/.pi/agent/sessions/--${cwd.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`
      : kind === "claude" ? `${home()}/.claude/projects/${cwd.replace(/[^A-Za-z0-9_-]/g, "-")}`
        : null;
    const found = kind === "codex"
      ? await exec("sh", ["-c", CODEX, "sh", cwd], { timeout: 20000 })
      : await exec("sh", ["-c", NEWEST, "sh", dir], { timeout: 20000 });
    if (found.code !== 0) return null;
    const [file, stamp] = found.stdout.trim().split(" ");
    if (!file) return null;

    const cached = this.reads.get(file);
    if (cached?.stamp === stamp) return cached.value;

    const body = await exec("sh", ["-c", `head -c ${HEAD} "$1"; printf '\\n==TAIL==\\n'; tail -c ${TAIL} "$1"`, "sh", file], { timeout: 20000 });
    if (body.code !== 0) return null;
    const at = body.stdout.lastIndexOf("\n==TAIL==\n");
    const head = at < 0 ? body.stdout : body.stdout.slice(0, at);
    const tail = at < 0 ? "" : body.stdout.slice(at + 10);
    const { name, first } = read(kind, head, tail);
    const intent = name || first;
    const value = intent ? { intent, also: name && first ? first : null } : null;
    this.reads.set(file, { stamp, value });
    return value;
  }

  async sayAgy(cwd) {
    const db = `${home()}/.gemini/antigravity-cli/conversation_summaries.db`;
    const uriRaw = `file://${cwd}`;
    const uriEnc = encodeURI(uriRaw);
    const sqlLit = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const sql = `SELECT c.conversation_id, c.title, c.last_modified_time
      FROM conversation_summaries c, json_each(c.workspace_uris) w
      WHERE w.value = ${sqlLit(uriRaw)} OR w.value = ${sqlLit(uriEnc)}
      ORDER BY c.last_modified_time DESC LIMIT 1;`;
    const res = await exec("sqlite3", ["-readonly", "-json", db, sql], { timeout: 10000 });
    if (res.code !== 0) return null;

    let rows;
    try { rows = JSON.parse(res.stdout || "[]"); } catch { return null; }
    const row = rows[0];
    if (!row?.conversation_id) return null;

    const file = `${home()}/.gemini/antigravity-cli/brain/${row.conversation_id}/.system_generated/logs/transcript.jsonl`;
    const stamp = `${row.last_modified_time ?? ""}:${row.title ?? ""}`;
    const cached = this.reads.get(file);
    if (cached?.stamp === stamp) return cached.value;

    let first = null;
    const body = await exec("sh", ["-c", `[ -f "$1" ] && head -c ${HEAD} "$1"`, "sh", file], { timeout: 10000 });
    if (body.code === 0 && body.stdout) {
      first = read("agy", body.stdout, "").first;
    }

    const name = row.title?.trim() ? cut(tidy(row.title), 60) : null;
    const intent = name || first;
    const value = intent ? { intent, also: name && first && name !== first ? first : null } : null;
    this.reads.set(file, { stamp, value });
    return value;
  }
}
