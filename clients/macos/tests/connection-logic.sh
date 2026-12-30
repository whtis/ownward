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
  const markFailure = () => require("node:fs").writeFileSync(process.argv[3], "unexpected request");
  function sessionHeaders(token) {
    const headers = new Headers({ "content-type": "application/json" });
    headers.append("set-cookie", "ownward_token=" + token + "; HttpOnly; SameSite=Strict; Path=/");
    headers.append("set-cookie", "ownward_ui_session=test-session; HttpOnly; SameSite=Strict; Path=/");
    return headers;
  }
  const serverA = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/api/assistant/send") return new Response(null, { status: 401 });
      if (u.pathname === "/redirect-forbidden") markFailure();
      if (u.pathname === "/api/auth/session" && req.method === "POST") {
        const auth = req.headers.get("authorization") || "";
        if (auth !== "Bearer valid-test-token" && auth !== "Bearer rotated") {
          return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
        }
        return new Response(
          JSON.stringify({ ok: true, authRequired: true, authenticated: true, hostName: "MockHostA", version: "1.0.0", build: "test", assistantName: "Ownward" }),
          { status: 200, headers: sessionHeaders(auth.slice(7)) }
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
        if (auth === "Bearer valid-test-token" || req.headers.has("cookie")) markFailure();
        if (auth === "Bearer redirect") return Response.redirect(serverA.url.origin + "/redirect-forbidden", 307);
        if (auth === "Bearer html") return new Response("login", { headers: {"content-type":"text/html"} });
        if (auth === "Bearer invalid") return Response.json({ ok:true, authRequired:false, authenticated:false });
        if (auth === "Bearer missing") return Response.json({ ok:true, authRequired:true, authenticated:true });
        if (auth === "Bearer partial") return Response.json({ ok:true, authRequired:true, authenticated:true },
          { headers: {"set-cookie":"ownward_token=partial; HttpOnly; SameSite=Strict; Path=/"} });
        if (auth === "Bearer exposed") return Response.json({ ok:true, authRequired:true, authenticated:true },
          { headers: {"set-cookie":"ownward_token=exposed; Path=/"} });
        if (auth !== "Bearer token-host-b") {
          return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
        }
        return new Response(
          JSON.stringify({ ok: true, authRequired: true, authenticated: true, hostName: "MockHostB", version: "1.0.0", build: "test", assistantName: "Ownward" }),
          { status: 200, headers: sessionHeaders("token-host-b") }
        );
      }
      return Response.json({ ok: true });
    }
  });
  await Bun.write(process.argv[1], String(serverA.port));
  await Bun.write(process.argv[2], String(serverB.port));
' "$port_file" "$port_file_b" "$tmp/unexpected" &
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
test ! -e "$tmp/unexpected" || { echo "unexpected redirect or reused credential" >&2; exit 1; }
