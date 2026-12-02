#!/bin/bash
# Mount the exact release, copy the app, and exercise the window -> installer ->
# launchd -> onboarding path with an isolated home, port, config and labels.
set -euo pipefail
image="${1:?usage: smoke-dmg.sh /path/to/Ownward-macOS-arm64.dmg}"
image="$(cd "$(dirname "$image")" && pwd)/$(basename "$image")"
(cd "$(dirname "$image")" && shasum -a 256 -c "$(basename "$image").sha256")
tmp="$(mktemp -d /tmp/owd.XXXXXX)"
test_home="$tmp/user"
label="ai.ownward.dmg-test.$(basename "$tmp")"
domain="gui/$(id -u)"
cleanup() {
  launchctl bootout "$domain/$label.daemon" >/dev/null 2>&1 || true
  launchctl bootout "$domain/$label.runner" >/dev/null 2>&1 || true
  if mount | grep -Fq " on $tmp/mount "; then hdiutil detach "$tmp/mount"; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
mkdir -p "$test_home" "$tmp/mount"
hdiutil attach -readonly -nobrowse -mountpoint "$tmp/mount" "$image" >/dev/null
[ "$(readlink "$tmp/mount/Applications")" = /Applications ]
ditto "$tmp/mount/Ownward.app" "$tmp/Ownward.app"
hdiutil detach "$tmp/mount"
codesign --verify --deep --strict "$tmp/Ownward.app"
port="$(bun -e 'const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response()}); console.log(server.port); server.stop()')"
url="http://127.0.0.1:$port"
cat > "$tmp/config.json" <<EOF
{"dashboard":{"port":$port,"listen":"loopback"},"heartbeat":{"enabled":false},"digest":{"enabled":false}}
EOF
app="$tmp/Ownward.app/Contents/MacOS/Ownward"
run_window() {
  local target="${1:-$app}" flags=()
  if [ ! -e "$test_home/Library/LaunchAgents/$label.daemon.plist" ]; then flags=(OWNWARD_DASHBOARD_PORT="$port"); fi
  env -i HOME="$test_home" CFFIXED_USER_HOME="$test_home" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    OWNWARD_RUNNER_LABEL="$label.runner" OWNWARD_DAEMON_LABEL="$label.daemon" \
    OWNWARD_CONFIG_OVERLAY="$tmp/config.json" ${flags[@]+"${flags[@]}"} \
    "$target" --snapshot "$tmp/onboarding.png" --wait 2 --eval 'document.querySelector(".nx-ob-card[data-mode=inline] .nx-ob-title") ? "onboarding-visible" : document.body.innerText.slice(0,500)'
}
run_window > "$tmp/window.log" || { cat "$tmp/window.log"; tail -n 12 "$test_home"/.ownward/desktop/data/logs/{daemon,runner}-v4.log || true; exit 1; }
cat "$tmp/window.log"
[ -s "$tmp/onboarding.png" ]
grep -Fq "url: $url" "$tmp/window.log"
grep -Fq 'eval: onboarding-visible' "$tmp/window.log"
grep -Fq 'errors: none' "$tmp/window.log"
curl -fsS "$url/api/onboarding/state" | bun -e 'const s=await Bun.stdin.json(); console.log("onboarding state", JSON.stringify(s).slice(0,200)); if(s.ok !== true || s.state?.completedAt !== null || s.state?.dismissedAt !== null) process.exit(1)'
for kind in runner daemon; do
  plist="$test_home/Library/LaunchAgents/$label.$kind.plist"
  [ "$(plutil -extract EnvironmentVariables.HOME raw -o - "$plist")" = "$test_home" ]
  launchctl print "$domain/$label.$kind" | grep 'state = running' >/dev/null
done
pid_before="$(curl -fsS "$url/api/state" | bun -e 'console.log((await Bun.stdin.json()).pid)')"
run_window >/dev/null
pid_after="$(curl -fsS "$url/api/state" | bun -e 'console.log((await Bun.stdin.json()).pid)')"
[ "$pid_before" = "$pid_after" ]
launchctl bootout "$domain/$label.daemon"
launchctl bootout "$domain/$label.runner"
run_window > "$tmp/recovery.log"
grep -Fq 'eval: onboarding-visible' "$tmp/recovery.log"
# Exercise a newer build using a freshly signed, disposable copy of the exact
# payload. The release image and the installed artifact above remain untouched.
build="$(plutil -extract CFBundleVersion raw -o - "$tmp/Ownward.app/Contents/Info.plist")"
next=$((build+1))
ditto "$tmp/Ownward.app" "$tmp/Next.app"
plutil -replace CFBundleVersion -string "$next" "$tmp/Next.app/Contents/Info.plist"
codesign --force --sign - "$tmp/Next.app" >/dev/null
desktop="$test_home/.ownward/desktop"
echo keep > "$desktop/data/smoke-sentinel"
config_hash="$(shasum "$desktop/config/config.json")"
run_window "$tmp/Next.app/Contents/MacOS/Ownward" > "$tmp/upgrade.log" || { cat "$tmp/upgrade.log"; exit 1; }
grep -Fq 'eval: onboarding-visible' "$tmp/upgrade.log"
[ "$(basename "$(readlink "$desktop/current")")" = "$next" ]
[ "$(cat "$desktop/data/smoke-sentinel")" = keep ]
[ "$(shasum "$desktop/config/config.json")" = "$config_hash" ]
for kind in runner daemon; do
  plist="$test_home/Library/LaunchAgents/$label.$kind.plist"
  [ "$(plutil -extract WorkingDirectory raw -o - "$plist")" = "$desktop/releases/$next" ]
done

echo "DMG bootstrap, warm launch, configured port, stopped-service recovery and in-place upgrade passed."
