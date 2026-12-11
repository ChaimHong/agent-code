#!/bin/bash
# 检查 → 更新预览图 → 提交 → push。
# 用法: ./publish.sh "提交说明"（说明省略时为 "update"）
set -e
cd "$(dirname "$0")"

echo "== 1. 检查所有 mod =="
for m in mods/ac-*; do
  printf '  %-22s ' "$m"
  herdr-app check "$m" >/dev/null 2>&1 && echo OK || { echo FAIL; herdr-app check "$m"; exit 1; }
done

echo "== 2. 单元测试 =="
node mods/ac-workspace/_tests/check.cjs
node mods/ac-tabs/_tests/check.cjs

echo "== 3. 重新加载 mods（软链不自动热重载）=="
./reload.sh

echo "== 4. 拍预览图 =="
herdr-app shot preview.png
echo "  preview.png updated"

echo "== 5. 同步键位到本地 =="
./sync-keys.sh

echo "== 6. 提交并推送 =="
git add -A
git -c user.name="ChaimHong" -c user.email="hongchunhui@users.noreply.github.com" \
  commit -m "${1:-update}" || echo "  (nothing to commit)"
git push
echo "Done."
