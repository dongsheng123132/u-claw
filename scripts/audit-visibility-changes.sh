#!/usr/bin/env bash
# 找出"改过元数据但没推代码"的仓库 —— GitHub 可见性变更（public→private）的典型签名。
# 用法:
#   ./scripts/audit-visibility-changes.sh            # 用 gh 当前登录账号
#   ./scripts/audit-visibility-changes.sh <user>     # 指定账号
#   THRESHOLD=6 ./scripts/audit-visibility-changes.sh  # 阈值（小时），默认 12
#
# 判据: updated_at - pushed_at > 阈值小时  →  有人在没推代码的情况下改了仓库元数据
#       （改可见性 / 改名 / 改描述 / 加 topic 都会命中；转私有是危害最大的那种）
#
# 只读，不修改任何东西。

set -euo pipefail

OWNER="${1:-$(gh api user --jq .login)}"
THRESHOLD="${THRESHOLD:-12}"

to_epoch() {
  local ts="$1"
  if date -j -f "%Y-%m-%dT%H:%M:%SZ" "$ts" +%s >/dev/null 2>&1; then
    date -j -f "%Y-%m-%dT%H:%M:%SZ" "$ts" +%s   # macOS / BSD
  else
    date -d "$ts" +%s                            # GNU
  fi
}

echo "账号: $OWNER   阈值: ${THRESHOLD}h   时间: $(date '+%Y-%m-%d %H:%M:%S')"
echo

gh api "user/repos?per_page=100&affiliation=owner&visibility=all" --paginate \
  --jq '.[] | [.name, .private, .pushed_at, .updated_at, (.stargazers_count|tostring), (.open_issues_count|tostring)] | @tsv' \
| while IFS=$'\t' read -r name private pushed updated stars issues; do
    [ "$private" = "true" ] || continue
    pe=$(to_epoch "$pushed"); ue=$(to_epoch "$updated")
    gap=$(( (ue - pe) / 3600 ))
    if [ "$gap" -gt "$THRESHOLD" ]; then
      printf '%6dh  %-45s star=%-4s issue=%-4s updated=%s\n' \
        "$gap" "$name" "$stars" "$issues" "${updated%Z}"
    fi
  done

echo
echo "说明: 命中的仓请人工确认当时改了什么。若是 public→private，star/watcher 已被清除且不会自动恢复。"
