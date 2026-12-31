// What a session is about, for the agents list: the name its agent gave the session, else the
// first thing the person asked it. Read from the agent's own transcript, never guessed.
//
// Pi, Claude Code, Codex and Antigravity keep session transcripts under the home folder:
//   pi      ~/.pi/agent/sessions/--<cwd>--/<start>_<id>.jsonl   (a session_info entry for /name)
//   claude  ~/.claude/projects/-<cwd>/<id>.jsonl
//   codex   ~/.codex/sessions/<y>/<m>/<d>/rollout-<start>_<id>.jsonl   (its meta holds the cwd)
//   agy     ~/.gemini/antigravity-cli/conversation_summaries.db -> brain/<id>/.system_generated/logs/transcript.jsonl
//
// Which session a terminal is on is decided by that terminal's agent process, not by the folder:
// one folder can hold many sessions (24 here), and "the newest file of the folder" would give
// every agent in that folder the newest session's name — a new session in a folder then renamed
// all its neighbours. So an agent's own start is the key:
//   - a file made when it started (its name carries the start time: pi and Codex) is its own;
//   - a resumed session is one that existed before the start and is written after it;
//   - and the answer is kept per terminal (localStorage) until that terminal's process changes,
//     so a sweep never moves a row to another session.
//
// Reading goes through `sh`: a mod's `fs/promises` has no stat and is held to the folders it
// declares, while `exec` runs with the user's own environment, as the agents' own folders need.
import { agents, terminals, hc, home, exec, checking, window, shared, setShared } from "herdr";

const REFRESH = 10000; // ms between sweeps; a file is only read again when it grew
const HEAD = 160 * 1024; // bytes from a session's start: the first ask
const TAIL = 16 * 1024; // bytes from its end: the last /name
const MAX = 120; // characters of an intent shown
// A session file and the process that made it start within this of each other: room for a slow
// start, too short to mistake a neighbour's session (made minutes apart) for it.
const NEAR = 120000;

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
const WRAPPERS = /<(skill|environment_context|user_instructions|permissions|INSTRUCTIONS|system-reminder|local-command-caveat|command-name|command-message|command-args)\b[^>]*>[\s\S]*?<\/\1>/gi;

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
    if (!raw) continue;
    const cleaned = String(raw).replace(WRAPPERS, " ");
    if (!cleaned.trim() || NOISE.test(cleaned)) continue;
    const text = tidy(cleaned);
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

// The start a session file's own name carries, in ms, or null when the name has no time in it.
// Pi: `2026-12-09T09-14-59-278Z_<id>.jsonl`, UTC. Codex: `rollout-2026-12-03T11-33-28-<id>.jsonl`,
// written in local time.
function nameStamp(file) {
  const base = String(file).split("/").pop() ?? "";
  let m = base.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?Z_/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], m[7] ? +m[7] : 0);
  m = base.match(/^rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return null;
}

// A timestamp an agent wrote (`2026-12-09 09:06:30.898676+00:00`), in ms.
function sqlStamp(value) {
  const m = String(value ?? "").match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?/);
  if (!m) return null;
  const ms = m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0;
  let t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], ms);
  const off = m[8];
  if (off && off !== "Z") {
    const o = off.match(/^([+-])(\d{2}):?(\d{2})$/);
    if (o) t -= (o[1] === "-" ? -1 : 1) * (+o[2] * 60 + +o[3]) * 60000;
  }
  return t;
}

// The session file an agent started with: the one made when it started, closest first.
function pickNear(list, start) {
  let best = null;
  for (const file of list) {
    const ts = nameStamp(file);
    if (ts == null) continue;
    const away = Math.abs(ts - start);
    if (away <= NEAR && (!best || away < best.away)) best = { file, away };
  }
  return best?.file ?? null;
}

// A resumed session: the newest file that already existed when the agent started.
function pickBefore(list, start) {
  let best = null;
  for (const file of list) {
    const ts = nameStamp(file);
    if (ts == null || ts > start + 2000) continue;
    if (!best || ts > best.ts) best = { file, ts };
  }
  return best?.file ?? null;
}

// All of an agent's intents, swept off the UI thread and kept until its session file grows.
export class Intents {
  constructor() {
    this.byAddress = new Map(); // address -> { intent, also }
    this.reads = new Map(); // session file -> { stamp, value }
    this.bound = Intents.load(); // terminal address -> { pid, kind, file | id }
    this.busy = false;
  }

  // Which session each terminal is on, kept across restarts: a terminal's process id is the
  // only thing that has to change for a new session.
  static load() {
    try {
      const v = JSON.parse(localStorage.getItem("sessions") ?? "{}");
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  }

  save() {
    if (checking()) return;
    try { localStorage.setItem("sessions", JSON.stringify(this.bound)); } catch { /* not fatal */ }
  }

  bind(address, entry) {
    if (!(entry?.pid > 0)) return;
    const old = this.bound[address];
    if (old && old.pid === entry.pid && old.kind === entry.kind && old.file === entry.file && old.id === entry.id) return;
    this.bound[address] = entry;
    this.save();
  }

  unbind(address) {
    if (!(address in this.bound)) return;
    delete this.bound[address];
    this.save();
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
        const live = terminals().filter((t) => t.state === "live" && !t.address.includes("/"));
        const local = new Set(live.map((t) => t.address));
        const next = new Map();
        for (const a of agents()) {
          const kind = kindOf(a);
          if (!local.has(a.address) || !kind) continue;
          const found = await this.say(a, kind).catch(() => null);
          if (found) next.set(a.address, found);
        }
        this.byAddress = next;
        const nextObj = Object.fromEntries(next);
        if (JSON.stringify(nextObj) !== JSON.stringify(shared("ac-agents.intents") ?? {})) {
          setShared("ac-agents.intents", nextObj);
        }
        // Forget terminals that are gone, so their bindings don't pile up.
        let dropped = false;
        for (const k of Object.keys(this.bound)) {
          if (local.has(k)) continue;
          delete this.bound[k];
          dropped = true;
        }
        if (dropped) this.save();
      } finally {
        this.busy = false;
      }
      cx.notify();
    });
  }

  // When the agent's program started, in ms. `etime` is the elapsed time, which needs no locale
  // and no calendar: ps prints it as `MM:SS`, `HH:MM:SS` or `dd-HH:MM:SS`.
  async startedAt(pid) {
    const r = await exec("ps", ["-p", String(pid), "-o", "etime="], { timeout: 8000 });
    if (r.code !== 0) return 0;
    const m = r.stdout.trim().match(/^(?:(\d+)-)?(\d+):(\d+)(?::(\d+))?$/);
    if (!m) return 0;
    const days = +(m[1] ?? 0);
    const secs = m[4] == null ? +m[2] * 60 + +m[3] : +m[2] * 3600 + +m[3] * 60 + +m[4];
    return Date.now() - (days * 86400 + secs) * 1000;
  }

  async listFiles(dir, flag) {
    const r = await exec("sh", ["-c", `ls ${flag} "$1"/*.jsonl 2>/dev/null || true`, "sh", dir], { timeout: 15000 });
    if (r.code !== 0) return [];
    return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  }

  // A file's growth: mtime (seconds) and size, so a rewritten tail is read again.
  async statOf(file) {
    const r = await exec("sh", ["-c", `stat -f '%m:%z' "$1" 2>/dev/null || stat -c '%Y:%s' "$1" 2>/dev/null`, "sh", file], { timeout: 8000 });
    const stamp = r.code === 0 ? r.stdout.trim() : "";
    const secs = Number(stamp.split(":")[0]);
    return { stamp, mtime: Number.isFinite(secs) && secs > 0 ? secs * 1000 : 0 };
  }

  // Resume flags in an agent's command line, if any.
  resumeHint(argv) {
    const args = Array.isArray(argv) ? argv.map(String) : [];
    let id = null;
    let cont = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-c" || a === "--continue" || a === "-r" || a === "--resume") cont = true;
      const eq = a.match(/^--(?:session|resume)=(.+)$/);
      if (eq?.[1]) { id = eq[1]; cont = true; continue; }
      if ((a === "--session" || a === "--resume" || a === "-r") && args[i + 1] && !args[i + 1].startsWith("-")) {
        id = args[i + 1];
        cont = true;
      }
    }
    return { id, cont };
  }

  // Pi and Claude Code, by folder: oldest first, so a resumed session can be found by time.
  async folderFile(address, kind, cwd, pid, start, argv) {
    const prev = this.bound[address];
    const same = pid > 0 && prev && prev.pid === pid && prev.kind === kind;
    const dir = kind === "pi"
      ? `${home()}/.pi/agent/sessions/--${cwd.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`
      : `${home()}/.claude/projects/${cwd.replace(/[^A-Za-z0-9_-]/g, "-")}`;
    // Claude Code names its files by id, with no time in them: newest first.
    const newestFirst = kind !== "pi";
    const list = await this.listFiles(dir, newestFirst ? "-1t" : "-1");
    if (!list.length) return null;

    if (same && prev.file && list.includes(prev.file)) {
      const prevCreated = newestFirst ? null : nameStamp(prev.file);
      if (!start || prevCreated == null || prevCreated <= start + NEAR) return prev.file;
      this.unbind(address);
    }
    const { id: resumeId, cont: hasContinue } = this.resumeHint(argv);
    if (resumeId) {
      const matched = list.find((f) => f.includes(resumeId));
      if (matched) {
        this.bind(address, { pid, kind, file: matched });
        return matched;
      }
      if (resumeId.includes("/")) {
        const { mtime } = await this.statOf(resumeId);
        if (mtime > 0) {
          this.bind(address, { pid, kind, file: resumeId });
          return resumeId;
        }
      }
    }
    if (!newestFirst) {
      // A session made when it started, else one resumed (written after it started, or already
      // there with a resume flag), never a neighbour's or an unrelated old session.
      const near = start ? pickNear(list, start) : null;
      if (near) {
        this.bind(address, { pid, kind, file: near });
        return near;
      }
    }
    const newest = newestFirst ? list[0] : [...list].sort((x, y) => (nameStamp(y) ?? 0) - (nameStamp(x) ?? 0))[0];
    if (!newest) return null;
    if (start) {
      const { mtime } = await this.statOf(newest);
      if (mtime >= start - 2000) {
        const created = newestFirst ? null : nameStamp(newest);
        if (created == null || created <= start + NEAR) {
          this.bind(address, { pid, kind, file: newest });
          return newest;
        }
      }
      if (hasContinue) {
        const picked = newestFirst ? newest : (pickBefore(list, start) ?? newest);
        this.bind(address, { pid, kind, file: picked });
        return picked;
      }
      return null;
    }
    return newest;
  }

  // Codex files by date, not by folder: the ones started with this agent, else those of its folder.
  async codexFile(address, cwd, pid, start, argv) {
    const r = await exec("sh", ["-c", `ls -1t "$HOME"/.codex/sessions/*/*/*/*.jsonl 2>/dev/null | head -200 || true`], { timeout: 20000 });
    const list = r.code === 0 ? r.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
    if (!list.length) return null;

    const prev = this.bound[address];
    if (pid > 0 && prev && prev.pid === pid && prev.kind === "codex" && prev.file && list.includes(prev.file)) return prev.file;

    const { id: resumeId, cont: hasContinue } = this.resumeHint(argv);
    if (resumeId) {
      const matched = list.find((f) => f.includes(resumeId));
      if (matched) {
        this.bind(address, { pid, kind: "codex", file: matched });
        return matched;
      }
    }

    const near = start ? pickNear(list, start) : null;
    const tries = near ? [near, ...list.slice(0, 80).filter((f) => f !== near)] : list.slice(0, 80);
    for (const file of tries) {
      const head = await exec("sh", ["-c", `head -c 4096 "$1" 2>/dev/null || true`, "sh", file], { timeout: 15000 });
      if (!head.stdout.includes(`"cwd":"${cwd}"`)) continue;
      if (file !== near && start && !hasContinue) {
        const { mtime } = await this.statOf(file);
        if (mtime < start - 2000) continue;
      }
      this.bind(address, { pid, kind: "codex", file });
      return file;
    }
    return null;
  }

  // Exact Antigravity conversation held open by `pid`, via its lock/db/brain path.
  async agyIdOfPid(pid) {
    if (!(pid > 0)) return null;
    const r = await exec("lsof", ["-Fn", "-p", String(pid)], { timeout: 5000 });
    if (r.code !== 0) return null;
    for (const line of r.stdout.split("\n")) {
      if (!line.startsWith("n")) continue;
      const m = line.match(/\/\.gemini\/antigravity-cli\/(?:presence\/([0-9a-f-]+)\.lock|conversations\/([0-9a-f-]+)\.db|brain\/([0-9a-f-]+)(?:\/|$))/i);
      if (m) return m[1] || m[2] || m[3];
    }
    return null;
  }

  // Antigravity keeps conversations in one database: match by open lock/db first, else workspace + time.
  async agyFile(address, cwd, pid, start) {
    const db = `${home()}/.gemini/antigravity-cli/conversation_summaries.db`;
    const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

    const liveId = await this.agyIdOfPid(pid);
    if (liveId) {
      const sql = `PRAGMA query_only=ON; SELECT conversation_id, title, last_modified_time
        FROM conversation_summaries WHERE conversation_id = ${lit(liveId)} LIMIT 1;`;
      const res = await exec("sqlite3", ["-json", db, sql], { timeout: 10000 });
      if (res.code === 0) {
        try {
          const rows = JSON.parse(res.stdout || "[]");
          if (rows?.[0]?.conversation_id) {
            this.bind(address, { pid, kind: "agy", id: rows[0].conversation_id });
            return rows[0];
          }
        } catch { /* fall through */ }
      }
    }

    const uriRaw = `file://${cwd}`;
    const uriEnc = encodeURI(uriRaw);
    const sql = `PRAGMA query_only=ON; SELECT c.conversation_id, c.title, c.last_modified_time
      FROM conversation_summaries c, json_each(c.workspace_uris) w
      WHERE w.value = ${lit(uriRaw)} OR w.value = ${lit(uriEnc)}
      ORDER BY c.last_modified_time DESC LIMIT 50;`;
    const res = await exec("sqlite3", ["-json", db, sql], { timeout: 10000 });
    if (res.code !== 0) return null;
    let rows;
    try { rows = JSON.parse(res.stdout || "[]"); } catch { return null; }
    if (!Array.isArray(rows) || !rows.length) return null;

    const prev = this.bound[address];
    if (pid > 0 && prev && prev.pid === pid && prev.kind === "agy" && prev.id) {
      const kept = rows.find((row) => row.conversation_id === prev.id);
      if (kept) return kept;
    }
    // Rows are newest first: only pick a row modified near or after the process started.
    let picked = null;
    if (start) {
      let near = null;
      for (const row of rows) {
        const ts = sqlStamp(row.last_modified_time);
        if (ts == null) continue;
        const away = Math.abs(ts - start);
        if (away <= NEAR && (!near || away < near.away)) near = { row, away };
      }
      picked = near?.row ?? rows.find((row) => (sqlStamp(row.last_modified_time) ?? 0) >= start - 2000) ?? null;
    } else {
      picked = rows[0];
    }
    if (!picked?.conversation_id) return null;
    this.bind(address, { pid, kind: "agy", id: picked.conversation_id });
    return picked;
  }

  // One agent: where its program runs, which session that is, and what it says.
  async say(a, kind) {
    const got = await hc(["get", a.address, "--json"]);
    if (got.code !== 0) return null;
    let terminal;
    try { terminal = JSON.parse(got.stdout); } catch { return null; }
    if (terminal.labels?.source === "lark-inbox") {
      this.unbind(a.address);
      return null;
    }
    const foreground = terminal.foreground ?? {};
    const argv = [
      ...(Array.isArray(foreground.argv) ? foreground.argv : []),
      ...(Array.isArray(terminal.argv) ? terminal.argv : []),
    ];
    const cwd = String(foreground.cwd ?? terminal.cwd ?? "").replace(/\/+$/, "");
    if (!cwd || cwd === "/") return null;
    const pid = Number(foreground.pid ?? 0) || 0;
    const prev = this.bound[a.address];
    if (prev && (prev.kind !== kind || (pid > 0 && prev.pid !== pid))) this.unbind(a.address);
    const start = pid ? await this.startedAt(pid) : 0;

    if (kind === "agy") {
      const row = await this.agyFile(a.address, cwd, pid, start).catch(() => null);
      if (!row) return null;
      return this.agyValue(row);
    }

    const file = kind === "codex"
      ? await this.codexFile(a.address, cwd, pid, start, argv).catch(() => null)
      : await this.folderFile(a.address, kind, cwd, pid, start, argv).catch(() => null);
    if (!file) return null;

    const { stamp } = await this.statOf(file).catch(() => ({ stamp: "" }));
    const cached = this.reads.get(file);
    if (stamp && cached?.stamp === stamp) return cached.value;

    const body = await exec("sh", ["-c", `head -c ${HEAD} "$1"; printf '\\n==TAIL==\\n'; tail -c ${TAIL} "$1"`, "sh", file], { timeout: 20000 });
    if (body.code !== 0) return null;
    const at = body.stdout.lastIndexOf("\n==TAIL==\n");
    const head = at < 0 ? body.stdout : body.stdout.slice(0, at);
    const tail = at < 0 ? "" : body.stdout.slice(at + 10);
    const { name, first } = read(kind, head, tail);
    const intent = name || first;
    const value = intent ? { intent, also: name && first ? first : null } : null;
    this.keep(file, stamp, value);
    return value;
  }

  // Antigravity's title is the DB's, its first ask the transcript's.
  async agyValue(row) {
    const file = `${home()}/.gemini/antigravity-cli/brain/${row.conversation_id}/.system_generated/logs/transcript.jsonl`;
    const stamp = `${row.last_modified_time ?? ""}:${row.title ?? ""}`;
    const cached = this.reads.get(file);
    if (cached?.stamp === stamp) return cached.value;

    let first = null;
    const body = await exec("sh", ["-c", `[ -f "$1" ] && head -c ${HEAD} "$1"`, "sh", file], { timeout: 10000 });
    if (body.code === 0 && body.stdout) first = read("agy", body.stdout, "").first;

    const name = row.title?.trim() ? cut(tidy(row.title), 60) : null;
    const intent = name || first;
    const value = intent ? { intent, also: name && first && name !== first ? first : null } : null;
    this.keep(file, stamp, value);
    return value;
  }

  // Remembered reads, capped: sessions only accumulate.
  keep(file, stamp, value) {
    this.reads.set(file, { stamp, value });
    if (this.reads.size > 256) this.reads.delete(this.reads.keys().next().value);
  }
}
