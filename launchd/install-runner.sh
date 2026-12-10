#!/bin/bash
# Runner 生命周期与 daemon 隔离；仅显式执行本脚本才安装。
set -euo pipefail
. "$(dirname "$0")/lib-msg.sh"
[ "$(id -u)" -ne 0 ] || { msg "❌ Refusing to install the per-user Runner as root" "❌ 禁止以 root 安装用户级 Runner" >&2; exit 64; }
cd "$(dirname "$0")/.."
SOURCE_ROOT="$(pwd)"; ROOT="${OWNWARD_RELEASE_ROOT:-$SOURCE_ROOT}"; LABEL="${OWNWARD_RUNNER_LABEL:-ai.ownward.v4.runner}"; DOMAIN="gui/$(id -u)"; BUN="${OWNWARD_BUN:-$(command -v bun || true)}"
FORCE=0; REPAIR=0; [ "${1:-}" = "--force" ] && FORCE=1; if [ "${1:-}" = "--repair" ] && [ "${2:-}" = "CONFIRM_NO_ACTIVE_RUNNER" ]; then REPAIR=1; fi
[ -n "$BUN" ] && [ -x "$BUN" ] || { msg "❌ No executable bun found (install it: curl -fsSL https://bun.sh/install | bash)" "❌ 找不到可执行 bun"; exit 69; }

AGENT_DIR="$HOME/Library/LaunchAgents"; PLIST="$AGENT_DIR/${LABEL}.plist"; LOCK="$AGENT_DIR/.${LABEL}.install.lock"; LOCK_GUARD="$AGENT_DIR/.${LABEL}.install.guard"
mkdir -p "$AGENT_DIR"
TMP_PLIST=""; BACKUP=""; TRANSACTION=0; COMMITTED=0; RESTORING=0; QUIESCED=0; OLD_PID=0; STRICT_EXPECT=0; LOCK_HELD=0

# 用内核级 lockf 串行化安装锁的获取、stale 恢复与释放，消除多实例并发恢复时的 ABA 窃锁竞态
# （此前 A/B 可同时通过 old_pid/find 校验，A 重建新锁后 B 的 mv 按路径把 A 的活锁移走并删掉）。
acquire_install_lock() {
  [ ! -L "$LOCK_GUARD" ] || { msg "❌ Install lock guard is a symlink; refusing to continue" "❌ 安装锁守护文件是符号链接，拒绝继续" >&2; exit 75; }
  local rc=0
  (umask 077; lockf -k -t 5 "$LOCK_GUARD" /bin/bash -euo pipefail -c '
    lock="$1" agent_dir="$2" label="$3" my_pid="$4" lang="$5"
    lmsg() { if [ "$lang" = zh ]; then printf "%s\n" "$2"; else printf "%s\n" "$1"; fi; }
    if ! mkdir "$lock" 2>/dev/null; then
      old_pid="$(sed -n "s/^pid=//p" "$lock/owner" 2>/dev/null || true)"
      [[ "$old_pid" =~ ^[1-9][0-9]*$ ]] || { lmsg "❌ Install lock has an invalid owner; refusing to clean it up automatically" "❌ 安装锁 owner 非法，拒绝自动清理" >&2; exit 75; }
      if kill -0 "$old_pid" 2>/dev/null; then
        lmsg "❌ Another Runner installer is already running (pid=$old_pid)" "❌ Runner 安装器已有实例在运行(pid=${old_pid})" >&2
        exit 75
      fi
      [ "$(find "$lock" -mindepth 1 -maxdepth 1 -print 2>/dev/null)" = "$lock/owner" ] || { lmsg "❌ Install lock has unexpected contents; refusing to clean it up automatically" "❌ 安装锁内容异常，拒绝自动清理" >&2; exit 75; }
      stale="$agent_dir/.${label}.install.stale.${my_pid}.$RANDOM"
      mv "$lock" "$stale" 2>/dev/null || { lmsg "❌ The stale install lock was claimed by another installer; please retry" "❌ stale 安装锁已被其他安装器认领，请重试" >&2; exit 75; }
      rm -f "$stale/owner"
      rmdir "$stale" 2>/dev/null || { lmsg "❌ Failed to clean up the stale install lock" "❌ stale 安装锁清理失败" >&2; exit 75; }
      mkdir "$lock" 2>/dev/null || { lmsg "❌ Lost the race for the install lock; please retry" "❌ 安装锁竞争失败，请重试" >&2; exit 75; }
    fi
    printf "pid=%s\n" "$my_pid" > "$lock/owner"
    chmod 700 "$lock"
    chmod 600 "$lock/owner"
  ' _ "$LOCK" "$AGENT_DIR" "$LABEL" "$$" "$OWNWARD_MSG_LANG") || rc=$?
  [ "$rc" -eq 0 ] || exit "$rc"
  LOCK_HELD=1
}
release_install_lock() {
  local owner_pid
  owner_pid="$(sed -n 's/^pid=//p' "$LOCK/owner" 2>/dev/null || true)"
  if [ "$LOCK_HELD" = 0 ] && [ "$owner_pid" != "$$" ]; then return 0; fi
  LOCK_HELD=0
  if [ ! -L "$LOCK_GUARD" ] && command -v lockf >/dev/null 2>&1; then
    (umask 077; lockf -k -s -t 5 "$LOCK_GUARD" /bin/bash -c '
      lock="$1" my_pid="$2"
      if [ "$(sed -n "s/^pid=//p" "$lock/owner" 2>/dev/null || true)" = "$my_pid" ]; then
        rm -f "$lock/owner" 2>/dev/null || true
        rmdir "$lock" 2>/dev/null || true
      fi
    ' _ "$LOCK" "$$") 2>/dev/null || true
  elif [ "$owner_pid" = "$$" ]; then
    rm -f "$LOCK/owner" 2>/dev/null || true
    rmdir "$LOCK" 2>/dev/null || true
  fi
}

parse_health() { "$BUN" -e 'const x=JSON.parse(process.argv[1]);if(x.ok!==true||!Number.isSafeInteger(x.pid)||x.pid<0||typeof x.draining!=="boolean"||!Array.isArray(x.activeRuns)||x.activeRuns.some(v=>typeof v!=="string")||(x.runnerApiVersion!==undefined&&!Number.isSafeInteger(x.runnerApiVersion))||(x.capabilities!==undefined&&(!Array.isArray(x.capabilities)||x.capabilities.some(v=>typeof v!=="string"))))process.exit(65);console.log(x.activeRuns.length)' "$1"; }
# REQUIRED_PROVIDERS 来自【新】配置，只能用来验证【重启后】的新 Runner。
# 升级前的探针面对的是按旧配置启动的旧 Runner——新启用一个 provider（如 codex 从 disabled 改 enabled）时
# 旧 Runner 必然没注册它，若在此强求就会「任何新增 provider 都被自己卡死」，还误报成「Runner 不可达」
# （2026-08-21 在独立测试机实测验证）。故 providers 与 expected-build 一样只在 strict 阶段生效。
strict_args() { [ "$STRICT_EXPECT" = 0 ] && return 0;printf '%s\n' --expected-build "$BUILD_IDENTITY";for provider in $REQUIRED_PROVIDERS;do printf '%s\n' --required-provider "$provider";done; }
health_json() { local args=(); while IFS= read -r value; do args+=("$value"); done < <(strict_args); (cd "$ROOT" && OWNWARD_DATA_ROOT="$DATA_ROOT" "$BUN" src/runner/health.ts "$@" ${args[@]+"${args[@]}"}) 2>/dev/null; }
health_probe() { local args=(); while IFS= read -r value; do args+=("$value"); done < <(strict_args); (cd "$ROOT" && OWNWARD_DATA_ROOT="$DATA_ROOT" "$BUN" src/runner/health.ts "$@" ${args[@]+"${args[@]}"}) 2>&1; }
supports() { "$BUN" -e 'const x=JSON.parse(process.argv[1]);process.exit(Array.isArray(x.capabilities)&&x.capabilities.includes(process.argv[2])?0:1)' "$1" "$2"; }
require_draining() { "$BUN" -e 'process.exit(JSON.parse(process.argv[1]).draining===true?0:1)' "$1"; }
require_not_draining() { "$BUN" -e 'process.exit(JSON.parse(process.argv[1]).draining===false?0:1)' "$1"; }
bootstrap_retry() { local i; for i in 1 2 3 4 5; do launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null && return 0; sleep 2; done; return 1; }
health_deadline() { local expected="${1:-0}" i status; STRICT_EXPECT="$expected"; for i in $(seq 1 30); do if status="$(health_json)" && parse_health "$status" >/dev/null; then LAST_HEALTH="$status"; STRICT_EXPECT=0; return 0; fi; sleep 1; done; STRICT_EXPECT=0; return 1; }
resume_existing() { local status; status="$(health_json)" || return 1; supports "$status" resume || return 0; health_json --resume-control-only >/dev/null || return 1; status="$(health_json)" || return 1; parse_health "$status" >/dev/null || return 1; require_not_draining "$status" || return 1; QUIESCED=0; }
restore_previous() {
  [ "$RESTORING" = 0 ] || return 1; RESTORING=1
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  if [ -n "$BACKUP" ] && [ -f "$BACKUP" ]; then mv -f "$BACKUP" "$PLIST"; chmod 600 "$PLIST"; launchctl enable "$DOMAIN/$LABEL" && bootstrap_retry && health_deadline
  else rm -f "$PLIST"; fi
}
cleanup() { [ -z "$TMP_PLIST" ] || rm -f "$TMP_PLIST"; [ -z "$BACKUP" ] || rm -f "$BACKUP"; release_install_lock; }
on_exit() { local rc=$?; trap - EXIT ERR; trap '' INT TERM; if [ "$rc" -ne 0 ] && [ "$TRANSACTION" = 1 ] && [ "$COMMITTED" = 0 ]; then echo "Runner install failed; restoring previous launchd definition" >&2; if ! restore_previous; then cleanup; echo "❌ previous Runner restore/health failed" >&2; exit 70; fi; fi; if [ "$rc" -ne 0 ] && [ "$QUIESCED" = 1 ]; then resume_existing || { cleanup; echo "❌ failed to resume previous Runner" >&2; exit 70; }; fi; cleanup; exit "$rc"; }
on_error() { local rc=$?; trap - ERR; exit "$rc"; }
trap on_exit EXIT
trap on_error ERR
trap 'exit 130' INT
trap 'exit 143' TERM

acquire_install_lock
ownward_inherit_v4_env "$PLIST" "$SOURCE_ROOT" "$BUN"
DATA_ROOT="${OWNWARD_DATA_ROOT:-$SOURCE_ROOT/data}"; CONFIG_ROOT="${OWNWARD_CONFIG_ROOT:-$SOURCE_ROOT}"
BUILD_IDENTITY="${OWNWARD_RUNNER_BUILD_IDENTITY:-$(cd "$ROOT" && OWNWARD_CONFIG_ROOT="$CONFIG_ROOT" "$BUN" src/runner/build-identity.ts "$ROOT")}"
mkdir -p "$DATA_ROOT/logs"; chmod 700 "$DATA_ROOT" "$DATA_ROOT/logs"; touch "$DATA_ROOT/logs/runner-v4.log"; chmod 600 "$DATA_ROOT/logs/runner-v4.log"
TMP_PLIST="$(mktemp "$AGENT_DIR/.${LABEL}.tmp.XXXXXX")"
REQUIRED_PROVIDERS="$(cd "$ROOT"&&OWNWARD_CONFIG_ROOT="$CONFIG_ROOT" "$BUN" -e 'import{cfg}from"./src/util.ts";console.log(Object.entries(cfg.providers??{}).filter(([,v])=>v?.enabled!==false).map(([id])=>id==="claude-code"?"claude":id).filter(id=>id==="claude"||id==="codex").join(" "))' 2>/dev/null||printf 'claude codex')"

cp "$ROOT/launchd/ownward-runner.plist.template" "$TMP_PLIST"
PROGRAM_ARGUMENTS_JSON="$("$BUN" -e 'console.log(JSON.stringify([process.argv[1], "src/runner/entry.ts"]))' "$BUN")"
plutil -replace Label -string "$LABEL" "$TMP_PLIST"
plutil -replace ProgramArguments -json "$PROGRAM_ARGUMENTS_JSON" "$TMP_PLIST"
plutil -replace WorkingDirectory -string "$ROOT" "$TMP_PLIST"
plutil -replace EnvironmentVariables.HOME -string "$HOME" "$TMP_PLIST"
LAUNCHD_PATH="$(ownward_build_launchd_path)"
plutil -replace EnvironmentVariables.PATH -string "$LAUNCHD_PATH" "$TMP_PLIST"
plutil -replace EnvironmentVariables.OWNWARD_DATA_ROOT -string "$DATA_ROOT" "$TMP_PLIST"
plutil -replace EnvironmentVariables.OWNWARD_SOURCE_ROOT -string "$SOURCE_ROOT" "$TMP_PLIST"
plutil -replace EnvironmentVariables.OWNWARD_CONFIG_ROOT -string "$CONFIG_ROOT" "$TMP_PLIST"
plutil -replace EnvironmentVariables.OWNWARD_RUNNER_BUILD_IDENTITY -string "$BUILD_IDENTITY" "$TMP_PLIST"
[ -z "${OWNWARD_V4_OVERLAY:-}" ] || plutil -replace EnvironmentVariables.OWNWARD_V4_OVERLAY -string "$OWNWARD_V4_OVERLAY" "$TMP_PLIST"
[ -z "${OWNWARD_CONFIG_OVERLAY:-}" ] || plutil -replace EnvironmentVariables.OWNWARD_CONFIG_OVERLAY -string "$OWNWARD_CONFIG_OVERLAY" "$TMP_PLIST"
[ -z "${OWNWARD_COMPAT_V3:-}" ] || plutil -replace EnvironmentVariables.OWNWARD_COMPAT_V3 -string "$OWNWARD_COMPAT_V3" "$TMP_PLIST"
plutil -replace StandardOutPath -string "$DATA_ROOT/logs/runner-v4.log" "$TMP_PLIST"
plutil -replace StandardErrorPath -string "$DATA_ROOT/logs/runner-v4.log" "$TMP_PLIST"
plutil -lint "$TMP_PLIST" >/dev/null

# 不依赖 job registry 的展示状态：旧 plist 存在即要求 capability-authenticated health。
if [ -f "$PLIST" ]; then
  if ! STATUS="$(health_probe)"; then
    [ "$REPAIR" = 1 ] || { msg "❌ The installed Runner is unreachable; only after confirming no Runner process is alive, rerun with --repair CONFIRM_NO_ACTIVE_RUNNER" "❌ 已安装 Runner 不可达；仅核实无活进程后可用 --repair CONFIRM_NO_ACTIVE_RUNNER" >&2; exit 69; }
    echo "$STATUS" | grep -Eq 'ENOENT|ECONNREFUSED' || { msg "❌ --repair only applies when the socket is clearly missing or refusing connections" "❌ repair 只接受明确的 socket 不存在/拒绝连接" >&2; exit 69; }
    INSTANCE_DIR="$DATA_ROOT/runner/.instance-lock"; INSTANCE="$INSTANCE_DIR/owner.json"; SOCKET="$DATA_ROOT/runner/runner.sock"; if [ -e "$SOCKET" ] || [ -L "$SOCKET" ]; then msg "❌ repair refused: the Runner socket path still exists" "❌ repair 拒绝：Runner socket 路径仍存在" >&2; exit 75; fi; if [ -d "$INSTANCE_DIR" ]; then [ -f "$INSTANCE" ] || { msg "❌ repair refused: instance lock owner is missing" "❌ repair 拒绝：instance lock owner 缺失" >&2; exit 75; }; pid="$("$BUN" -e 'try{const x=JSON.parse(await Bun.file(process.argv[1]).text());if(!Number.isSafeInteger(x.pid)||x.pid<=0)process.exit(1);console.log(x.pid)}catch{process.exit(1)}' "$INSTANCE")" || { msg "❌ repair refused: instance lock owner is invalid" "❌ repair 拒绝：instance lock owner 非法" >&2; exit 75; }; ! kill -0 "$pid" 2>/dev/null || { msg "❌ repair refused: Runner pid $pid is still alive" "❌ repair 拒绝：Runner pid ${pid} 仍存活" >&2; exit 75; }; rm -f "$INSTANCE"; rmdir "$INSTANCE_DIR" 2>/dev/null || { msg "❌ repair refused: instance lock has unknown contents" "❌ repair 拒绝：instance lock 含未知内容" >&2; exit 75; }; fi; printf '%s\n' "$(date -u +%FT%TZ) repair-confirmed pid=$$" >> "$DATA_ROOT/runner-repair-audit.log"; chmod 600 "$DATA_ROOT/runner-repair-audit.log"; STATUS='{"ok":true,"pid":0,"draining":false,"activeRuns":[]}';
  fi
  ACTIVE="$(parse_health "$STATUS")" || { msg "❌ Runner health response has an invalid schema; refusing to upgrade" "❌ Runner health schema 非法，拒绝升级" >&2; exit 65; }
  OLD_PID="$("$BUN" -e 'console.log(JSON.parse(process.argv[1]).pid||0)' "$STATUS")"
  [ "$FORCE" = 0 ] || msg "⚠️ --force no longer bypasses the active-run safety gate" "⚠️ --force 不再绕过 active-run 安全门" >&2
  if supports "$STATUS" quiesce; then health_json --quiesce-control-only >/dev/null; QUIESCED=1; STATUS="$(health_json)"; ACTIVE="$(parse_health "$STATUS")"; require_draining "$STATUS"; fi
  for _ in $(seq 1 60); do [ "$ACTIVE" -eq 0 ] && break; sleep 1; STATUS="$(health_json)" || exit 69; ACTIVE="$(parse_health "$STATUS")" || exit 65; done
  [ "$ACTIVE" -eq 0 ] || { msg "❌ Timed out draining the Runner; $ACTIVE run(s) still active. Wait for running tasks to finish, then rerun bash install.sh" "❌ Runner drain 超时，仍有 ${ACTIVE} 个 active run" >&2; exit 75; }
  # TOCTOU 门：Runner 已 quiesce，且紧邻 bootout 再确认一次没有 active command。
  if [ "$REPAIR" = 1 ]; then STATUS='{"ok":true,"pid":0,"draining":false,"activeRuns":[]}'; elif [ "$QUIESCED" = 1 ]; then health_json --quiesce-control-only >/dev/null; STATUS="$(health_json)"; else STATUS="$(health_json)"; fi; ACTIVE="$(parse_health "$STATUS")"; [ "$ACTIVE" -eq 0 ] || { msg "❌ An active run reappeared on the Runner right before the switch" "❌ Runner 在切换前重新出现 active run" >&2; exit 75; }
fi

if [ -f "$PLIST" ]; then BACKUP="$(mktemp "$AGENT_DIR/.${LABEL}.rollback.XXXXXX")"; cp "$PLIST" "$BACKUP"; chmod 600 "$BACKUP"; fi
TRANSACTION=1
mv -f "$TMP_PLIST" "$PLIST"; chmod 600 "$PLIST"
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl enable "$DOMAIN/$LABEL"
bootstrap_retry
health_deadline 1
NEW_PID="$("$BUN" -e 'const x=JSON.parse(process.argv[1]);if(!Number.isSafeInteger(x.pid)||x.pid<=0||x.buildIdentity!==process.argv[2])process.exit(1);console.log(x.pid)' "$LAST_HEALTH" "$BUILD_IDENTITY")"
[ "$OLD_PID" -eq 0 ] || [ "$NEW_PID" -ne "$OLD_PID" ] || { msg "❌ The new Runner pid did not change; refusing to treat the old process as healthy" "❌ 新 Runner pid 未变化，拒绝旧进程假健康" >&2; exit 70; }
COMMITTED=1
echo "✅ Ownward Runner installed and healthy; daemon lifecycle was not touched"
