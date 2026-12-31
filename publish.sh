#!/bin/bash
# 检查 → 更新预览图 → 提交 → push。
# 用法: ./publish.sh "提交说明"（说明省略时为 "update"）
#       ./publish.sh --no-preview "提交说明"   # 跳过截图，沿用已有 preview.png
#
# 为什么截图要人工确认：preview.png 会进公开仓库，而 herdr-app shot 截的是整个窗口，
# 会把右侧编辑器里当前打开的任何内容（密钥、私人笔记、客户资料）一起拍进去。
# 脚本无法判断“这张图能不能公开”，所以这里只能强制人眼过一遍。
set -e
cd "$(dirname "$0")"

PREVIEW=1
if [ "${1:-}" = "--no-preview" ]; then
  PREVIEW=0
  shift
fi
MSG="${1:-update}"

echo "== 1. 检查所有 mod =="
for m in mods/ac-*; do
  printf '  %-22s ' "$m"
  herdr-app check "$m" >/dev/null 2>&1 && echo OK || { echo FAIL; herdr-app check "$m"; exit 1; }
done

echo "== 2. 单元测试 =="
node mods/ac-workspace/_tests/check.cjs
node mods/ac-buddy/_tests/check.cjs

echo "== 3. 重新加载 mods（软链不自动热重载）=="
./reload.sh

# preview.png 是否与 HEAD 不同（例如上一次截了图但中止了提交）
preview_dirty() { ! git diff --quiet -- preview.png 2>/dev/null; }

if [ "$PREVIEW" = "1" ]; then
  echo "== 4. 拍预览图 =="
  if [ ! -t 0 ]; then
    echo "  非交互环境，无法确认截图内容；请显式加 --no-preview 或手动截图。" >&2
    exit 1
  fi
  echo "  这张图会进公开仓库，且截的是整个窗口 —— 右侧编辑器里现在打开什么，就会被拍进什么。"
  echo "  建议先把编辑器切到一个可以公开的文件（如 TODO.md）。"
  read -r -p "  现在拍 preview.png？[y/N] " answer
  case "${answer:-n}" in
    [yY]*) ;;
    *) echo "  跳过截图，沿用已有 preview.png"; PREVIEW=0 ;;
  esac
  if [ "$PREVIEW" = "1" ]; then
    herdr-app shot preview.png
    echo "  preview.png 已更新。请打开确认（下面的提交会包含它）：$PWD/preview.png"
    read -r -p "  确认图中没有敏感信息，继续？[y/N] " ok
    case "${ok:-n}" in
      [yY]*) ;;
      *) echo "  已中止。preview.png 仍是工作区改动，未提交。" >&2; exit 1 ;;
    esac
  fi
fi

if [ "$PREVIEW" = "0" ]; then
  echo "== 4. 拍预览图 == 跳过"
  # 跳过时不能把工作区里遗留的 preview.png 改动一起提交：它可能是上一次没确认的那张。
  if preview_dirty; then
    echo "  警告：preview.png 有未提交改动，已还原到 HEAD，避免误提交未确认的截图。" >&2
    git checkout -- preview.png
  fi
fi

echo "== 5. 同步键位到本地 =="
./sync-keys.sh

echo "== 6. 提交并推送 =="
git add -A
if ! git diff --cached --quiet; then
  git -c user.name="ChaimHong" -c user.email="hongchunhui@users.noreply.github.com" \
    commit -m "$MSG"
  echo "  $(git log -1 --format='%h %s')"
else
  echo "  (nothing to commit)"
fi
git push
echo "Done."
