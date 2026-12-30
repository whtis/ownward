#!/bin/bash
set -euo pipefail
src="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d /tmp/owpet.XXXXXX)"
trap 'if [ -f "$tmp/pet-events-test" ]; then unlink "$tmp/pet-events-test"; fi; rmdir "$tmp"' EXIT
swiftc -swift-version 5 -target "$(uname -m)-apple-macos14.0" \
  -framework Cocoa -framework WebKit -framework Carbon -framework QuartzCore -framework CryptoKit -framework UserNotifications -framework Security -framework Network \
  "$src/tests/PetAnimation.swift" "$src/tests/PetEvents.swift" "$src/ConnectionManager.swift" "$src/ConnectPanel.swift" "$src/Ownward.swift" "$src/NotificationRouter.swift" "$src/DesktopSetup.swift" "$src/DesktopUpdater.swift" "$src"/Pet/*.swift \
  -o "$tmp/pet-events-test"
"$tmp/pet-events-test" "$src/Pet" "$@"
