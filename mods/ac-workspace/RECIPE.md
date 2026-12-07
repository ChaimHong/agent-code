# ac-workspace — 右侧一体的编辑器（VSCode 编辑区）

把 `ch` 布局右侧那块「Files / Changes / Graph 三选一」换成一个 VSCode 式的编辑区：
一个侧栏、一个多标签编辑器，所有文件与 diff 都开成标签页。视图入口在窗口顶部
`ac-tabs` 的右上角（文件夹 / 分支图标），面板里没有活动栏。

## 看到的东西

窗口最右侧一列（`layouts/ch.json` 的 `panel`，默认 780px 宽、最小 520px，可拖）：

```
┌──────────────────────┬─┬────────────────────────────────────────┐
│ 侧栏 140–640px       │ │ 标签栏 33px                            │
│ (Source control)     │ ├────────────────────────────────────────┤
│                      │ │ 30px 信息条（文件路径 / diff 状态）      │
│                      │ ├────────────────────────────────────────┤
│                      │ │ 编辑器：正文（可改可存）或左右双栏 diff  │
└──────────────────────┴─┴────────────────────────────────────────┘
```

侧栏和编辑器之间是一条**可拖的竖线**；编辑器里的双栏 diff 中间也有一条**可拖的竖线**
（改左右两栏的比例，双击回到各半），比例和侧栏宽度都跨重启保留。

- **侧栏 · Files**：仓库名 + 刷新；下面是目录树（文件夹懒加载展开），被 Git 改过的文件
  按状态着色并显示 `M/A/D/U`。
- **侧栏 · Source control**（和 VSCode 一样，提交、变更、历史在同一列，自上而下）：
  0. **Repositories**（可折叠，标题右侧有「打开文件夹…」和**唯一的一个刷新**）：当前焦点目录**以及它下面
     三层内**找到的所有 Git 仓库，每行「仓库名 / 未提交数 / ↑ahead ↓behind / 分支 /
     该行自己的 ↓Pull ↑Push」。Pull/Push **只属于它那一行**，按的是那个仓库，跟面板当前
     钉着哪个无关（置灰规则：Pull 需要上游且未 gone，Push 需要有 remote、非 detached）。
     点一行把它固定为 Source control 读的仓库（Changes、提交、History 图一起切过去）；
     固定后下面多一行 *Follow the focused folder* 放开。选择**按 space 记**（跨重启保留）。
     当前文件夹本身就是仓库时，第一行显示为 `.`。Files 视图不看这个固定，始终跟着焦点目录。
  1. **提交框**：输入框 + Commit（⌘Enter 也可）；提交的是当前选中的仓库（`git add -A`）。
     顶部标题栏不放 Pull/Push，也不放刷新：刷新统一在 Repositories 节头（`refreshAll()`：
     重扫列表 + 重读每行状态 + 重读 Changes + 让 History 重读）。
  2. **Changes**（可折叠，标题带 `N` 与 `+a -d`）：变更行（状态、目录变暗、文件名、
     `+n -n`），自带滚动条。状态字母来自 `git status --porcelain=v2`：`M` 改、`A` 新增/
     未跟踪、`D` 删、`U` 冲突、`R` 重命名（复制是 `C`）。**重命名显示成一类两行高的条目：
     新路径 + 下面一行灰的旧路径**，没有 `+0 -0`（`-M` 让 Git 配对，不是删+增两条）。
  3. 一条**可拖的横线**，上下分配 Changes 与 History 的高度；某一节折叠时另一节占满剩余空间。
  4. **History**（可折叠）：git-graph 的提交图（All branches / Current / Remotes、图列、
     描述、Date），列表自带滚动条。**点一行提交 → 在该行下展开/收起它改的文件列表**；
     再点其中一个文件 → 该文件的 diff 在右边编辑器开成标签。
- **标签栏**：每个打开的文件/diff 一个标签，未保存的有 accent 小点，右侧 × 关闭，多时可横向滚动。
- **编辑器**：
  - 文件：`Editor`（语法高亮、行号、折叠），可直接改，改完出现 Save（⌘S）。
  - diff：**完整渲染整个文件**（不是只显示改动附近几行：给 Git 要全量上下文，未改动的行也在，
    方便上下读代码）；打开时**默认跳到第一处改动**（`scroll_to_item` 居中），长文件不用自己找；
    默认**左右双栏**（旧左新右，行号各算各的、各占固定像素宽）；行底是淡红淡绿，
    但**代码本身仍按语法着色**（关键字/字符串/注释/函数/类型/数字各有颜色），底色压在这些
    颜色下面；某一侧这行没有内容时，保留底色并铺上斜纹。分隔条默认在面板**正中间**，两边都能看到；
    **两侧各自横向滚动**（像 VSCode）：每侧底部自己一条横滚动条，Shift+滚轮只滚那一侧，
    行号固定不动，只有该侧按自己最长行撑宽；纵向共用一份行，两栏不会错位。
    信息条有 `M/A/D`、`目录/文件名`、来源（`commit abc1234` 或 `uncommitted`）、右侧 `◫ Split / ▤ Unified`。

## 怎么用

- 点侧栏文件 → 开文件标签；点 Changes 的行 → 开未提交 diff 标签；
  点 History 的提交行 → 展开文件列表，点其中文件 → 开该提交的 diff 标签。
- 拖侧栏与编辑器之间、双栏 diff 中间、Changes 与 History 之间的分隔线调整布局；
  双击 diff 中间线恢复各半。
- 标签 × 关闭；有未保存文本会先弹 `confirm`。
- 窗口顶部标签栏（`ac-tabs`）右侧两个图标按钮 = Files / Source control；
  再点同一个收起面板。
- 打开的标签、当前标签、当前视图、两个折叠状态、侧栏宽度、diff 比例都在 localStorage
  （`ac-workspace.v1`）里跨重启保留。

## 文件

| 文件 | 作用 |
|---|---|
| `main.js` | 工作区本体：两个视图（文件树 / 源码管理+历史）、标签栏、编辑器、提交框、分隔线拖动、读写、命令通道 |
| `model.js` | 纯函数：工作目录定位、宽字符列宽、tab 展开、unified 行编号、左右对齐 |
| `git.js` | git 读取：仓库根、变更列表、未提交 diff、提交详情、提交内单文件 diff、**仓库列表扫描**（`scanRepositories` / `readRepositoryRows`） |
| `tree.js` | 目录列举（本地 `sh`，远端/Windows 走 PowerShell）、路径工具 |
| `graph/` | **git-graph mod 的 vendored 拷贝**（原 `ac-git-graph`），见下 |
| `_tests/check.cjs` | `model.js` / `tree.js` 的断言（`node mods/ac-workspace/_tests/check.cjs`） |

## 与 git-graph 的关系（重要）

`graph/` 是 git-graph 的一份拷贝，只做了这几处改动：

1. 它自己的 `git.js` 改名 `gitgraph.js`（避免和本 mod 的 `git.js` 撞名），`main.js` 改名 `role.js`
   （只保留它自己弹出的菜单/对话框/更新窗/设置窗这些 overlay 角色）。
2. 新增 `graphHooks`：`state`（说明自己被嵌在别人的框里，不要画外层圆角边框）、
   `details: false`（不画自己的详情条，改由列表在提交行下展开文件）、
   `onDiff`（点了文件 → 交给工作区开 diff 标签）、`showChanges`（"Show in Changes panel" → 切到 Source control）。
   提交行的点击由 `Graph.pick()` 自己 toggle `expanded`，`listRows()` 把该文件列表插到那一行下面。
3. `update.js` 的 `CHECK = false`：不再每天去 GitHub 查它自己的新版本（它是被嵌进来的一份）。
4. `graph.js` 的 `location(folder, on)` 多收一个 `on`（仓库所在机器），`init` 里存 `this.on`，
   `key()`/`refresh()` 用它。工作区把选中的仓库（可能在其他机器）交给它时用得到。

**升级 git-graph 时**：把新版拷进 `graph/`，重做上面几处，再 `herdr-app check mods/ac-workspace`。

## 为什么这么写 / 踩过的坑

- 编辑区必须**自己测量宽度**（`.on_size_change`）再和 `min_w()` 配合，否则标签栏一多，
  弹性布局会把侧栏挤没、把 diff 挤成彩色块；双栏 diff 的比例也用这个实测宽度算。
- 侧栏必须是 `v_flex()` 而不是 `h_flex()`：侧栏里的滚动区是 `flex_1`，父级不是列就塌成 0 高。
- 上下分栏真正改变尺寸要靠 `flex_none().h(historyH)` + 另一节 `flex_1().min_h(0)`；
  两节都写 `flex_1()` 时 `h()` 不生效，拖横线看着没反应。
- 拖线从按下的位置取 `base`，别每帧从当前值累加；窗口级 `on_window_mouse_move` 让指针离开线后仍跟手。
- 浮在 diff 上的分隔线要一个 9px 的透明命中区，里面画 2px 细线，否则线太细抓不到；
  这条线要放在**横向滚动内容里面**（不是滚动区外面），左右滚时才会一直压在两栏的边界上。
- 双栏 diff 只能有**一份**虚拟列表（行才能上下对齐）；两侧的横向滚动是自己实现的：
  `sideCell` 把代码包在 `div().ml(-shift)` 里，`tab.hx = {left, right}` 存每侧偏移（每帧 clamp 到内容减列宽），
  Shift+滚轮按指针 x 选侧改偏移，`hbar()` 在底部给每侧画一条滑杆。
  别给两侧各自套滚动容器：两份列表纵向会各滚各的，正是 VSCode 共用行列表要避免的。
- 横向滚动区里的内容必须用 `min_w()` 撑到最长一行的像素宽（双栏用 `leftWidest`/`rightWidest`
  分别算两侧），否则 `w_full()` 让内容永远等于面板宽，什么也滚不动，长行只能被截断。
- diff 行号列宽按像素算（`gutter * fontSize * 0.62`），别把字符数直接给 `w()`——会挤在一起。
- 一帧里不要顺手起新的 host 调用（`refresh()`）：先设状态、`nextAt = 0`，让 800ms 的定时器去读。
- 一个 `cx.notify` 只在**尺寸真的变了**时发，否则会每帧重排自己。
- 泛型构建器（`buildElement("div")` 之类）里写 `min_w(0)` 时，注意只有 `flex_1` 的兄弟才会被压窄；
  侧栏/编辑器这两列必须各自 `flex_none`（侧栏）+ `flex_1 + min_w(0)`（编辑器），否则标签一多整页被撑宽。

### `children()` 里绝不能有 `null`（这条让整个面板挂掉过两次）

`children([])` 收到 `null` 或 `undefined` 会抛
`child(value) expects an element, a string, or an entity from cx.new(Class, props)`，
**整个 render 随之失败**，界面上只留 Herdr 那条红色
“This view could not be re-rendered; showing the last version that worked”。
它只显示一帧，下一个成功的 render 就把它盖掉了——所以看上去像“闪一下”“刷新一下就好”，
极难复现，也查不到原因（Herdr 不把 render 抛错写进任何日志）。

踩过两次：

- `switchSpace()` 在 render 阶段调 `cx.notify()`（commit `3307f1a`）；
- 仓库行 `children([...])` 里放了 `rowSyncButton()` 的返回值，而它对
  “状态还没读到的仓库”返回 `null`——只要有一个仓库状态没回来，面板就红一帧。

规则：

1. **任何可能为空的子元素都要过滤**：`children(list.filter(Boolean))`，
   或者干脆不写那个子元素（`.when(cond, ...)`）。
2. **render 阶段不要 `cx.notify()`**，也不要起新的 host 调用；让定时器或异步回调去 notify。
3. 包装器 `render()` 上留 try/catch（见下），别指望 Herdr 告诉你哪儿错了。

### render 抛错时自己留痕（下次不必再翻一下午）

`WorkspaceMod.render()` 把 `this.workspace.render(cx)` 包在 try/catch 里，抛错时：

- 把 `{ at, message, stack }` 写进 shared state 的 `ac-workspace.error`；
- 同时写 `<appHome>/ac-workspace-error.log`（shared 容易被覆盖，日志的最后一行不会）；
- 把面板画成错误页：消息 + 可选中的完整调用栈 + 日志路径。

查的时候：

```sh
cat ~/.config/herdr-app/ac-workspace-error.log
# 或
cd ~/.config/herdr-app && python3 -c 'import json;print(json.load(open("shared.json"))["ac-workspace.error"]["stack"])'
```

栈里的 `main.js?v=NN:行:列` 直接指到出错那一行。把这个 try/catch 形式抄给**任何**
在 Herdr 里跑、又出现红条的 mod——没有它，那条红条永远不会告诉你是谁。

## 完成标准（Done when）

1. `herdr-app check mods/ac-workspace` 与 `herdr-app check mods/ac-tabs` 通过；
   `node mods/ac-workspace/_tests/check.cjs` 输出 `ok: model and tree`。
2. 右侧面板没有活动栏，`ac-tabs` 右上角两个图标能切换 Files / Source control 并收起/展开面板。
3. Files 树能展开/收起文件夹、点文件在右边开出正文标签。
4. Source control 自上而下是：Repositories 列表、提交框、Changes 列表、可拖横线、History 图；
   两节都能折叠，拖横线能明显改变两节高度，两节内容多了各自出滚动条。
   在一个多仓库目录（例如 `xxd2025/server`，子目录 `proto` 是独立仓库）里，Repositories 会把
   根仓库和 `proto`、`configs`、`database/framework` 都列出来并带各自分支；
   每行右侧的数字是**未提交文件数**（重命名算 1 个，与 Changes 的条数一致），
   它自己会更新：15 秒读一次，本地仓库另外监听 `<repo>/.git`，因此提交/切换分支立即反映。
   点 `proto` 后 Changes 和 History 都变成 proto 的（History 顶部提交换成 proto 的 HEAD），
   Files 树不变；下面出现 *Follow the focused folder*，点了就回到跟随焦点目录。
   每一行右侧有自己的 ↓Pull / ↑Push，点 `configs` 的 ↓ 只会动 configs，不会动当前钉着的仓库。
5. 侧栏与编辑器之间的竖线可拖；双栏 diff 中间的线可拖、双击恢复各半，比例跨重启保留。
6. 点 Changes 一行 → 右边开**完整文件**的左右双栏 diff（行号不重叠，未改动行也在），打开即停在第一处改动；
   分隔条默认居中、可拖、双击恢复各半；`◫/▤` 切单双栏；双栏时每侧底部有自己的横滚动条，
   Shift+滚轮只横向滚那一侧。
7. 点 History 一行 → 在该行下展开/收起文件列表；点文件 → 该文件 diff 在右边开标签。
8. 改一个文件文本后 Save（或 ⌘S）写回磁盘；`git status` 能看到该文件被改。
9. 未保存就点 × 会先弹确认框。
