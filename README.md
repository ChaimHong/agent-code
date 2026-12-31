# Agent Code (VSCode for Herdr)

A VSCode-faithful (`agent-code`) Herdr layout: Herdr's terminal workbench on the left, and a full VS Code-style code editor (`ac-workspace`) that opens on the right. The `ac-` prefix on the bundled mods stands for **agent-code**.

![Agent Code](preview.png)

## What it looks like

Three columns:

- **Left sidebar (268 px, draggable)** — the Herdr brand bar, then Spaces stacked above Agents (`ac-agents`), then the workspace footer. Click a space or an agent as in Herdr's main layout.
- **Middle work area** — a tab bar (`ac-tabs`), the active tab's terminals as rounded panes (10 px radius, 8 px gaps, always-on pane headers), and the status bar at the bottom. This is where shells and agents run.
- **Right panel (780 px, hidden by default)** — `ac-workspace`, a VS Code-style editor: a Files / Source control sidebar beside a multi-tab editor that holds files and side-by-side diffs.

The whole window draws its own title bar (`titlebar: none`); window buttons live in `ac-tabs` / the brand bar.

### Feature gallery

| Feature | Preview |
|---|---|
| **Source control & Side-by-side Diff** — multi-repo list, staged/unstaged tree, commit history graph, and split diff | ![Source control and diff](screenshots/diff-source-control.png) |
| **Files & Outline** — file explorer, document outline, and Markdown / code editor | ![Files and outline](screenshots/files-outline.png) |
| **Repository Search (`⌘⇧F`)** — ripgrep search with `Aa` / `ab` / `.*` toggles and folder scoping | ![Search](screenshots/search.png) |
| **Quick Open (`⌘P`)** — `ac-picker` fuzzy jump across spaces, tabs, and files | ![Quick Open](screenshots/quick-open.png) |
| **Agent Catchup (`⌘⇧C`)** — `ac-catchup` agent handoff overview | ![Catchup](screenshots/catchup.png) |

## Install

Clone into your Herdr home (`~/.config/herdr-app`), keeping this folder layout:

```
~/.config/herdr-app/
├── layouts/agent-code.json
├── keys.json          # merge the sections below into your own keys.json
└── mods/
    ├── ac-agents/
    ├── ac-tabs/
    ├── ac-workspace/
    ├── ac-picker/
    └── ac-catchup/
```

Then switch to the layout from Settings → Look, or:

```sh
herdr-app do layout.switch --name agent-code
```

### Keys

Merge this into your `keys.json` (see the bundled `keys.json`):

```json
{
  "mod:ac-workspace": {
    "cmd-s": "ac-workspace.save",
    "cmd-w": "ac-workspace.close-tab",
    "cmd-enter": "ac-workspace.commit"
  },
  "layout:agent-code": {
    "cmd-p": "mod.open:ac-picker",
    "cmd-shift-c": "mod.open:ac-catchup",
    "cmd-shift-e": "ac-tabs.files",
    "cmd-shift-g": "ac-tabs.changes",
    "cmd-shift-b": "ac-tabs.panel",
    "ctrl-shift-e": "ac-tabs.files",
    "ctrl-shift-g": "ac-tabs.changes",
    "ctrl-shift-b": "ac-tabs.panel"
  },
  "mod:ac-picker": { "cmd-w": "overlay.close", "ctrl-alt-shift-x": "overlay.close", "cmd-shift-w": "overlay.close", "ctrl-alt-x": "overlay.close" },
  "mod:ac-catchup": { "cmd-w": "overlay.close", "ctrl-alt-shift-x": "overlay.close", "cmd-shift-w": "overlay.close", "ctrl-alt-x": "overlay.close" }
}
```

On Linux/Windows use `ctrl` instead of `cmd` if that is your convention (both spellings are included).

VS Code-style view shortcuts:

| Key | Action |
|---|---|
| ⌘/Ctrl+Shift+E | Toggle the Files view in the right panel (Explorer) |
| ⌘/Ctrl+Shift+G | Toggle Source control in the right panel |
| ⌘/Ctrl+Shift+F | Toggle the Search view in the right panel (directory search) |
| ⌘/Ctrl+Shift+B | Show/hide the right panel (keeping the current view) |
| ⌘/Ctrl+F | Find within the open editor tab (floating bar, top-right) |
| ⌘⌥F / Ctrl+Alt+F | Search the focused terminal's screen and scrollback |
| ⌘/Ctrl+P | Quick Open |
| ⌘/Ctrl+Shift+A | Coding Buddy assistant chat |
| ⌘/Ctrl+Shift+C | Catchup (agent handoff) |

Pressing the shortcut for the view that is already showing hides the panel, just like clicking its button. ⌘/Ctrl+Shift+B shows/hides the panel without changing which view it is on.

### Coding Buddy (`ac-buddy`) Config

`ac-buddy` reads its runtime settings from `~/.config/herdr-app/data/ac-buddy/config.json` (never committed to this repo). Copy [mods/ac-buddy/config.example.json](mods/ac-buddy/config.example.json) and fill in your own endpoints and work directory:

```sh
mkdir -p ~/.config/herdr-app/data/ac-buddy
cp mods/ac-buddy/config.example.json ~/.config/herdr-app/data/ac-buddy/config.json
```

If `apiKey` is left empty, it falls back to `~/.pi/agent/auth.json[provider].key`. `decisionEndpoint` is optional (used for automatic topic-switch detection before falling back to `baseUrl`).

### Dependencies on shipped mods

These mods are part of Herdr and are **not** bundled here; the layout uses them as-is:

- `workspace-chrome` — brand bar, footer, icons
- `spaces`, `pane`, `workspace-status`, `menu`, `new-menu`, `confirm` — standard Herdr pieces

`ac-workspace` contains its own vendored copy of the git graph in `mods/ac-workspace/graph/` (originally the `git-graph` mod), so no separate graph mod is needed.

## How it behaves

- **Agent workbench** — `ac-agents` lists agents grouped by space with their status (working / blocked / done / idle), pinned agents, helpers and a sort menu. The tab bar follows the active tab's agent; double-click a tab to rename, right-click for the tab menu, wheel or swipe to move between tabs.
- **Editor panel** — the three icons at the right of `ac-tabs` toggle Files / Source control / Search and open/close the panel. Open files by clicking the tree; open uncommitted or historical diffs from Source control. Every file or diff opens as a tab in the editor. The panel remembers its open/closed state and its width per space: drag it wider for one space and narrower for another, and each comes back that way.
- **Source control** — a repository list (the focused folder and every Git repository up to three levels below it, each row its branch, uncommitted count, ↑ahead ↓behind and its own ↓Pull / ↑Push that act on that repository alone; click a row to pin Changes, commits and the history graph to it, per space, and *Follow the focused folder* to let go; the heading's single Refresh re-reads the list, every row's status, the changes and the history) (↑ahead ↓behind badges; Pull is fast-forward-only, Push picks the remote and sets upstream), a commit box (⌘Enter, on the pinned repository), two collapsible groups — **Staged Changes** and **Changes** — a draggable divider, and a git graph history. Click a commit to expand the files it changed; click a file to open its diff.
  A file can sit in both groups: the staged row counts what a commit would take (`HEAD` → index), the unstaged row counts what is still only in the folder (index → worktree), and clicking either opens that side's diff. The two sides act differently, as VS Code's do: a staged row unstages (`reset HEAD --`, or `rm --cached` before the first commit) and only drops the index entry when discarded, while an unstaged row stages (`git add -A`) and is discarded by restoring it from the index — untracked files are deleted with `git clean -f -d` instead. Every row, folder row and group header carries the same three actions for everything beneath it, so a whole directory or group is one press. A discard asks first, and the commit box commits the index alone when something is staged (it stages everything only when nothing is). Changes can show as a flat list or a `M/A/D` tree with `+add -delete` counts; folds are kept per group and per space.
- **Editor** — files are editable with syntax highlighting, line numbers and folding; ⌘S writes them back. Diffs are side-by-side (old left, new right) with draggable split, switchable to unified. Unsaved closes ask for confirmation.
- **Pinned editor tabs** — an editor tab's right-click menu has **Pin Tab** / **Unpin Tab** (⌘⇧X pins the shown one). Pinned tabs lead the tab bar in the order they were pinned, carry a pin mark and no ×, and a hairline separates them from the rest. A pin belongs to its tab and survives a restart (it is part of the tab's saved state); ⌘W and the × both pass over a pinned tab, which closes only from its menu's **Close**.
- **Search** — ⌘/Ctrl+Shift+F opens the Search view: type to search the whole repository's file contents (ripgrep, falling back to grep). Results are grouped by file (each heading its name and match count), one row per match with its line number and the matched characters highlighted; click a row to open the file at that line with the match selected. Three option toggles sit beside the box — **Aa** match case, **ab** whole word, **\*** regular expression. Right-click a folder in Files → **Find in Folder…** (or a file → **Find in This Folder…**) scopes the search to that folder, shown as a chip above the results with an × to widen back to the whole repository.
- **Find in editor** — ⌘/Ctrl+F opens a floating find widget in the editor's top-right corner (it never pushes the code down): type to see `n/N` matches with the current one selected in the editor, Enter / ↓ next, Shift+Enter / ↑ previous, and its own **Aa** / **ab** / **\*** option toggles, × or Esc to close. Works on file tabs and diffs alike. It takes ⌘/Ctrl+F for the whole layout, so the terminal's own screen search moved to ⌘⌥F.
- **Quick Open / Catchup** — ⌘P opens `ac-picker` (fuzzy file/action search), ⌘⇧C opens `ac-catchup` (agent handoff notes). Both are popups; Esc / ⌘W closes.

All open tabs, the active view, sidebar width, diff split, and fold states persist across restarts in `localStorage`.

## Built from

| Piece | Role |
|---|---|
| `layouts/agent-code.json` | three-column tree; cloned from Herdr's `main` layout with a custom right panel |
| `mods/ac-agents/` | agent sidebar (clone of Herdr's `agents`, restyled) |
| `mods/ac-tabs/` | tab bar with window controls, panel toggles and per-space panel memory |
| `mods/ac-workspace/` | VS Code-style editor: file tree, source control, commit box, graph, multi-tab editor |
| `mods/ac-workspace/graph/` | vendored git-graph, embedded in the source-control column |
| `mods/ac-picker/` | Quick Open popup |
| `mods/ac-catchup/` | Agent handoff popup |
| `mods/ac-buddy/` | Daily coding stats card & work-hub assistant chat (`config.example.json` template) |
| `keys.json` | key bindings for the above |

The mods use Herdr's `herdr` and `gpui-kit` APIs only; `ac-workspace` runs `git`, `sh` (or PowerShell on Windows) through `exec`, reads and writes files via `readTextFile` / `writeTextFile`, and watches folders with `watchFolder`. No network calls except the vendored graph's optional update check, which is disabled in this embedded copy.

See `RECIPE.md` for the full specification, including the editor's internals and known implementation pitfalls.

## Checks

```sh
for m in mods/ac-*; do herdr-app check "$m" || exit 1; done
node mods/ac-workspace/_tests/check.cjs    # prints: ok: model and tree
node mods/ac-buddy/_tests/check.cjs        # prints: ac-buddy checks passed
```

## Development & publishing (for the author)

The layout and mods are symlinked from this repo into the Herdr home — there is no copy step. **Note:** Herdr's file watcher does not follow the symlink, so edits here are *not* hot-reloaded automatically. Run `./reload.sh` after changing a mod to make the running window pick them up (it switches layouts and back, forcing the mods to re-init):

```
~/.config/herdr-app/layouts/agent-code.json -> ~/github.com/ChaimHong/agent-code/layouts/agent-code.json
~/.config/herdr-app/mods/ac-*               -> ~/github.com/ChaimHong/agent-code/mods/ac-*
```

`keys.json` cannot be symlinked because it holds your other key bindings. Run `./sync-keys.sh` to merge this repo's `agent-code` sections into your local `keys.json` (it only touches those sections).

To publish changes:

```sh
./publish.sh "what changed"
./publish.sh --no-preview "what changed"   # keep the existing preview.png
```

It checks every mod, runs the unit test, reloads the mods, refreshes `preview.png` from the running Herdr window, syncs keys, commits and pushes. Republishing the preview requires the `agent-code` layout to be the active Herdr layout when the script runs.

**The preview asks before it is taken, and again before it is committed.** `herdr-app shot`
captures the whole window, so whatever is open in the editor pane at that moment — API keys in a
notes file, a customer's data, anything private — ends up in the PNG. This repository is public,
so the script refuses to screenshot in a non-interactive shell (`--no-preview` is required there),
and on `--no-preview` it resets a leftover, unconfirmed `preview.png` to HEAD so a screenshot you
abandoned last time cannot ride along in this commit. Switch the editor pane to something
publishable (e.g. `TODO.md`) before answering `y`.

## Debugging a mod that misbehaves (read this first)

Three traps cost real hours here; all of them look like "the code I wrote did nothing".

**1. `mods/` is symlinked, and Herdr's watcher does not follow symlinks.** Editing a file
under this repo does *not* hot-reload the running window. `herdr-app check` passing proves
the file is *valid*, not that the window is *running it*. After every change:

```sh
./reload.sh          # switches layouts and back, forcing each mod to re-init()
```

Symptom it was forgotten: you change a colour or add a button, take a screenshot, and the
old UI is still there. Before concluding "my change is broken", check that it is even loaded.

**2. A `null` child kills the whole panel.** `children([])` throws
`child(value) expects an element, a string, or an entity from cx.new(Class, props)` on a
`null`/`undefined` child, and the entire render fails. All the person sees is Herdr's red
"This view could not be re-rendered; showing the last version that worked" — for one frame,
cleared by the next successful render. That transient banner is the tell.

Always `children(list.filter(Boolean))` when any element may answer `null`. Also never call
`cx.notify()` during render, and never start a host call there.

**3. The red banner never says what threw.** So `WorkspaceMod.render()` wraps the real
render in try/catch and, on throw, writes `{at, message, stack}` to shared state
`ac-workspace.error` and to `<appHome>/ac-workspace-error.log`, then draws an error page with
the selectable stack in place of the panel. Reading it:

```sh
cat ~/.config/herdr-app/ac-workspace-error.log
```

The stack names `main.js?v=NN:line:col` — the exact throw site. Copy this try/catch shape into
any other mod that shows the banner; without it the banner is a dead end.

**Method notes that saved time:**

- Verify a UI claim with `herdr-app shot /tmp/x.png` then read the PNG. Crop with
  `python3 -c 'from PIL import Image; Image.open("/tmp/x.png").crop((a,b,c,d)).save("/tmp/y.png")'`
  — full-window shots are too small to read a 10px button.
- A whole-layout swap (`layout.switch`) forces every mod to re-init, which is also the only
  reliable way to prove a render bug is gone rather than merely not-yet-triggered.
- To reproduce a panel state without a mouse (osascript needs Accessibility permission it may
  not have), temporarily call the opening method from a timer in `init` and reload — then
  remove it. Never leave such a call in.
