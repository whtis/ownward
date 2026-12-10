#!/bin/bash
# Transactionally install/restart only the daemon. Runner lifecycle remains separate.
set -euo pipefail
. "$(dirname "$0")/lib-msg.sh"
[ "$(id -u)" -ne 0 ] || { msg "❌ Refusing to install the per-user daemon as root" "❌ 禁止以 root 安装用户 daemon" >&2; exit 64; }
cd "$(dirname "$0")/.."
SOURCE_ROOT="$(pwd)"; ROOT="${OWNWARD_RELEASE_ROOT:-$SOURCE_ROOT}"
LABEL="${OWNWARD_DAEMON_LABEL:-ai.ownward.v4.daemon}"; DOMAIN="gui/$(id -u)"; BUN="${OWNWARD_BUN:-$(command -v bun || true)}"
[ -n "$BUN" ] && [ -x "$BUN" ] || { msg "❌ No executable bun found (install it: curl -fsSL https://bun.sh/install | bash)" "❌ 找不到可执行 bun"; exit 69; }
AGENT_DIR="$HOME/Library/LaunchAgents"; PLIST="$AGENT_DIR/$LABEL.plist"
ownward_inherit_v4_env "$PLIST" "$SOURCE_ROOT" "$BUN"
DATA_ROOT="${OWNWARD_DATA_ROOT:-$SOURCE_ROOT/data}"; CONFIG_ROOT="${OWNWARD_CONFIG_ROOT:-$SOURCE_ROOT}"
BUILD_IDENTITY="${OWNWARD_BUILD_IDENTITY:-$(cd "$ROOT" && OWNWARD_CONFIG_ROOT="$CONFIG_ROOT" "$BUN" src/runner/build-identity.ts --daemon "$ROOT")}"
RUNNER_BUILD_IDENTITY="${OWNWARD_RUNNER_BUILD_IDENTITY:-$(cd "$ROOT" && OWNWARD_CONFIG_ROOT="$CONFIG_ROOT" "$BUN" src/runner/build-identity.ts "$ROOT")}"
OBSERVATION_SEC="${OWNWARD_OBSERVATION_SEC:-0}"
PORT="${OWNWARD_DASHBOARD_PORT:-$(cd "$ROOT" && OWNWARD_CONFIG_ROOT="$CONFIG_ROOT" "$BUN" -e 'import{cfg}from"./src/util.ts";console.log(cfg.dashboard?.port||4517)')}"
LAUNCHD_PATH="$(ownward_build_launchd_path)"
TMP_PLIST="$(mktemp "$AGENT_DIR/.$LABEL.tmp.XXXXXX")"; BACKUP=""; TRANSACTION=0; COMMITTED=0; RESTORING=0
mkdir -p "$AGENT_DIR" "$DATA_ROOT/logs" "$DATA_ROOT/secrets"
chmod 700 "$DATA_ROOT" "$DATA_ROOT/logs" "$DATA_ROOT/secrets"
touch "$DATA_ROOT/logs/daemon-v4.log"; chmod 600 "$DATA_ROOT/logs/daemon-v4.log"

bootstrap_retry(){ for _ in 1 2 3 4 5;do launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null&&return 0;sleep 2;done;return 1; }
probe_expected(){
  local expected="${1:-}" body
  body="$(curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/state")" || return 1
  "$BUN" -e 'const x=JSON.parse(process.argv[1]),exp=process.argv[2]||"";if(!x||typeof x!=="object"||!Number.isSafeInteger(x.pid)||x.pid<=0)process.exit(1);if(exp&&typeof x.build==="string"&&x.build!=="dev"&&x.build!==exp.slice(0,12))process.exit(1)' "$body" "$expected"
}
probe(){ probe_expected "$BUILD_IDENTITY"; }
health_deadline(){ for _ in $(seq 1 30);do probe&&return 0;sleep 1;done;return 1; }
restore_previous(){
  [ "$RESTORING" = 0 ]||return 1; RESTORING=1
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null||true
  if [ -n "$BACKUP" ]&&[ -f "$BACKUP" ];then
    mv -f "$BACKUP" "$PLIST"; chmod 600 "$PLIST"
    bootstrap_retry||return 1
    for _ in $(seq 1 30);do probe_expected "$OLD_BUILD_IDENTITY"&&return 0;sleep 1;done
    return 1
  else
    rm -f "$PLIST"
  fi
}
cleanup(){ rm -f "$TMP_PLIST";[ -z "$BACKUP" ]||rm -f "$BACKUP"; }
on_exit(){ rc=$?;trap - EXIT ERR;if [ "$rc" -ne 0 ]&&[ "$TRANSACTION" = 1 ]&&[ "$COMMITTED" = 0 ];then echo "Daemon install failed; restoring previous launchd definition" >&2;restore_previous||{ cleanup;echo "❌ previous daemon restore failed" >&2;exit 70;};fi;cleanup;exit "$rc"; }
trap on_exit EXIT;trap 'exit $?' ERR;trap 'exit 130' INT;trap 'exit 143' TERM

# Enforce session runner configuration and Runner health when sessionRunnerMode=runner.
SESSION_MODE="$(cd "$ROOT"&&OWNWARD_CONFIG_ROOT="$CONFIG_ROOT" "$BUN" -e 'import{cfg}from"./src/util.ts";import{parseSessionMigrationMode,validateSessionRunnerTaskIds}from"./src/kernel/sessions/contracts.ts";const m=parseSessionMigrationMode(cfg.architecture?.sessionRunnerMode);if(m==="runner")validateSessionRunnerTaskIds(cfg.architecture?.sessionRunnerTaskIds);console.log(m)')"
REQUIRED_PROVIDERS="$(cd "$ROOT"&&OWNWARD_CONFIG_ROOT="$CONFIG_ROOT" "$BUN" -e 'import{cfg}from"./src/util.ts";console.log(Object.entries(cfg.providers??{}).filter(([,v])=>v?.enabled!==false).map(([id])=>id==="claude-code"?"claude":id).filter(id=>id==="claude"||id==="codex").join(" "))')"
runner_status(){ local args=();for provider in $REQUIRED_PROVIDERS;do args+=(--required-provider "$provider");done;(cd "$ROOT"&&OWNWARD_DATA_ROOT="$DATA_ROOT" "$BUN" src/runner/health.ts --expected-build "$RUNNER_BUILD_IDENTITY" ${args[@]+"${args[@]}"}); }
if [ "$SESSION_MODE" = runner ];then STATUS="$(runner_status)";fi

cp "$ROOT/launchd/ownward.plist.template" "$TMP_PLIST"
sed -e "s|__LABEL__|$LABEL|g" -e "s|__ROOT__|$ROOT|g" -e "s|__DATA_ROOT__|$DATA_ROOT|g" -e "s|__SOURCE_ROOT__|$SOURCE_ROOT|g" -e "s|__CONFIG_ROOT__|$CONFIG_ROOT|g" -e "s|__BUILD_IDENTITY__|$BUILD_IDENTITY|g" -e "s|__HOME__|$HOME|g" -e "s|__BUN__|$BUN|g" -e "s|__PATH__|$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin|g" "$TMP_PLIST" > "$TMP_PLIST.rendered"
mv "$TMP_PLIST.rendered" "$TMP_PLIST"
plutil -replace EnvironmentVariables.PATH -string "$LAUNCHD_PATH" "$TMP_PLIST"
plutil -replace EnvironmentVariables.OWNWARD_RUNNER_BUILD_IDENTITY -string "$RUNNER_BUILD_IDENTITY" "$TMP_PLIST"
[ -z "${OWNWARD_V4_OVERLAY:-}" ] || plutil -replace EnvironmentVariables.OWNWARD_V4_OVERLAY -string "$OWNWARD_V4_OVERLAY" "$TMP_PLIST"
[ -z "${OWNWARD_CONFIG_OVERLAY:-}" ] || plutil -replace EnvironmentVariables.OWNWARD_CONFIG_OVERLAY -string "$OWNWARD_CONFIG_OVERLAY" "$TMP_PLIST"
[ -z "${OWNWARD_COMPAT_V3:-}" ] || plutil -replace EnvironmentVariables.OWNWARD_COMPAT_V3 -string "$OWNWARD_COMPAT_V3" "$TMP_PLIST"
plutil -lint "$TMP_PLIST" >/dev/null

OLD_BUILD_IDENTITY=""
if [ -f "$PLIST" ];then
  OLD_BUILD_IDENTITY="$(plutil -convert json -o - "$PLIST" 2>/dev/null|"$BUN" -e 'try{const x=JSON.parse(await Bun.stdin.text());console.log(x.EnvironmentVariables?.OWNWARD_BUILD_IDENTITY??"")}catch{console.log("")}'||true)"
  BACKUP="$(mktemp "$AGENT_DIR/.$LABEL.rollback.XXXXXX")"
  cp "$PLIST" "$BACKUP"; chmod 600 "$BACKUP"
fi

TRANSACTION=1
mv -f "$TMP_PLIST" "$PLIST"; chmod 600 "$PLIST"
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null||true
launchctl enable "$DOMAIN/$LABEL"
bootstrap_retry
health_deadline

if [ "$OBSERVATION_SEC" -gt 0 ];then
  OBSERVE_TIMEOUT="${OWNWARD_OBSERVATION_TIMEOUT_SEC:-5}"; OBSERVE_MAX_MISS="${OWNWARD_OBSERVATION_MAX_MISS:-8}"
  observe_daemon(){ curl -fsS --max-time "$OBSERVE_TIMEOUT" "http://127.0.0.1:$PORT/api/state"; }
  DAEMON_BASE="$(observe_daemon)"||exit 70
  RUNNER_BASE="$(runner_status)"||exit 70
  MISS=0
  for _ in $(seq 1 "$OBSERVATION_SEC");do
    if DAEMON_NOW="$(observe_daemon)";then
      if RUNNER_NOW="$(runner_status)";then
        MISS=0
        "$BUN" -e 'const [d0,d1,r0,r1]=process.argv.slice(1).map(JSON.parse);const fail=(m)=>{console.error(`❌ observation identity drift: ${m}`);process.exit(70)};if(!Number.isSafeInteger(d1.pid)||d1.pid<=0)fail("daemon pid invalid");for(const k of ["pid","build"])if(d0[k]!==d1[k])fail(`daemon ${k}`);for(const k of ["pid","buildIdentity","runnerApiVersion"])if(r0[k]!==r1[k])fail(`Runner ${k}`);if(r1.draining!==false)fail("Runner draining");if(JSON.stringify(r0.capabilities)!==JSON.stringify(r1.capabilities))fail("Runner capabilities");const identity=(ps)=>(ps??[]).map(({id,version,capabilities})=>({id,version,capabilities}));if(JSON.stringify(identity(r0.providers))!==JSON.stringify(identity(r1.providers)))fail("Runner providers");' "$DAEMON_BASE" "$DAEMON_NOW" "$RUNNER_BASE" "$RUNNER_NOW"||exit 70
      else
        MISS=$((MISS+1));[ "$MISS" -le "$OBSERVE_MAX_MISS" ]||{ echo "❌ observation Runner probe failed" >&2;exit 70; }
      fi
    else
      MISS=$((MISS+1));[ "$MISS" -le "$OBSERVE_MAX_MISS" ]||{ echo "❌ observation daemon probe failed" >&2;exit 70; }
    fi
    sleep 1
  done
fi
COMMITTED=1;echo "✅ Ownward daemon installed and observed (${OBSERVATION_SEC}s, build=$BUILD_IDENTITY)"
