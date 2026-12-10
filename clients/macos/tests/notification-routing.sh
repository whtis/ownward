#!/bin/bash
set -euo pipefail
src="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d /tmp/ownotify.XXXXXX)"
trap 'rm -rf "$tmp"' EXIT
swiftc -swift-version 5 -target "$(uname -m)-apple-macos14.0" \
  -framework Cocoa -framework WebKit -framework Carbon -framework QuartzCore -framework CryptoKit -framework UserNotifications -framework Security -framework Network \
  "$src/tests/NotificationRouting.swift" "$src/ConnectionManager.swift" "$src/ConnectPanel.swift" "$src/Ownward.swift" "$src/NotificationRouter.swift" "$src/DesktopSetup.swift" "$src/DesktopUpdater.swift" "$src"/Pet/*.swift \
  -o "$tmp/notification-routing-test"
"$tmp/notification-routing-test"
