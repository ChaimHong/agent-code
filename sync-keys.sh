#!/bin/bash
# 把本仓库 keys.json 里的 agent-code 键位合并进本地 ~/.config/herdr-app/keys.json。
# 只覆盖 agent-code 自己的 section，不动你其他 layout/mod 的键位。
set -e
REPO="$(cd "$(dirname "$0")" && pwd)"
LOCAL="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/keys.json"

python3 - "$REPO/keys.json" "$LOCAL" <<'PY'
import json, sys, os
src, dst = sys.argv[1], sys.argv[2]
with open(src) as f: incoming = json.load(f)
try:
    with open(dst) as f: local = json.load(f)
except (FileNotFoundError, ValueError):
    local = {}
changed = False
for section, keys in incoming.items():
    if local.get(section) != keys:
        local[section] = keys
        changed = True
if changed:
    tmp = dst + ".tmp"
    with open(tmp, "w") as f:
        json.dump(local, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, dst)
    print(f"updated {dst}")
else:
    print(f"keys already in sync ({dst})")
PY
