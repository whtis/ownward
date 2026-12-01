#!/bin/bash
set -euo pipefail
. "$(dirname "$0")/lib-msg.sh"
cd "$(dirname "$0")/.."
LABEL="${OWNWARD_RUNNER_LABEL:-ai.ownward.v4.runner}"
BUN="${OWNWARD_BUN:-$(command -v bun || true)}"
[ -n "$BUN" ] && [ -x "$BUN" ] || { echo "❌ 找不到可执行 bun"; exit 1; }
ownward_inherit_v4_env "$HOME/Library/LaunchAgents/${LABEL}.plist" "$(pwd)" "$BUN"
launchctl print "gui/$(id -u)/${LABEL}" | grep -E "state|pid"
"$BUN" src/runner/health.ts
