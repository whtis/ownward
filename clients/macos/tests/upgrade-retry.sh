#!/bin/bash
# Healthy fixture daemon + failing first installer + successful second installer.
set -euo pipefail
src="$(cd "$(dirname "$0")/.." && pwd)"
sandbox="$(mktemp -d /tmp/owretry.XXXXXX)"
fixture_port_file="$sandbox/port"
bun -e '
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/api/state") return Response.json({pid: process.pid, version: "1.0.0"});
      return new Response("<body>fixture-workbench</body>", {headers: {"content-type": "text/html"}});
    }
  });
  await Bun.write(process.argv[1], String(server.port));
' "$fixture_port_file" &
fixture_pid=$!
cleanup() {
  kill "$fixture_pid" 2>/dev/null || true
  wait "$fixture_pid" 2>/dev/null || true
  rm -rf "$sandbox"
}
trap cleanup EXIT
bundle="$sandbox/Retry.app/Contents"
fixture_home="$sandbox/user"
mkdir -p "$bundle/MacOS" "$bundle/Resources" "$fixture_home/.ownward/desktop/releases/1"
ln -s "$fixture_home/.ownward/desktop/releases/1" "$fixture_home/.ownward/desktop/current"
touch "$bundle/Resources/runtime.tar.gz"
cat > "$bundle/Info.plist" <<'EOF'
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Retry</string><key>CFBundleIdentifier</key><string>ai.ownward.retry-test</string><key>CFBundleVersion</key><string>2</string></dict></plist>
EOF
cat > "$bundle/Resources/bootstrap.sh" <<'EOF'
set -eu
if [ ! -e "$HOME/attempted" ]; then touch "$HOME/attempted"; echo fixture-upgrade-failed; exit 1; fi
touch "$HOME/retried"
EOF
swiftc -swift-version 5 -target "$(uname -m)-apple-macos14.0" \
  -framework CryptoKit -framework UserNotifications -framework Security -framework Network \
  "$src/tests/UpgradeRetry.swift" "$src/ConnectionManager.swift" "$src/ConnectPanel.swift" "$src/Ownward.swift" "$src/NotificationRouter.swift" "$src/DesktopSetup.swift" "$src/DesktopUpdater.swift" "$src"/Pet/*.swift -o "$bundle/MacOS/Retry"
codesign --force --sign - "$sandbox/Retry.app"
port="$(cat "$fixture_port_file")"
env -i HOME="$fixture_home" CFFIXED_USER_HOME="$fixture_home" PATH=/usr/bin:/bin \
  OWNWARD_DASHBOARD_PORT="$port" "$bundle/MacOS/Retry" --url "http://127.0.0.1:$port"
test -f "$fixture_home/retried"
