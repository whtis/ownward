#!/bin/bash
# Called by the native shell for initial setup, a stopped service, or a new DMG.
set -euo pipefail
umask 077
resources="$(cd "$(dirname "$0")" && pwd)"
desktop="$HOME/.ownward/desktop"
agents="$HOME/Library/LaunchAgents"
runner="${OWNWARD_RUNNER_LABEL:-ai.ownward.v4.runner}"
daemon="${OWNWARD_DAEMON_LABEL:-ai.ownward.v4.daemon}"
domain="gui/$(id -u)"

mkdir -p "$desktop"
if [ "${1:-}" != --locked ]; then
  exec /usr/bin/lockf -k "$desktop/bootstrap.lock" /bin/bash "$0" --locked
fi

step() { printf 'OWNWARD_STEP %s\n' "$1"; }
start_existing() {
  local label="$1" plist="$agents/$1.plist"
  # 切到远程模式时会 disable + bootout 本机服务；切回本机时必须先 enable 再 bootstrap
  launchctl enable "$domain/$label" 2>/dev/null || true
  if ! launchctl print "$domain/$label" >/dev/null 2>&1; then
    local ok=0
    for _ in 1 2 3 4 5; do
      if launchctl print "$domain/$label" >/dev/null 2>&1 || launchctl bootstrap "$domain" "$plist" 2>/dev/null; then
        ok=1
        break
      fi
      sleep 1
    done
    [ "$ok" = 1 ] || launchctl bootstrap "$domain" "$plist"
  fi
  launchctl kickstart "$domain/$label"  # no -k; preserve running sessions
}
wait_runner_ready() {
  local plist="$1" source_dir="$2" bun_bin data_root
  bun_bin="$(plutil -extract ProgramArguments.0 raw -o - "$plist" 2>/dev/null || true)"
  data_root="$(plutil -extract EnvironmentVariables.OWNWARD_DATA_ROOT raw -o - "$plist" 2>/dev/null || true)"
  [ -n "$data_root" ] || data_root="$source_dir/data"
  [ -x "$bun_bin" ] && [ -f "$source_dir/src/runner/health.ts" ] || return 0
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if (cd "$source_dir" && OWNWARD_DATA_ROOT="$data_root" "$bun_bin" src/runner/health.ts >/dev/null 2>&1); then
      return 0
    fi
    sleep 0.5
  done
  return 0
}
foreign=0
for label in "$runner" "$daemon"; do
  plist="$agents/$label.plist"
  [ -f "$plist" ] || continue
  source_dir="$(plutil -extract WorkingDirectory raw -o - "$plist")"
  case "$source_dir" in "$desktop/releases/"*) ;; *) foreign=1 ;; esac
  step '正在检查已有服务…'
  start_existing "$label"
  if [ "$label" = "$runner" ]; then
    wait_runner_ready "$plist" "$source_dir"
  fi
done
if [ "$foreign" = 1 ] || [ ! -f "$resources/runtime.tar.gz" ]; then
  if [ -f "$agents/$runner.plist" ] && [ -f "$agents/$daemon.plist" ]; then exit 0; fi
  echo '后台服务不完整。请在原安装目录运行 install.sh 修复，或使用包含后台的 DMG。' >&2
  exit 69
fi

build="$(plutil -extract CFBundleVersion raw -o - "$resources/../Info.plist")"
[[ "$build" =~ ^[1-9][0-9]*$ ]] || exit 65
runtime="$desktop/releases/$build"
old="$(readlink "$desktop/current" || true)"
if [ -f "$agents/$runner.plist" ] && [ -f "$agents/$daemon.plist" ] && [ -n "$old" ]; then
  # Same (or older) app can reconnect without downgrading a newer service.
  old_build="$(basename "$old")"
  if [[ "$old_build" =~ ^[1-9][0-9]*$ ]] && [ "$old_build" -ge "$build" ]; then exit 0; fi
fi
step '正在准备本地运行文件…'
if [ ! -d "$runtime" ]; then
  mkdir -p "$desktop/releases"
  stage="$(mktemp -d "$desktop/releases/.unpack.XXXXXX")"
  trap 'rm -rf "$stage"' EXIT
  tar -xzf "$resources/runtime.tar.gz" -C "$stage"
  install -m 755 "$resources/../Helpers/bun" "$stage/bin/bun"
  mv "$stage" "$runtime"
fi

# The allow-switch applies only to the DMG-owned releases recognized above.
# Keep mutable data and configuration separate from every immutable version.
export OWNWARD_ALLOW_SWITCH_SOURCE=1 OWNWARD_CONFIG_ROOT="$desktop/config" OWNWARD_DATA_ROOT="$desktop/data"
install_release() (
  cd "$1"
  export OWNWARD_BUN="$PWD/bin/bun" PATH="$PWD/bin:$PATH"
  /bin/bash install.sh --bundled </dev/null
)
step '正在安装本机服务…'
if ! install_release "$runtime"; then
  # Each installer restores its own plist on failure. If Runner had already
  # advanced before daemon failed, restore the previous pair through its installer.
  runner_source="$(plutil -extract WorkingDirectory raw -o - "$agents/$runner.plist" 2>/dev/null || true)"
  if [ "$runner_source" = "$runtime" ] && [ -n "$old" ] && [ "$old" != "$runtime" ] && [ -x "$old/bin/bun" ]; then
    step '正在恢复上个版本…'
    install_release "$old"
  fi
  echo '后台升级未完成，请确认当前任务已结束，再重试。' >&2
  exit 1
fi
# Only expose the new CLI after the new daemon and Runner have both passed health.
cd "$desktop"
ln -s "$runtime" ".current.$$"
mv -fh ".current.$$" current
