#!/bin/bash
# 把本仓库 keys.json 里的 agent-code 键位合并进本地 ~/.config/herdr-app/keys.json。
# 只覆盖 agent-code 自己的 section，不动你其他 layout/mod 的键位。
# 防呆：如果本地 section 存在仓库里没有（或值不同）的键，默认中止并提示回写，避免静默覆盖。
# 用法: ./sync-keys.sh [--force]
set -e
REPO="$(cd "$(dirname "$0")" && pwd)"
LOCAL="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/keys.json"
FORCE=0
if [ "${1:-}" = "--force" ]; then
    FORCE=1
fi

python3 - "$REPO/keys.json" "$LOCAL" "$FORCE" <<'PY'
import json, sys, os
src, dst, force = sys.argv[1], sys.argv[2], sys.argv[3] == "1"
with open(src) as f: incoming = json.load(f)
try:
    with open(dst) as f: local = json.load(f)
except (FileNotFoundError, ValueError):
    local = {}

conflicts = []
for section, keys in incoming.items():
    cur = local.get(section)
    if not isinstance(cur, dict):
        continue
    for k, v in cur.items():
        if k not in keys:
            conflicts.append((section, k, v, "<missing in repo>"))
        elif keys[k] != v:
            conflicts.append((section, k, v, keys[k]))

if conflicts and not force:
    print(f"ABORT: {dst} has local keys not matched in {src}:", file=sys.stderr)
    for section, k, lv, rv in conflicts:
        print(f"  [{section}] {k}: local={lv!r} vs repo={rv!r}", file=sys.stderr)
    print("Backport them to agent-code/keys.json first, or re-run with --force to overwrite.", file=sys.stderr)
    sys.exit(2)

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
