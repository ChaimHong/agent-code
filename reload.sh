#!/bin/bash
# 强制 Herdr 重新加载 agent-code 的 mods。
# 因为 mods/ 是软链，Herdr 的文件 watcher 不会因仓库里的改动而热重载；
# 切到别的布局再切回来，让每份 mod 重新 init()。
set -e
old=$(herdr-app status 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("layout",""))' 2>/dev/null || true)
# Switch to another layout and back: that is what makes Herdr re-init the mods.
# "ch" (the old name) is gone, so anything but agent-code means "go to agent-code".
if [ "$old" = "agent-code" ]; then alt="main"; else alt="agent-code"; fi
herdr-app do layout.switch --name "$alt" >/dev/null 2>&1 || true
sleep 1
herdr-app do layout.switch --name agent-code >/dev/null 2>&1
sleep 1
echo "reloaded agent-code (was: ${old:-unknown})"
