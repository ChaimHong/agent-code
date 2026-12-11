# Agent Code

An agent-first Herdr layout: Herdr's terminal workbench (spaces, agents, tabs, panes) fills the window, and a VS Code-style code editor opens as a wide panel on the right. The editor is built as one mod, `ac-workspace`, with a Files / Source control sidebar and a multi-tab editor that keeps files and side-by-side diffs.

![Agent Code](preview.png)

## What you see

Three columns, left to right:

1. **Sidebar — 268 px, draggable, min 44 / max 480.** A brand/drag bar 46 px tall (`workspace-chrome`), a column with Spaces (`spaces`, weight 1, min 90) above Agents (`ac-agents`, weight 1, min 90), and a 69 px footer (`workspace-chrome` with `footer: true`). Background `chrome`, 1 px `border` divider.
2. **Work — flexible.** A 42 px tab bar (`ac-tabs`, also window-draggable), the active tab's terminals (`tab: active`) with always-on 30 px pane headers, 10 px pane radius, 8 px gaps, 8 px padding around the work body, background `background`; a 28 px `workspace-status` bar at the bottom.
3. **Panel — 780 px, min 520, hidden by default.** One block: `ac-workspace`, background `chrome`. The tab bar's two right-hand buttons toggle Files / Source control and show/hide this panel; Herdr remembers its open state per space.

The root uses `canvas` background, `terminal_padding: [14, 12]`, `titlebar: none` with traffic lights at `[12, 16]`, and theme colors throughout (`chrome`, `border`, `background`, `accent`, `foreground`, `muted`, `dim`, `hover`, `raised`, `working`) so it follows light and dark themes. Terminal panes use `pane/close.svg` and `workspace-chrome`'s glyphs; the window buttons come from `ac-tabs`' own SVGs on Windows.

The editor panel itself:

```
┌──────────────────────┬─┬────────────────────────────────────────┐
│ Sidebar 140–640 px   │ │ Tab bar 33 px                          │
│ (Files or Source     │ ├────────────────────────────────────────┤
│  control)            │ │ 30 px info bar (path / diff status)    │
│                      │ ├────────────────────────────────────────┤
│                      │ │ Editor: editable text or side-by-side  │
│                      │ │ diff with line numbers and folding     │
└──────────────────────┴─┴────────────────────────────────────────┘
```

- **Sidebar · Files** — repository name + refresh; lazy directory tree; Git-changed files colored by status with `M/A/D/U` markers.
- **Sidebar · Source control** — like VS Code, commit, changes and history live in one column, top to bottom:
  0. Header with **Pull / Push / Refresh** buttons. Pull is fast-forward-only (`git pull --ff-only`); Push opens a dialog to pick the remote and set upstream. Ahead/behind counts from `git status --porcelain=v2 --branch` show as ↑/↓ badges; the buttons dim when there is no remote. Both go through the vendored graph's `perform()` action chain (stale-repo check, toast, `git-graph.changed` stamp that refreshes both the history and this view).
  1. Commit box (input + Commit; ⌘Enter commits the whole repo with `git add -A`).
  2. Collapsible **Changes** section (`N` and `+a -d` counts), showing the changed files **as a tree of folders** by default: a folder row folds with a press, carries the number of files under it and their `+n -n`, and shows the kind of change they share (`A` for a folder of new files, `U` for anything with a conflict, nothing when the kinds are mixed, so a folded folder still reads). File rows show their name alone under the folders, with the status letter on the right. The two buttons on the heading switch to the flat list of full paths (VS Code's) and back; the choice and the folded folders are kept per space with the panel's layout.
  3. A draggable horizontal divider allocating height between Changes and History; collapsing a section gives the other the rest.
  4. Collapsible **History** — the vendored git graph (All branches / Current / Remotes, graph lanes, description, date). Clicking a commit expands/collapses its changed files under that row; clicking a file opens its diff in the editor.
- **Editor tab bar** — one tab per open file or diff; unsaved tabs show an accent dot; × closes; scrolls horizontally when full.
- **Editor** — files: `Editor` with syntax highlighting, line numbers, folding, editable and saved with ⌘S; diffs: side-by-side (old left, new right, independent gutter widths, red/green row washes under the code's own syntax colors, a blank side filled with diagonal stripes), info bar shows `M/A/D`, directory/file name, source (`commit abc1234` or `uncommitted`) and a `◫ Split / ▤ Unified` switch.

A diff shows the **whole file**, not just the hunks: Git is asked for full context, so every unchanged line is there around the change and the code can be read in place. On open the list **jumps to the first changed line** (centered) so a change deep in a long file is seen at once, not hidden above the fold. A row keeps the code's **syntax colors** (keyword, string, comment, function, type, number, operator) and draws the added/removed wash *behind* them, so a change reads as a background and the code still reads as code. A row that has a line on one side only keeps that side's wash and fills the empty side with diagonal stripes. A line longer than the panel is **scrolled sideways** instead of being cut off. The split view keeps both sides visible with the divider at half the panel, and the two sides **scroll sideways together**: one horizontal wheel gesture (or Shift+wheel, or a drag on either bottom bar) advances a shared progress, so both sides reach their end together — but each converts that progress using its own range, so a side with a longer line travels more pixels. The line numbers stay put. Vertical scrolling is shared too, so the rows never drift apart.

A 1 px hairline between sidebar and editor is draggable; the split inside a side-by-side diff is draggable too (double-click resets to halves). Sidebar width, split ratios, folds, open tabs and active view persist in `localStorage` under `ac-workspace.v1`.

## How it behaves

- **Agents** — grouped by space, with status glyphs (native spinner for `working`), pinned agents at the top, helpers, and a sort menu (self-opened `ac-agents` popup). The mod publishes the agent navigation order via `setAgentOrder`.
- **Tabs** — clicking selects; double-click renames; right-click opens Herdr's `menu` popup; wheel/touchpad moves between tabs; drag reorders; `+` opens Herdr's `new-menu`. Panes keep the standard `pane` header with split/zoom/close. The two right-hand buttons show Files (`ac-workspace.show:files`) or Source control (`ac-workspace.show:changes`) in the right panel, and pressing the active one hides the panel. Panel open/closed state is remembered per space in `localStorage`.
- **Editor keys** — `cmd-s` save (⌘S), `cmd-w` close tab, `cmd-enter` commit (macOS; use ctrl on other platforms). Closing a tab with unsaved text opens a `confirm` dialog. Diff `◫/▤` toggles unified/side-by-side.
- **VS Code-style view shortcuts** — `cmd-shift-e` (Explorer/Files) and `cmd-shift-g` (Source control), plus `ctrl-shift-e` / `ctrl-shift-g`. `ac-tabs` listens for these via `nextCommand()` and calls the same `toggleView(view)` as its buttons: showing the panel on that view, or hiding it if that view is already showing. `cmd-p` opens Quick Open, `cmd-shift-c` opens Catchup. These live in the `layout:agent-code` key section, so they work while the layout is active regardless of which pane has focus.
- **Pinned tabs** — `cmd-shift-x` (`ac-tabs.pin`) pins or unpins the shown tab; the tab menu's **Pin Tab** does the same for the tab it was opened on. A space's pins are drawn first on the bar in the order they were pinned, after Herdr's own order, and the tab is also moved to Herdr's first place (`tab.move {index: 1}`) so ⌘1..9, `tab.next` and the bar agree. A hairline divides the pinned tabs from the rest. `cmd-w` (`ac-tabs.close`) closes the shown tab unless it is pinned: pinning is how a tab is kept, so the close key leaves it alone, and the tab menu's **Close** or `cmd-shift-x` followed by `cmd-w` is how it goes. Pins are per space (a space's pins say nothing about another's) and dropped when their tab is gone.
- **Quick Open / Catchup** — `cmd-p` opens `ac-picker` (popup, ~660 px, 80% height): fuzzy search over files, spaces, tabs, agents and recent paths, with a page for actions. `cmd-shift-c` opens `ac-catchup` (popup, ~840 px, 82% height): agent handoff notes. Both close with ⌘W / Ctrl-Alt-Shift-X / Ctrl-X / Esc.
- **Statuses** — working/blocked/done/idle are shown on agents and tabs with theme colors (`t.working`, etc.) and Herdr's spinner; the search popups show a spinner for working results.

## Built from

### Layout tree

`layouts/agent-code.json`, cloned from Herdr's `main` layout at 0.1.18 (the `cloned_from` marker is removed in the published copy; `title` is "Agent Code"):

```
root (row, background canvas, terminal_padding [14,12], divider 1px border,
      titlebar none, traffic_lights [12,16])
├── sidebar (column, 268px, min 44 max 480, background chrome, resizable false)
│   ├── brand     block workspace-chrome, 46px, window_drag
│   ├── sidebar-lists (column)
│   │   ├── spaces block spaces, weight 1, min 90
│   │   └── agents block ac-agents, weight 1, min 90
│   └── footer    block workspace-chrome {footer:true}, 69px
├── work (column, flexible, resizable false)
│   ├── tabs  block ac-tabs, 42px, window_drag
│   ├── work-body (row, padding 8, gap 8)
│   │   └── main block tab:active, pane {header pane always 30px top,
│   │            background background, border 1px border, focus 1px accent,
│   │            radius 10, gap 8, lone true}
│   └── status block workspace-status, 28px
└── panel (column, 780px, min 520, hidden, background chrome, resizable false)
    └── panel-body block ac-workspace
```

### Mods

| Mod | Source | What it does |
|---|---|---|
| `ac-agents` | clone of shipped `agents` | Agent list; selected sort/helper icons from `workspace-chrome`; status glyphs, pin, helpers; `setAgentOrder`. |
| `ac-tabs` | clone of shipped `tabs` | Tab bar with wheel/touchpad switching, drag reorder, rename, per-tab right-click menu (its own `ac-tabs` popup: Pin / Rename / New tab / Close), `+` menu, pinned tabs (per space, `localStorage` key `ac-tabs.pins`), Files/Source control/Search buttons (and their keyboard shortcuts via `nextCommand`, which also takes `pin`, `pin:<id>` and `close`), window buttons, per-space panel memory (`localStorage` key `panels`). |
| `ac-workspace` | original | VS Code-style editor. Files: `main.js` (views, tab bar, editor, commit box, draggable dividers, command channel), `model.js` (pure helpers), `git.js` (git reads), `tree.js` (directory listing, and `changedTree()` which folds the changed files into the Changes tree rows), `store.js` (per-space saved state, including the tree/flat choice and folded folders), `icons/` (Lucide SVGs, license in `LICENSE-lucide.txt`). Source control history: `graph/` — a vendored copy of the `git-graph` mod. |
| `ac-picker` | original | Quick Open popup; file/action search, uses `workspace-chrome` icons and `ac-workspace` folder/file icons. |
| `ac-catchup` | original | Agent handoff popup; uses `workspace-chrome/search.svg`. |

### Herdr APIs and commands used

- Mods: `herdr` — `spaces`, `panes`, `agents`, `terminals`, `focused`, `window`, `layout`, `theme`, `settings`, `shared`/`setShared`, `openOverlay`/`closeOverlay`, `nextCommand`, `run`, `exec`, `readTextFile`, `writeTextFile`, `watchFolder`, `notify`, `checking`, `setAgentOrder`, `props`, `localStorage`.
- UI: `gpui-kit` — `View`, `div`, `svg`, `image`; `gpui-base` — `h_flex`, `v_flex`, `InputState`, `Input`, `Editor`, `EditorState`, `Scrollbar`, `v_virtual_list`, `ScrollHandle`. Native animation (`spin`) for the working spinner.
- Commands run: `tab.select`, `tab.rename`, `tab.move`, `tab.close`, `tab.new`, `space.select`, `pane.split`, `layout.show`, `layout.hide`, `window.minimize`, `window.maximize`, `window.close`, `mod.open`, `overlay.close`, plus mod commands `ac-workspace.show|save|close-tab|commit|refresh|open|diff`.
- Programs: `git` (status, diff, log, commit, add, fetch), `sh`/`bash` and PowerShell (`Get-ChildItem`) for directory listing. No network access from the layout itself; the vendored graph's daily update check is disabled (`CHECK = false`).

### Keys

Shipped in `keys.json`: `mod:ac-workspace` (`cmd-s`, `cmd-w`, `cmd-enter`), `layout:agent-code` (`cmd-p`, `cmd-shift-c`, `cmd-shift-e`, `cmd-shift-g`, `cmd-w` → `ac-tabs.close`, `cmd-shift-x` / `ctrl-shift-x` → `ac-tabs.pin`, plus the `ctrl-` spellings), and close keys for `mod:ac-picker` / `mod:ac-catchup`. The `files`/`changes`/`pin`/`close` mod commands are handled by `ac-tabs`' `nextCommand()` loop. These sections should be merged into the user's own `keys.json` (merged, not replacing their existing keys).

## Watch out

- The layout is cloned from `main`; re-derived copies must keep the `ac-*` mod names in sync across the layout, the mods' own `openOverlay({mod: ...})` calls, icon paths like `mods/ac-workspace/icons/*.svg`, and `keys.json`.
- A diff row is **syntax colored**, not plain: `model.js`'s `tokenize(text, family)` splits each line on its own (no state between rows, so a block comment or template literal colors only where it opens) and `main.js` draws each span in the theme's token color. The added/removed wash is the theme's green/red at `4a` alpha drawn *behind* those spans, so a colored token never reads as the change itself; a side-by-side row with no line on one side keeps its wash and gets `Background.pattern_slash` stripes. Strings use `ansi6` and numbers `ansi3` here rather than the editor's green/red, which would collide with the wash.
- A line's tokens are cached on the row (`line.tokens`), and the token colors on the view (`this.syntaxCache`), keyed by the theme object: rebuilding either every frame makes a large diff re-tokenize on each redraw.
- `window` from `herdr` is the host object; a mod that wants the plain `window` global (for `window.paint_path`) must import it as `window as appWindow` and use the global bare, or every poll throws and the panel renders blank.
- `ac-workspace` must measure its own width (`.on_size_change`) and combine it with `min_w()`: otherwise a long tab bar squeezes the sidebar away and collapses the diff into colored blocks. The diff's side-by-side split is computed from that measured width.
- The editor's sidebar must be `v_flex()` — its scroll area is `flex_1`, which collapses to zero height in a row.
- Changing the Changes/History heights needs `flex_none().h(h)` on one section and `flex_1().min_h(0)` on the other; two `flex_1()` sections ignore `h()` and the drag appears to do nothing.
- The Changes tree is `changedTree(root, files, collapsed)` in `tree.js`: rows are built depth-first from the changed paths alone (no filesystem read), so it costs one map over the list. Folded folders live in `this.collapsedDirs` as absolute paths and the tree/flat choice in `this.changeTree`, both saved per space through `store.js` — a bucket saved before these existed has neither, and `changeTree` defaults to the tree. A heading's toggle is a `div` with `on_mouse_down` + `stop_propagation`: without it the press also reaches the heading's `on_click` and folds the whole Changes section. A folder's status is `null` for mixed kinds (not `M`), so its right-hand cell is drawn at a fixed width; otherwise the counts jump a column between folder and file rows.
- Draggable dividers take their `base` at mouse-down; don't accumulate from the current value each frame. Use window-level `on_window_mouse_move` so the pointer keeps control after leaving the 9 px transparent hit area around the thin line.
- Diff gutter width is in pixels (`gutter * fontSize * 0.62`), not characters.
- A diff is read with `--unified=1000000` so the whole file is context; `git.js` caps a diff at 20,000 rows and returns `truncated`, and the editor appends a `@` row saying so. The first change is found with a `findIndex` over the shaped rows/pairs and revealed with a `VirtualListScrollHandle.scroll_to_item(index, "center")`: call it from both `render` and the list's `on_size_change` (with a `cx.notify()` there), because the handle only binds after the first layout. The "already jumped" mark is runtime-only (a `Set` of tab keys), never saved on the tab — a persisted `tab.jumped` would stick every reopened diff at the top on the next launch. Set it in `render` as soon as the reveal is requested, not only in the size signal: `render` runs on every notify, and an unmarked tab would keep re-centering on that row after the person scrolled away to read. Clear it on close so reopening jumps again. The handle is attached with `track_scroll`.
- A split diff keeps **one** virtual list so its rows stay aligned, and scrolls both sides sideways by hand: `sideCell` wraps the code in `div().ml(-shift)` inside a clipped cell (the gutter outside it stays put), and `tab.hx.progress` holds one shared 0..1 scroll position. Each frame derives `hx.left = progress * leftMax`, `hx.right = progress * rightMax` from the sides' own `leftWidest`/`rightWidest`, so both reach their end together while the wider side moves further. a wheel gesture on the diff's outer wrapper (`on_scroll_wheel` must NOT be on the virtual list — its native scroll container swallows the event) advances progress by `-d / scale` (macOS reports a left swipe as positive X, but the person wants the right side), using the dominant wheel axis so a horizontal swipe needs no modifier and a vertical wheel scrolls the rows unless Shift is held; it scales by the hovered side's range (falling back to the other's when that side has no overflow). Dragging either `hbar()` sets the same progress. Do not give each side its own scroll container: two lists would scroll vertically apart. Keep the column widths at the panel's split ratio — a long line must not widen its column and push the other side off screen.
- Don't start host calls (a `refresh()`) inside a render frame; set state and let the 800 ms timer do the read. `cx.notify()` only when a size actually changes, or the view reflows every frame.
- The vendored `graph/` is a copy: its own `git.js` is renamed `gitgraph.js`, `main.js` became `role.js`, and `graphHooks` connect commit/file clicks back to the editor. `update.js` has `CHECK = false` so it never phones home when embedded.
- The published copy does not include the .d.ts files the live app rewrites; `herdr-app check` works without them. Shipped mods `workspace-chrome`, `spaces`, `pane`, `workspace-status`, `menu`, `new-menu`, `confirm` are assumed present in the user's Herdr home.

## Done when

1. Copy `layouts/` and `mods/` into a Herdr home; `herdr-app check mods/ac-agents`, `ac-tabs`, `ac-workspace`, `ac-picker`, `ac-catchup` all exit 0; `node mods/ac-workspace/_tests/check.cjs` prints a line starting `ok:` (it covers the diff model, the file tree, the changes tree, the store, push preferences and the file menu).
2. `herdr-app do layout.switch --name agent-code` shows the three-column layout; clicking a space and an agent changes the middle terminal area; the agent list shows working/blocked/done/idle states.
3. With three or more tabs, `herdr-app do ac-tabs.pin` on the third puts it first on the bar with a pin mark and a hairline after it, and `herdr-app do ac-tabs.close` then leaves it open; unpin (`ac-tabs.pin` again) and `ac-tabs.close` closes it. Switching space and back shows the same pins. `node mods/ac-tabs/_tests/check.cjs` prints `ac-tabs: all checks passed` (it covers pin storage, per-space buckets, and the bar order).
4. Double-clicking a tab renames it, right-click opens the tab menu, wheel moves between tabs, and the two right-hand icons toggle Files / Source control and open/close the right panel; the panel's open state survives a space switch.
5. In the editor panel, the Files tree expands lazily and clicking a file opens an editable tab; ⌘S writes the file and `git status` shows the change.
6. Source control shows the commit box, Changes and History; both sections fold, the divider between them drags, and each section scrolls independently. Changes shows the tree by default: a folder row folds with a press, its count and `+n -n` stay when folded, and the two heading buttons switch to the flat list of paths and back without either losing the selection.
7. Clicking a Changes row opens a **whole-file** side-by-side diff (the file's unchanged lines are there as context) already scrolled to the first change; the divider starts at half and drags, double-click restores halves; `◫/▤` switches to unified; in split view a bottom bar sits under each side and either bar or a horizontal wheel gesture slides both sides together at their own speeds (Shift+vertical wheel works too).
8. Clicking a History commit expands its file list under the row; clicking a file opens that commit's diff in the editor.
9. ⌘P opens Quick Open and ⌘⇧C opens Catchup; both close with ⌘W / Esc. ⌘⇧E opens/hides the Files view and ⌘⇧G opens/hides Source control in the right panel, matching the tab-bar buttons.
10. Open tabs, active view, sidebar width, diff split and folds are still there after a restart.
