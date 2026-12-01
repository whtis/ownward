#!/bin/bash
set -euo pipefail
LABEL="${OWNWARD_RUNNER_LABEL:-ai.ownward.v4.runner}"; PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
launchctl disable "gui/$(id -u)/${LABEL}" 2>/dev/null || true
rm -f "$PLIST"
echo "Runner (${LABEL}) 已卸载；journal、token 与 blob 均保留"
