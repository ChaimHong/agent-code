import { div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { exec, hc, theme, settings, window, checking, setShared } from "herdr";
import { stripJSONC, expand, term, launchScript } from "./services-model.js";

// The Services view draws a project's own run configurations — the list VS Code's Run and Debug
// panel shows — with the selected one's output under it. Nothing about a project lives here: it
// is found next to the code being looked at, nearest first, in one of two files:
//
//   <repo>/.agents/services.json   a runner this view calls: list / start / stop / restart
//   <repo>/.herdr/services.json    the same, for a project that keeps no .agents folder
//   <repo>/.vscode/launch.json     VS Code's own: Go launch configurations, without a debugger
//
// The nearest of those wins, and a runner beats launch.json in the same folder. A runner knows
// its project best, so it is asked first. What it must answer:
//   list    → { "branch": "develop", "dir": "/…",
//               "services": [ { "name": "gameserver1", "state": "running", "pid": 4021,
//                               "log": "/…/run/gameserver1.log", "ports": { "hapiPort": "9101" } } ] }
//   start   → "<name>" is appended to the argv;  stop / restart likewise
//
// launch.json needs no runner. A config's program, buildFlags, args and env become one shell
// command, run in a herdr terminal that outlives this panel (`hc run --bg`), stopped with
// `hc kill`; its output is that terminal's screen, so a service that died keeps what it said.
// That terminal runs the person's own shell (-lic), not `sh`: a build needs the PATH their
// .zshrc sets up, which a bare `sh -c` does not have.

// A project keeps its services beside the code, in the folder it already has for agents, or in
// VS Code's own: the nearest of these wins, in this order within one folder.
const RUNNER_FILES = [".agents/services.json", ".herdr/services.json"];
const LAUNCH_FILE = ".vscode/launch.json";
const CONFIG_FILES = [...RUNNER_FILES, LAUNCH_FILE];
const STATUS_MS = 3000; // how often the services are asked about
const LOG_MS = 1200; // how often the selected one's output is read
const DISCOVER_MS = 15000; // how often the files above are looked for again
// Per space: the row it had selected and the folder that answered for it. Services belong to a
// space the way its editor tabs do — enter another one and its own list comes back.
const STORE_KEY = "ac-workspace.services";

// What this view can run: a Go launch (a build and an executable). Anything needing an adapter of
// its own (delve's protocol, a browser) is left out rather than run wrong.
const runnable = (c) => Boolean(c) && typeof c.name === "string" && c.type === "go" && (c.request ?? "launch") === "launch";

const reason = (text) => (text ?? "").trim().split("\n")[0].replace(/^Error:\s*/, "");
const short = (path) => String(path ?? "").replace(/^\/Users\/[^/]+/, "~");

// The nearest folder above `folder` that holds one of `files`, and which one. One shell loop: a
// mod has no directory listing of its own, and this is one round trip per folder instead of one
// per level. Every name is tried in the same folder before walking up, so the order above decides
// between two files kept side by side.
const WALK = 'd="$1"; shift; while :; do for f in "$@"; do [ -f "$d/$f" ] && { printf "%s\t%s" "$d" "$f"; exit 0; }; done; [ "$d" = "/" ] && exit 1; d=$(dirname "$d"); done';

async function findConfig(folder) {
  if (!folder) return null;
  try {
    const r = await exec("sh", ["-c", WALK, "sh", folder, ...CONFIG_FILES], { timeout: 5000 });
    const [root, rel] = r.stdout.trim().split("\t");
    return r.code === 0 && root && rel ? { root, rel } : null;
  } catch {
    return null;
  }
}

export class Services {
  // `host` supplies what only the workspace knows: the folder its view is about, and whether
  // this view is the one on screen (a hidden copy keeps its timers, so they check first).
  init(cx, host) {
    this.host = host ?? {};
    this.backend = null; // { kind: "runner" | "launch", root, file, config, branch }
    this.found = null; // { folder, at } of the last look for those files
    this.status = null;
    this.error = null;
    this.folder = null;
    this.sel = "";
    this.lines = [];
    this.logFor = null;
    this.follow = true;
    this.scrollToEnd = false;
    this.busy = {};
    this.scroll = ScrollHandle.new();
    this.shell = null;
    // Bumped whenever the space (or the folder) changes: an answer that arrives for the old one
    // must not be written back — a reader of another space's folder would show its services here.
    this.gen = 0;
    // Timers belong to the copy's own cx: one registered inside cx.spawn dies with that task,
    // which would leave this view frozen on its first read.
    if (checking()) return;
    cx.timer.every(STATUS_MS, (cx) => this.refresh(cx));
    cx.timer.every(LOG_MS, (cx) => this.readLog(cx));
    this.enter(this.host.space?.(), cx);
  }

  // The space changed (or this is the first one): bring back what that space had, and read its
  // services again. The workspace calls this from switchSpace(), which runs inside render(), so
  // nothing here may notify synchronously.
  enter(space, cx) {
    if (this.space === space) return;
    this.gen++;
    this.space = space;
    this.sel = this.read("selected", "");
    this.folder = this.read("folder", null);
    this.status = null;
    this.error = null;
    this.lines = [];
    this.logFor = null;
    this.found = null;
    this.busy = {};
    if (checking()) return;
    cx.spawn(async (cx) => {
      await this.discover(cx);
      this.refresh(cx);
      cx.notify();
    });
  }

  // A space's own little store: one JSON blob, so a space that is gone leaves nothing behind
  // but its own key.
  read(name, fallback) {
    try {
      const all = JSON.parse(localStorage.getItem(`${STORE_KEY}:${this.space}`) ?? "{}");
      return all?.[name] ?? fallback;
    } catch {
      return fallback;
    }
  }

  write(name, value) {
    try {
      const key = `${STORE_KEY}:${this.space}`;
      const all = JSON.parse(localStorage.getItem(key) ?? "{}") ?? {};
      all[name] = value;
      localStorage.setItem(key, JSON.stringify(all));
    } catch {
      /* the picks just do not survive */
    }
  }

  shown() {
    return this.host.shown?.() !== false;
  }

  // The folders worth asking, best first: the one this panel is about, then the one that
  // answered last time (a space elsewhere on the machine still shows the services it had).
  candidates() {
    const out = [];
    const add = (p) => { if (p && !out.includes(p)) out.push(p); };
    add(this.host.folder?.()); // the folder the panel is looking at (the focused terminal)
    add(this.host.spaceFolder?.()); // that space's own folder: a terminal cd'd elsewhere still counts
    add(this.folder); // what answered for this space last time
    return out;
  }

  // Look for a runner or a launch file beside the code, at most every DISCOVER_MS. Every
  // candidate folder is tried in turn and only a file that can actually run something counts:
  // a repository whose launch.json has no Go configuration (a Unity client) keeps looking, so an
  // xxd2025 space still finds the server's runner from the client's folder.
  async discover(cx) {
    const folders = this.candidates();
    const key = folders.join("|");
    const now = Date.now();
    if (this.found && this.found.key === key && now - this.found.at < DISCOVER_MS) return;
    this.found = { key, at: now };
    this.skipped = null;
    // A new generation per look: whatever was still in flight for the last key is now stale.
    const gen = ++this.gen;
    for (const folder of folders) {
      const found = await findConfig(folder);
      if (found && (await this.tryAdopt(found.root, found.rel, cx, gen))) return;
      if (gen !== this.gen) return;
    }
    if (gen !== this.gen) return;
    this.available(false);
    this.backend = null;
    this.status = null;
    this.error = null;
    cx.notify();
  }

  // Adopt the file found above `folder` if it can run something. One that cannot (bad JSON, no
  // runnable configuration) is remembered in `skipped` and the next candidate folder is asked.
  async tryAdopt(root, rel, cx, gen) {
    const kind = rel === LAUNCH_FILE ? "launch" : "runner";
    if (gen !== this.gen) return false;
    const file = `${root}/${rel}`;
    let config;
    try {
      const r = await exec("cat", [file], { timeout: 5000 });
      if (r.code !== 0) throw new Error(reason(r.stderr) || `cannot read ${file}`);
      config = JSON.parse(stripJSONC(r.stdout));
    } catch (e) {
      this.skipped = `${short(file)}: ${String(e?.message ?? e)}`;
      return false;
    }
    if (kind === "launch" && !(config.configurations ?? []).some(runnable)) {
      this.skipped = `${short(file)}: no Go launch configuration`;
      return false;
    }
    if (kind === "runner" && !Array.isArray(config.list)) {
      this.skipped = `${short(file)}: "list" must be an argv array`;
      return false;
    }
    let branch = "";
    try {
      branch = (await exec("git", ["branch", "--show-current"], { cwd: root, timeout: 5000 })).stdout.trim();
    } catch {
      /* a folder that is not a repository: the header just shows the folder */
    }
    if (gen !== this.gen) return false;
    // A different project: what was selected and shown belonged to the old one.
    if (this.fileKey !== file) {
      this.fileKey = file;
      this.lines = [];
      this.logFor = null;
    }
    this.backend = { kind, root, file, config, branch };
    this.error = null;
    this.available(true);
    cx.notify();
    return true;
  }

  // ---- what is up -----------------------------------------------------------

  refresh(cx) {
    // Poll while the window is presenting, even without the keyboard: a panel that froze the
    // moment you looked elsewhere would show a service as running long after it died.
    if (window()?.visible === false || !this.shown()) return;
    if (!this.backend) {
      cx.spawn(async (cx) => { await this.discover(cx); cx.notify(); });
      return;
    }
    if (this.backend.kind === "runner") return this.listRunner(cx);
    return this.listLaunch(cx);
  }

  // A runner is asked in the folder this panel is about, so it answers for that branch's own
  // configuration; the folder that answered is remembered for spaces that are not the repo.
  listRunner(cx) {
    const [cmd, ...args] = this.backend.config.list ?? [];
    if (!cmd) {
      this.error = `${short(this.backend.file)}: "list" must be an argv array`;
      return;
    }
    const folders = this.candidates();
    const gen = this.gen;
    cx.spawn(async (cx) => {
      let failure = null;
      for (const folder of folders) {
        try {
          const r = await exec(cmd, args, { cwd: folder, timeout: 20000 });
          if (r.code !== 0) {
            failure = reason(r.stderr || r.stdout) || `${cmd} exited ${r.code}`;
            continue;
          }
          if (gen !== this.gen) return;
          this.status = JSON.parse(r.stdout);
          this.error = null;
          if (this.folder !== folder) {
            this.folder = folder;
            this.write("folder", folder);
          }
          this.ensureSelection();
          cx.notify();
          return;
        } catch (e) {
          failure = String(e?.message ?? e);
        }
      }
      if (gen !== this.gen) return;
      this.status = null;
      this.error = failure;
      cx.notify();
    });
  }

  // launch.json says what can run; herdr's own terminals say which of them do.
  listLaunch(cx) {
    const configs = this.launchConfigs();
    const gen = this.gen;
    cx.spawn(async (cx) => {
      let live = new Set();
      try {
        const r = await hc(["ls", "--json"]);
        if (r.code === 0) {
          const parsed = JSON.parse(r.stdout);
          live = new Set((parsed.terminals ?? []).map((t) => t.name).filter(Boolean));
        }
      } catch {
        /* no core: nothing is up */
      }
      if (gen !== this.gen) return;
      this.status = {
        branch: this.backend.branch,
        dir: this.backend.root,
        services: configs.map((c) => ({
          name: c.name,
          state: live.has(term(c.name)) ? "running" : "stopped",
          pid: 0,
          log: null,
          ports: null,
        })),
      };
      this.error = null;
      this.ensureSelection();
      cx.notify();
    });
  }

  // The launch configurations this view can run: Go launches, which turn into a build and an
  // executable. Anything needing an adapter of its own (delve's protocol, a browser) is left
  // out rather than run wrong.
  launchConfigs() {
    const list = this.backend?.config?.configurations ?? [];
    return list
      .filter(runnable)
      .map((c) => ({
        name: c.name,
        program: expand(c.program ?? "${workspaceFolder}", this.backend.root),
        buildFlags: String(c.buildFlags ?? ""),
        output: c.output ? expand(c.output, this.backend.root) : null,
        args: (c.args ?? []).map((a) => expand(a, this.backend.root)),
        env: c.env ?? {},
      }));
  }

  ensureSelection() {
    const list = this.status?.services ?? [];
    if (!list.length) return;
    if (list.some((s) => s.name === this.sel)) return;
    this.select((list.find((s) => s.state === "running") ?? list[0]).name);
  }

  select(name) {
    if (this.sel === name) return;
    this.sel = name;
    this.lines = [];
    this.logFor = null;
    this.write("selected", name);
  }

  // ---- the selected one's output --------------------------------------------

  readLog(cx) {
    if (window()?.visible === false || !this.shown()) return;
    const svc = this.status?.services?.find((s) => s.name === this.sel);
    if (!svc) return;
    // A launch.json service keeps its output in its own terminal, finished or not: that is
    // where the reason it died is.
    const source = svc.log ?? (this.backend?.kind === "launch" ? term(svc.name) : null);
    if (!source) {
      if (this.lines.length) {
        this.lines = [];
        this.logFor = null;
        cx.notify();
      }
      return;
    }
    if (source !== this.logFor) {
      this.logFor = source;
      this.lines = [];
    }
    const lines = this.backend?.config?.logLines ?? 600;
    const gen = this.gen;
    cx.spawn(async (cx) => {
      let out = null;
      try {
        const r = svc.log
          ? await exec("tail", ["-n", String(lines), svc.log], { timeout: 10000 })
          : await hc(["read", source, "--lines", String(Math.min(lines, 600))]);
        if (r.code === 0) out = r.stdout;
      } catch {
        /* not there yet */
      }
      if (out === null || gen !== this.gen) return;
      const next = out.replace(/\s+$/, "").split("\n");
      if (next.length === this.lines.length && next[next.length - 1] === this.lines[this.lines.length - 1]) return;
      this.lines = next;
      this.scrollToEnd = this.follow;
      cx.notify();
    });
  }

  // ---- start, stop, restart -------------------------------------------------

  act(name, verb, cx) {
    if (this.busy[name] || !this.backend) return;
    this.busy[name] = verb;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (this.backend.kind === "runner") await this.runRunner(name, verb);
        else await this.runLaunch(name, verb);
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.busy[name] = null;
      this.found = null; // look again and ask again, so the row and the log agree with it
      await this.discover(cx);
      this.refresh(cx);
      cx.notify();
    });
  }

  async runRunner(name, verb) {
    const argv = this.backend.config[verb];
    if (!Array.isArray(argv)) throw new Error(`no "${verb}" argv in ${short(this.backend.file)}`);
    const folder = this.folder ?? this.candidates()[0];
    const [cmd, ...args] = argv;
    const r = await exec(cmd, [...args, name], { cwd: folder, timeout: 300000 });
    if (r.code !== 0) throw new Error(reason(r.stderr || r.stdout) || `${cmd} exited ${r.code}`);
  }

  async runLaunch(name, verb) {
    const config = this.launchConfigs().find((c) => c.name === name);
    if (!config && verb !== "stop") throw new Error(`no launch configuration named ${name}`);
    const address = term(name);
    if (verb !== "start") {
      // A finished terminal keeps its screen; `hc rm` only clears the name for the next start.
      await hc(["kill", address]).catch(() => {});
      await hc(["rm", address]).catch(() => {});
      if (verb === "stop") return;
    }
    const script = launchScript(config, this.backend.root, name);
    const shell = await this.shellName();
    const r = await hc(["run", "--bg", "--no-parent", "--name", address, "--cwd", this.backend.root, "--",
      shell, "-lic", script]);
    if (r.code !== 0) throw new Error(reason(r.stderr || r.stdout) || `hc run exited ${r.code}`);
  }

  // The person's own shell: a login+interactive one has the PATH their rc files build (gvm, brew,
  // ~/scripts), which is what a launch configuration expects and a bare `sh -c` does not have.
  async shellName() {
    if (this.shell) return this.shell;
    let base = "sh";
    try {
      const r = await exec("sh", ["-c", 'printf "%s" "${SHELL:-/bin/sh}"'], { timeout: 5000 });
      const name = r.stdout.trim().split("/").pop() ?? "";
      if (/^(zsh|bash|ksh|dash|fish)$/.test(name)) base = name;
    } catch {
      /* a machine without $SHELL: sh is all we can claim */
    }
    this.shell = base;
    return base;
  }

  // ---- the view -------------------------------------------------------------

  head(t, list, cx) {
    const running = list.filter((s) => s.state === "running").length;
    const title = this.backend?.config?.title ?? this.backend?.config?.name ?? "Services";
    const where = this.backend
      ? this.backend.kind === "launch" ? this.backend.branch || this.backend.root.split("/").pop() : this.status?.branch ?? this.backend.branch
      : "";
    return h_flex().h(34).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border)
      .child(div().flex_none().text_size(11).font_semibold().text_color(t.muted).child(String(title).toUpperCase()))
      .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(where))
      .when(Boolean(this.backend), (el) => el.tooltip(`${short(this.backend.file)}\n${short(this.status?.dir ?? this.backend.root)}`))
      .child(div().flex_none().text_size(10).text_color(t.dim).child(this.status ? `${running}/${list.length}` : ""))
      .child(this.button(t, "refresh", "Refresh", "mods/ac-workspace/icons/refresh.svg", (ecx) => {
        this.found = null;
        this.discover(ecx);
        this.refresh(ecx);
      }));
  }

  button(t, id, label, icon, action) {
    return div().id(id).size(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
      .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(label).accessibility_label(label)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        action(cx);
      }).child(svg(icon).size(13));
  }

  // The runner's verbs have no icons in this set; a glyph reads faster than three similar ones.
  glyph(t, id, label, glyph, color, action) {
    return div().id(id).h(20).min_w(20).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
      .text_size(11).text_color(color ?? t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(label).accessibility_label(label)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        action(cx);
      }).child(glyph);
  }

  row(t, s) {
    const running = s.state === "running";
    const busy = this.busy[s.name];
    const selected = s.name === this.sel;
    const port = s.ports ? String(Object.values(s.ports)[0] ?? "") : "";
    return h_flex().id(`svc-${s.name}`).h(26).mx(6).px(6).rounded(6).gap(7).flex_none().items_center().cursor_pointer()
      .when(selected, (el) => el.bg(t.selected))
      .hover((st) => st.bg(t.hover))
      .on_hover((on, cx) => {
        this.hovered = on ? s.name : this.hovered === s.name ? null : this.hovered;
        cx.notify();
      })
      .on_click((_e, cx) => {
        this.select(s.name);
        this.readLog(cx);
        cx.notify();
      })
      .child(div().flex_none().w(9).text_size(8.5).text_color(running ? t.ansi2 : t.dim)
        .child(busy ? div().frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"], 90) : running ? "●" : "○"))
      .child(div().flex_1().min_w(0).truncate().text_color(selected || running ? t.foreground : t.muted).child(s.name))
      .child(div().flex_none().text_size(10).text_color(t.dim).child(port))
      .child(this.glyph(t, `svc-${s.name}-go`, running ? "Stop" : "Start", running ? "■" : "▶",
        running ? t.muted : t.ansi2, (ecx) => this.act(s.name, running ? "stop" : "start", ecx)))
      .when(running, (el) => el.child(this.glyph(t, `svc-${s.name}-restart`, "Restart", "↻",
        t.muted, (ecx) => this.act(s.name, "restart", ecx))));
  }

  render(cx) {
    const t = theme();
    const mono = settings().font_family ?? "JetBrains Mono";
    const list = this.status?.services ?? [];
    if (this.scrollToEnd && this.lines.length) {
      this.scroll.scroll_to_item(this.lines.length - 1);
      this.scrollToEnd = false;
    }
    return v_flex().size_full().min_h(0).child(this.head(t, list, cx)).child(this.body(t, list)).child(this.log(t, mono));
  }

  body(t, list) {
    if (!this.backend) {
      return v_flex().flex_none().px(12).py(10).gap(5)
        .child(div().text_size(11).text_color(t.muted).child("No run configuration here"))
        .child(div().text_size(10.5).text_color(t.dim).child(`${RUNNER_FILES[0]} (a runner: list / start / stop / restart)`))
        .child(div().text_size(10.5).text_color(t.dim).child(`or ${LAUNCH_FILE} (VS Code's own, Go only)`))
        .when(Boolean(this.error ?? this.skipped), (el) => el.child(div().text_size(10.5).text_color(this.error ? t.ansi1 : t.dim).child(this.error ?? this.skipped)))
        .child(div().text_size(10.5).text_color(t.dim)
          .child(`Looked in ${this.candidates().map(short).join(", ") || "no folder"}.`));
    }
    if (!this.status) {
      return v_flex().flex_none().px(12).py(10).gap(4)
        .child(div().text_size(11).text_color(t.muted).child(this.error ?? "Asking the runner…"));
    }
    if (!list.length) {
      return v_flex().flex_none().px(12).py(10)
        .child(div().text_size(10.5).text_color(t.dim).child(`Nothing runnable in ${short(this.backend.file)}`));
    }
    return v_flex().flex_none().py(4).children(list.map((s) => this.row(t, s)));
  }

  logHead(t, mono, svc) {
    return h_flex().h(26).flex_none().px(10).gap(6).items_center()
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(10.5).text_color(t.muted).child(svc?.name ?? this.sel))
      .when(Boolean(svc?.log), (el) => el.tooltip(short(svc.log)))
      .child(this.button(t, "svc-follow", this.follow ? "Stop following" : "Follow the end",
        `mods/ac-workspace/icons/${this.follow ? "chevron-down" : "chevron-right"}.svg`,
        (ecx) => { this.follow = !this.follow; ecx.notify(); }));
  }

  log(t, mono) {
    const svc = this.status?.services?.find((s) => s.name === this.sel);
    if (!this.lines.length) {
      const hint = !this.status ? "—"
        : svc?.state === "running" ? "Waiting for output…"
        : "Nothing logged yet: start it with the button above.";
      return v_flex().flex_1().min_h(0).border_t(1).border_color(t.border)
        .child(this.logHead(t, mono, svc))
        .child(div().flex_1().min_h(0).px(10).py(6).gap(4).text_size(10.5).text_color(t.dim)
          .when(Boolean(this.error), (el) => el.child(div().text_color(t.ansi1).child(this.error)))
          .child(hint));
    }
    // Wrapped, not scrolled sideways: the sidebar is narrow, and half a line at a time is worse
    // than a long line taking three.
    return v_flex().flex_1().min_h(0).border_t(1).border_color(t.border)
      .child(this.logHead(t, mono, svc))
      .child(div().flex_1().min_h(0).px(8).py(4).overflow_y_scrollbar().track_scroll(this.scroll)
        .font_family(mono).text_size(10.5).cursor_text()
        .children(this.lines.map((line) => div().text_color(this.color(t, line)).child(line === "" ? " " : line))));
  }

  // Errors and warnings stand out; the rest stays quiet so a long log reads as texture.
  color(t, line) {
    if (/panic|\bERROR\b|\bfailed\b/i.test(line)) return t.ansi1;
    if (/\bWARN\b/i.test(line)) return t.ansi3;
    return t.muted;
  }
}
