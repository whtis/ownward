#!/bin/bash
set -euo pipefail
src="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d /tmp/owconn.XXXXXX)"
mock_pid=""
cleanup() {
  if [ -n "$mock_pid" ]; then
    kill "$mock_pid" 2>/dev/null || true
    wait "$mock_pid" 2>/dev/null || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

port_file="$tmp/mock.port"
port_file_b="$tmp/mock-b.port"
bun -e '
  const serverA = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/api/auth/session" && req.method === "POST") {
        const auth = req.headers.get("authorization") || "";
        if (auth !== "Bearer valid-test-token") {
          return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
        }
        return new Response(
          JSON.stringify({ ok: true, authRequired: true, authenticated: true, hostName: "MockHostA", version: "1.0.0", build: "test", assistantName: "Ownward" }),
          { status: 200, headers: { "content-type": "application/json", "set-cookie": "ownward_token=valid-test-token; HttpOnly; SameSite=Strict; Path=/" } }
        );
      }
      return Response.json({ ok: true });
    }
  });
  const serverB = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/api/auth/session" && req.method === "POST") {
        const auth = req.headers.get("authorization") || "";
        if (auth !== "Bearer token-host-b") {
          return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
        }
        return new Response(
          JSON.stringify({ ok: true, authRequired: true, authenticated: true, hostName: "MockHostB", version: "1.0.0", build: "test", assistantName: "Ownward" }),
          { status: 200, headers: { "content-type": "application/json", "set-cookie": "ownward_token=token-host-b; HttpOnly; SameSite=Strict; Path=/" } }
        );
      }
      return Response.json({ ok: true });
    }
  });
  await Bun.write(process.argv[1], String(serverA.port));
  await Bun.write(process.argv[2], String(serverB.port));
' "$port_file" "$port_file_b" &
mock_pid=$!

for _ in $(seq 1 40); do
  [ -s "$port_file" ] && [ -s "$port_file_b" ] && break
  sleep 0.05
done
port="$(cat "$port_file")"
port_b="$(cat "$port_file_b")"

swiftc -swift-version 5 -target "$(uname -m)-apple-macos14.0" \
  -framework Cocoa -framework WebKit -framework Carbon -framework QuartzCore -framework CryptoKit -framework UserNotifications -framework Security -framework Network \
  "$src/tests/ConnectionLogic.swift" "$src/ConnectionManager.swift" "$src/ConnectPanel.swift" "$src/Ownward.swift" "$src/NotificationRouter.swift" "$src/DesktopSetup.swift" "$src/DesktopUpdater.swift" "$src"/Pet/*.swift \
  -o "$tmp/connection-logic-test"
OWNWARD_MOCK_REMOTE_URL="http://127.0.0.1:$port" OWNWARD_MOCK_REMOTE_URL_B="http://127.0.0.1:$port_b" "$tmp/connection-logic-test"
