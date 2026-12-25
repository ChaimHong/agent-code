import { appHome, exec, window } from "herdr";

const POLL_MS = 1000;

export class BgTasks {
  constructor() {
    this.items = [];
    this.busy = false;
  }

  start(cx) {
    this.scan(cx);
    cx.timer.every(POLL_MS, () => this.scan(cx));
  }

  async scan(cx) {
    if (this.busy || window()?.visible === false) return;
    this.busy = true;
    try {
      const dir = `${appHome()}/data/bg-tasks`;
      const res = await exec("sh", [
        "-c",
        'd="$1"; [ -d "$d" ] || exit 0; for f in "$d"/*.json; do [ -f "$f" ] && cat "$f" && printf "\\n---BG_TASK_SEP---\\n"; done',
        "bg-tasks",
        dir,
      ]).catch(() => null);
      if (!res || res.code !== 0) return;
      const next = [];
      for (const chunk of res.stdout.split("\n---BG_TASK_SEP---\n")) {
        const s = chunk.trim();
        if (!s) continue;
        try {
          const obj = JSON.parse(s);
          if (obj && typeof obj.id === "string" && typeof obj.title === "string") {
            next.push(obj);
          }
        } catch {
          // ignore malformed task file
        }
      }
      next.sort((a, b) => (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0));
      const prevKey = JSON.stringify(this.items);
      const nextKey = JSON.stringify(next);
      if (prevKey !== nextKey) {
        this.items = next;
        cx.notify();
      }
    } finally {
      this.busy = false;
    }
  }

  async dismiss(id, cx) {
    const safe = id.replace(/[^a-zA-Z0-9._-]/g, "");
    if (!safe) return;
    this.items = this.items.filter((t) => t.id !== id);
    cx.notify();
    const file = `${appHome()}/data/bg-tasks/${safe}.json`;
    await exec("rm", ["-f", "--", file]).catch(() => null);
  }

  async clear(includeRunning, cx) {
    const targets = includeRunning ? this.items : this.items.filter((t) => t.status !== "working");
    if (!targets.length) return 0;
    const ids = new Set(targets.map((t) => t.id));
    this.items = this.items.filter((t) => !ids.has(t.id));
    cx.notify();
    const dir = `${appHome()}/data/bg-tasks`;
    const files = targets
      .map((t) => t.id.replace(/[^a-zA-Z0-9._-]/g, ""))
      .filter(Boolean)
      .map((safe) => `${dir}/${safe}.json`);
    if (files.length) {
      await exec("rm", ["-f", "--", ...files]).catch(() => null);
    }
    return targets.length;
  }
}
