#!/bin/bash
# V4 预发布与自动发布流水线：
#   dev 分支在 ../dev 以「生产 config.json + 安全覆盖」起独立预发布环境（端口 4519，规则见 scripts/stage-config.ts）。
#   macOS 用独立 staging launchd jobs 常驻（stop 或 promote 成功后自动卸载），不依附调用方会话进程。
#
#   完整门禁：1/6 同步合并分支 → 2/6 verify.sh → 3/6 安全配置与 vault 拷贝 → 4/6 起 :4519 Runner+daemon
#             → 5/6 核心 API 与 Runner 探活 → 6/6 无头 Chrome 真页面冒烟（scripts/stage-smoke.ts）。
#   全过才写 passed.json；加 --ship 时自动继续 promote：
#     - 若生产 Runner 构建指纹未变化：跳过排空等待，直接热切 daemon/Web（约 5s，不中断在跑任务）；
#     - 若生产 Runner 需升级且当前忙碌/自调用：立刻移交单例后台生效器 ai.ownward.staging.promote 并释放发布锁（绝不持锁死等 15 分钟）。
#
# 用法：
#   own stage [--ref <分支>] [--reset] [--ship] [--with <id,...>] [--skip-verify] [--no-wait]
#   own stage status | stop | promote [--keep-staging] [--repair CONFIRM_NO_ACTIVE_RUNNER]
#   own stage verify-dev [--ref-label <标签>] [--with <id,...>] [--skip-verify] [--no-wait]
#   own stage promote-dev [--keep-staging] [--repair CONFIRM_NO_ACTIVE_RUNNER] [--no-wait]
#
# 多 feature 并发策略：
#   1. 工作台交付卡走持久化合车队列（data/rooms/release-queue.json + 单例合车器），一批分支合并后只跑一次 verify + 冒烟；
#   2. CLI 互斥排队锁（$DEV/data/staging/.stage.lock）：支持父级合车器凭 OWNWARD_STAGE_LOCK_OWNER_PID 可重入；默认等待 30 分钟；
#   3. 合并验证与生产切换解耦：验证过并推完 master 即释放锁，Runner 忙碌时由单例 rollout reconciler 合并生效。
set -uo pipefail

SELF_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
_STAGE_PROD_OVERRIDE="${OWNWARD_STAGE_PROD_ROOT:-}"
_STAGE_DEV_OVERRIDE="${OWNWARD_STAGE_DEV_ROOT:-}"
_STAGE_PORT_OVERRIDE="${OWNWARD_STAGE_PORT:-}"
_STAGE_LOCK_WAIT_OVERRIDE="${OWNWARD_STAGE_LOCK_WAIT_SEC:-}"
_STAGE_LOCK_OWNER_PID_OVERRIDE="${OWNWARD_STAGE_LOCK_OWNER_PID:-}"
_STAGE_BUN_OVERRIDE="${OWNWARD_BUN:-}"
_STAGE_DAEMON_LABEL_OVERRIDE="${OWNWARD_DAEMON_LABEL:-}"
_STAGE_RUNNER_LABEL_OVERRIDE="${OWNWARD_RUNNER_LABEL:-}"
# 清空继承自生产 daemon/Runner 的 OWNWARD_* 环境变量，防止 dev 进程误读生产目录与配置
for stage_var in ${!OWNWARD_@}; do unset "$stage_var"; done

PROD="${_STAGE_PROD_OVERRIDE:-$(git -C "$SELF_ROOT" worktree list --porcelain | awk '/^worktree /{print $2; exit}')}"
DEV="${_STAGE_DEV_OVERRIDE:-$(dirname "$PROD")/dev}"
STATE="$DEV/data/staging"
LOCK_DIR="$STATE/.stage.lock"
STAGE_LOCK_HELD=0
STAGE_LOCK_WAIT_SEC="${_STAGE_LOCK_WAIT_OVERRIDE:-1800}"
PORT="${_STAGE_PORT_OVERRIDE:-4519}"
URL="http://127.0.0.1:$PORT"
BUN="${_STAGE_BUN_OVERRIDE:-$(command -v bun || echo /opt/homebrew/bin/bun)}"
PROD_DAEMON_LABEL="${_STAGE_DAEMON_LABEL_OVERRIDE:-ai.ownward.v4.daemon}"
PROD_RUNNER_LABEL="${_STAGE_RUNNER_LABEL_OVERRIDE:-ai.ownward.v4.runner}"
STAGE_BUILD_IDENTITY=""
STAGE_RUNNER_BUILD_IDENTITY=""
WORKFLOW_INSTALL_LOG=""

say()  { printf "\n== %s\n" "$1"; }
ok()   { echo "   ✅ $1"; }
fail() { echo "   ❌ $1" >&2; exit "${2:-1}"; }

# 校验 dev 干净：所有已跟踪文件零改动，且参与构建/运行的目录（src/web/scripts/launchd/prompts/clients）零未跟踪源码
dev_clean() {
  git -C "$DEV" diff --quiet \
    && git -C "$DEV" diff --cached --quiet \
    && [ -z "$(git -C "$DEV" ls-files --others --exclude-standard -- src web scripts launchd prompts clients)" ]
}

ensure_dev() {
  [ -n "$PROD" ] && [ -e "$PROD/.git" ] || fail "找不到生产检出（git worktree list 的第一项）"
  if [ ! -d "$DEV" ]; then
    git -C "$PROD" show-ref --verify --quiet refs/heads/dev || git -C "$PROD" branch dev master
    git -C "$PROD" worktree add "$DEV" dev >/dev/null || fail "建 dev worktree 失败：$DEV"
  fi
  [ "$(git -C "$DEV" branch --show-current)" = "dev" ] || fail "$DEV 不在 dev 分支上"
  mkdir -p "$STATE" && chmod 700 "$STATE"
}

release_stage_lock() {
  if [ "$STAGE_LOCK_HELD" = 1 ]; then
    rm -f "$LOCK_DIR/owner.json" 2>/dev/null || true
    rmdir "$LOCK_DIR" 2>/dev/null || true
    STAGE_LOCK_HELD=0
  fi
}

acquire_stage_lock() {
  local action="${1:-up}" no_wait="${2:-0}" waited=0 announced=0 holder_pid holder_cmd stale
  ensure_dev
  # 合车器（release-train-worker）已持有 .stage.lock 时允许子调用可重入，退出时不误删父级锁
  if [[ "${_STAGE_LOCK_OWNER_PID_OVERRIDE:-}" =~ ^[1-9][0-9]*$ ]] && [ -f "$LOCK_DIR/owner.json" ]; then
    holder_pid="$("$BUN" -e 'try{console.log(JSON.parse(await Bun.file(process.argv[1]).text()).pid||0)}catch{console.log(0)}' "$LOCK_DIR/owner.json" 2>/dev/null || echo 0)"
    if [ "$holder_pid" = "$_STAGE_LOCK_OWNER_PID_OVERRIDE" ] && kill -0 "$holder_pid" 2>/dev/null; then
      STAGE_LOCK_HELD=0
      return 0
    fi
  fi
  while true; do
    if mkdir "$LOCK_DIR" 2>/dev/null; then
      STAGE_LOCK_HELD=1
      chmod 700 "$LOCK_DIR"
      "$BUN" -e 'await Bun.write(process.argv[1], JSON.stringify({pid:Number(process.argv[2]),action:process.argv[3],startedAt:new Date().toISOString()})+"\n")' \
        "$LOCK_DIR/owner.json" "$$" "$action" 2>/dev/null || printf '{"pid":%s,"action":"%s"}\n' "$$" "$action" > "$LOCK_DIR/owner.json"
      chmod 600 "$LOCK_DIR/owner.json" 2>/dev/null || true
      trap 'release_stage_lock' EXIT
      trap 'release_stage_lock; exit 130' INT
      trap 'release_stage_lock; exit 143' TERM
      return 0
    fi
    holder_pid="$("$BUN" -e 'try{console.log(JSON.parse(await Bun.file(process.argv[1]).text()).pid||0)}catch{console.log(0)}' "$LOCK_DIR/owner.json" 2>/dev/null || echo 0)"
    holder_cmd="$("$BUN" -e 'try{console.log(JSON.parse(await Bun.file(process.argv[1]).text()).action||"stage")}catch{console.log("stage")}' "$LOCK_DIR/owner.json" 2>/dev/null || echo stage)"
    if [[ "$holder_pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$holder_pid" 2>/dev/null; then
      if [ "$no_wait" = 1 ]; then
        fail "另一轮预发布正在执行（pid ${holder_pid}，动作 ${holder_cmd}）；去掉 --no-wait 可自动排队等待" 75
      fi
      if [ "$announced" = 0 ]; then
        echo "   ⏳ 另一轮预发布正在执行（pid ${holder_pid}，动作 ${holder_cmd}），自动排队等待…"
        announced=1
      fi
      [ "$waited" -lt "$STAGE_LOCK_WAIT_SEC" ] || fail "等待预发布互斥锁超时（${STAGE_LOCK_WAIT_SEC}s，持有者 pid ${holder_pid}）" 75
      sleep 2
      waited=$((waited + 2))
      continue
    fi
    # 可能刚 mkdir 还没来得及写 owner.json：短暂退让一次再判断是否为过期死锁
    if [ ! -f "$LOCK_DIR/owner.json" ]; then
      sleep 0.2
      holder_pid="$("$BUN" -e 'try{console.log(JSON.parse(await Bun.file(process.argv[1]).text()).pid||0)}catch{console.log(0)}' "$LOCK_DIR/owner.json" 2>/dev/null || echo 0)"
      if [[ "$holder_pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$holder_pid" 2>/dev/null; then
        continue
      fi
    fi
    stale="${LOCK_DIR}.stale.$$.$RANDOM"
    if mv "$LOCK_DIR" "$stale" 2>/dev/null; then
      rm -rf "$stale" 2>/dev/null || true
    fi
  done
}

# 同步 dev 分支并按策略合入目标 ref：
# - 若传了 reset_dev=1，或当前 dev 已全部合入生产 master（无未发布残留），先将 dev 对齐到最新 master；
# - 否则保留 dev 上的待发布改动（集成列车），先同步最新 master，再合并新 ref。
conflict_files_hint() {
  local files count shown
  files="$(git -C "$DEV" diff --name-only --diff-filter=U 2>/dev/null | sed '/^$/d')"
  [ -n "$files" ] || return 0
  count="$(printf '%s\n' "$files" | wc -l | tr -d ' ')"
  shown="$(printf '%s\n' "$files" | head -n 5 | paste -sd ', ' -)"
  if [ "$count" -gt 5 ]; then
    printf '（冲突文件：%s 等 %s 个）' "$shown" "$count"
  else
    printf '（冲突文件：%s）' "$shown"
  fi
}

try_auto_resolve_merge() {
  local resolved=""
  [ -f "$SELF_ROOT/src/merge-structured.ts" ] || return 1
  resolved="$("$BUN" "$SELF_ROOT/src/merge-structured.ts" "$DEV" 2>/dev/null)" || return 1
  git -C "$DEV" commit --no-edit >/dev/null 2>&1 || return 1
  echo "   🔧 已无损自动解决结构化冲突（${resolved}），继续预发布验证"
  return 0
}

sync_dev_branch() {
  local ref="${1:-}" reset_dev="${2:-0}" master_sha ref_sha="" has_unpromoted=0 ahead conflict_hint=""
  dev_clean || fail "$DEV 有未提交的源码改动：预发布只认提交过的代码（先提交或清掉）"
  master_sha="$(git -C "$PROD" rev-parse master 2>/dev/null)" || fail "无法解析生产仓库 master 分支"
  if [ -n "$ref" ]; then
    ref_sha="$(git -C "$PROD" rev-parse --verify "${ref}^{commit}" 2>/dev/null)" || fail "找不到分支或提交：$ref"
  fi
  git -C "$DEV" merge-base --is-ancestor HEAD "$master_sha" 2>/dev/null || has_unpromoted=1
  if [ "$has_unpromoted" = 1 ] && [ "$reset_dev" = 0 ] && workflow_owns_preview; then
    fail "dev 尚有未批准的工作流预览，不能合车。请等待本人放行，或用 --reset 独立验证其他分支"
  fi

  if [ "$reset_dev" = 1 ] || [ "$has_unpromoted" = 0 ]; then
    if [ "$reset_dev" = 1 ] && [ "$has_unpromoted" = 1 ]; then
      echo "   · --reset：已丢弃 dev 上未发布的旧队列，重置回最新 master（${master_sha:0:7}）"
    fi
    git -C "$DEV" reset --hard "$master_sha" >/dev/null || fail "重置 dev 到最新 master 失败"
    if [ -n "$ref_sha" ]; then
      if git -C "$DEV" merge-base --is-ancestor "$ref_sha" "$master_sha"; then
        echo "   · $ref 已包含在生产 master 中"
      elif git -C "$DEV" merge-base --is-ancestor "$master_sha" "$ref_sha"; then
        git -C "$DEV" merge --ff-only "$ref_sha" >/dev/null || fail "dev 快进到 $ref 失败"
      else
        if ! git -C "$DEV" merge --no-edit -m "chore(stage): merge ${ref} onto master" "$ref_sha" >/dev/null 2>&1; then
          if ! try_auto_resolve_merge; then
            conflict_hint="$(conflict_files_hint)"
            git -C "$DEV" merge --abort 2>/dev/null || true
            fail "$ref 与最新 master 存在代码冲突${conflict_hint}：请在该分支 worktree 执行 git merge master 解决冲突后重跑"
          fi
        fi
        echo "   · $ref 与最新 master 并行演进，已自动合入 dev 进行联合验证"
      fi
    fi
  else
    if ! git -C "$DEV" merge-base --is-ancestor "$master_sha" HEAD; then
      if ! git -C "$DEV" merge --no-edit -m "chore(stage): sync latest master into dev" "$master_sha" >/dev/null 2>&1; then
        if ! try_auto_resolve_merge; then
          conflict_hint="$(conflict_files_hint)"
          git -C "$DEV" merge --abort 2>/dev/null || true
          fail "dev 上的待发布改动与最新 master 冲突${conflict_hint}；若只想独立验证/发布本次分支，请加 --reset --ref ${ref:-<分支>}"
        fi
      fi
    fi
    if [ -n "$ref_sha" ] && ! git -C "$DEV" merge-base --is-ancestor "$ref_sha" HEAD; then
      if git -C "$DEV" merge-base --is-ancestor HEAD "$ref_sha"; then
        git -C "$DEV" merge --ff-only "$ref_sha" >/dev/null || fail "dev 快进到 $ref 失败"
      else
        if ! git -C "$DEV" merge --no-edit -m "chore(stage): integrate ${ref} into staging train" "$ref_sha" >/dev/null 2>&1; then
          if ! try_auto_resolve_merge; then
            conflict_hint="$(conflict_files_hint)"
            git -C "$DEV" merge --abort 2>/dev/null || true
            fail "$ref 与当前 dev 预发布队列冲突${conflict_hint}；若要跳过未发布队列独立验证/发布本分支，请加 --reset --ref $ref"
          fi
        fi
      fi
    fi
    ahead="$(git -C "$DEV" rev-list --count "${master_sha}..HEAD" 2>/dev/null || echo 1)"
    echo "   · 集成列车模式：dev 当前包含 ${ahead} 个待发布提交（若仅需独立发布本次分支可加 --reset）"
  fi
}

# 只杀确实是 dev 检出里跑起来的进程——端口/pid 被别的进程占着时宁可报错也不误杀
ours() { local pid="$1"; [ -n "$pid" ] && ps -p "$pid" -o command= 2>/dev/null | grep -qF "$DEV/src/"; }
entry_of() { case "$1" in runner) echo "$DEV/src/runner/entry.ts" ;; daemon) echo "$DEV/src/daemon.ts" ;; esac; }
pids_of() { pgrep -f -- "$(entry_of "$1")" 2>/dev/null | while read -r p; do ours "$p" && echo "$p"; done; }
stage_label() { printf "ai.ownward.staging.%s" "$1"; }
launchd_stage() { [ "$(uname -s)" = "Darwin" ]; }

stage_launchd_path() {
  local base=""
  if [ -f "$DEV/launchd/lib-msg.sh" ]; then
    base="$( . "$DEV/launchd/lib-msg.sh" && ownward_build_launchd_path )"
  fi
  if [ -n "$base" ]; then
    printf '%s:%s\n' "$(dirname "$BUN")" "$base"
  else
    printf '%s\n' "$(dirname "$BUN"):$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  fi
}

compute_build_identity() {
  (cd "$DEV" && OWNWARD_CONFIG_ROOT="$DEV" "$BUN" src/runner/build-identity.ts --daemon "$DEV")
}

compute_runner_build_identity() {
  (cd "$DEV" && OWNWARD_CONFIG_ROOT="$DEV" "$BUN" src/runner/build-identity.ts "$DEV")
}

# 检查线上生产 Runner 是否需要重启：
# 返回 0 = 需要重启（Runner 源码/Provider 配置变化、不可达、draining 或 plist 来源不匹配）；
# 返回 1 = 无需重启（线上 Runner 健康且构建指纹/Provider/目录完全匹配，可直接跳过排空热切 daemon/Web）。
prod_runner_needs_restart() {
  local prod_runner_build req_provs health_args=() status plist plist_src prod_real
  prod_runner_build="$(cd "$PROD" && OWNWARD_CONFIG_ROOT="$PROD" "$BUN" src/runner/build-identity.ts "$PROD" 2>/dev/null || true)"
  [[ "$prod_runner_build" =~ ^[a-f0-9]{64}$ ]] || return 0
  if launchd_stage; then
    plist="$HOME/Library/LaunchAgents/${PROD_RUNNER_LABEL}.plist"
    [ -f "$plist" ] || return 0
    if [ -f "$PROD/launchd/lib-msg.sh" ]; then
      plist_src="$( . "$PROD/launchd/lib-msg.sh" && s="$(ownward_plist_env "$plist" OWNWARD_SOURCE_ROOT "$BUN")"; [ -n "$s" ] || s="$(ownward_plist_workdir "$plist" "$BUN")"; ownward_realpath "$s" )"
      prod_real="$( . "$PROD/launchd/lib-msg.sh" && ownward_realpath "$PROD" )"
      [ -n "$plist_src" ] && [ "$plist_src" = "$prod_real" ] || return 0
    fi
  fi
  req_provs="$(cd "$PROD" && OWNWARD_CONFIG_ROOT="$PROD" "$BUN" -e 'import{cfg}from"./src/util.ts";console.log(Object.entries(cfg.providers??{}).filter(([,v])=>v?.enabled!==false).map(([id])=>id==="claude-code"?"claude":id).filter(id=>id==="claude"||id==="codex").join(" "))' 2>/dev/null || printf 'claude codex')"
  health_args=(--expected-build "$prod_runner_build")
  for p in $req_provs; do health_args+=(--required-provider "$p"); done
  status="$(cd "$PROD" && "$BUN" src/runner/health.ts "${health_args[@]}" 2>/dev/null)" || return 0
  "$BUN" -e 'const x=JSON.parse(process.argv[1]);process.exit(x.ok===true&&x.draining===false?0:1)' "$status" 2>/dev/null || return 0
  return 1
}

stop_one() {
  local name="$1" pid
  if launchd_stage; then
    local target="gui/$(id -u)/$(stage_label "$name")"
    launchctl bootout "$target" 2>/dev/null || {
      launchctl print "$target" >/dev/null 2>&1 && fail "卸载 dev ${name} 失败：$target"
    }
    rm -f "$STATE/$name.plist"
  fi
  for pid in $(pids_of "$name"); do
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
    kill -9 "$pid" 2>/dev/null || true
    echo "   · 停了 dev ${name}（pid ${pid}）"
  done
  rm -f "$STATE/$name.pid"
}

stop_all() {
  stop_one daemon
  stop_one runner
  local holder
  holder="$(lsof -ti "tcp:$PORT" -sTCP:LISTEN 2>/dev/null | head -1 || true)"
  if [ -n "$holder" ]; then
    if ours "$holder"; then
      kill "$holder" 2>/dev/null || true
      sleep 1
      kill -9 "$holder" 2>/dev/null || true
    else
      fail "端口 $PORT 被别的进程占着（pid ${holder}），不是 dev 检出里的 daemon，没动它"
    fi
  fi
}

start_bg() {
  local name="$1" pid launch_path
  [[ "$STAGE_BUILD_IDENTITY" =~ ^[a-f0-9]{64}$ ]] || fail "缺少本次预发布 daemon 构建指纹"
  [[ "$STAGE_RUNNER_BUILD_IDENTITY" =~ ^[a-f0-9]{64}$ ]] || fail "缺少本次预发布 Runner 构建指纹"
  launch_path="$(stage_launchd_path)"
  if launchd_stage; then
    local plist="$STATE/$name.plist" domain="gui/$(id -u)" label
    label="$(stage_label "$name")"
    "$BUN" -e '
      const [file,label,root,bun,entry,home,user,tmp,lang,path,log,daemonBuild,runnerBuild] = process.argv.slice(1);
      const xml = (x) => String(x).replace(/[&<>"\x27]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","\x27":"&apos;"}[c]));
      const str = (x) => `<string>${xml(x)}</string>`;
      const args = ["/usr/bin/env", "-i", `HOME=${home}`, `USER=${user}`, `LOGNAME=${user}`, "SHELL=/bin/bash", `TMPDIR=${tmp}`, `LANG=${lang}`, `PATH=${path}`, `OWNWARD_DATA_ROOT=${root}/data`, `OWNWARD_SOURCE_ROOT=${root}`, `OWNWARD_CONFIG_ROOT=${root}`, `OWNWARD_BUILD_IDENTITY=${daemonBuild}`, `OWNWARD_RUNNER_BUILD_IDENTITY=${runnerBuild}`, bun, entry];
      await Bun.write(file, `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
        <key>Label</key>${str(label)}<key>ProgramArguments</key><array>${args.map(str).join("")}</array>
        <key>WorkingDirectory</key>${str(root)}<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
        <key>ThrottleInterval</key><integer>30</integer><key>Umask</key><integer>63</integer>
        <key>StandardOutPath</key>${str(log)}<key>StandardErrorPath</key>${str(log)}</dict></plist>`);
    ' "$plist" "$label" "$DEV" "$BUN" "$(entry_of "$name")" "$HOME" "$(id -un)" "${TMPDIR:-/tmp}" "${LANG:-en_US.UTF-8}" \
      "$launch_path" "$STATE/$name.log" "$STAGE_BUILD_IDENTITY" "$STAGE_RUNNER_BUILD_IDENTITY" || fail "生成 dev ${name} launchd 配置失败"
    chmod 600 "$plist"
    launchctl enable "$domain/$label" || fail "启用 dev ${name} launchd job 失败"
    local loaded=0
    for _ in 1 2 3 4 5; do
      if launchctl bootstrap "$domain" "$plist" 2>/dev/null; then loaded=1; break; fi
      sleep 2
    done
    [ "$loaded" = 1 ] || fail "启动 dev ${name} launchd job 失败：$plist"
    for _ in $(seq 1 40); do
      pid="$(launchctl print "$domain/$label" 2>/dev/null | awk '/^[[:space:]]*pid = [0-9]+/{print $3; exit}')"
      if [[ "$pid" =~ ^[0-9]+$ ]] && ps -p "$pid" -o command= 2>/dev/null | grep -qF "$(entry_of "$name")"; then
        printf '%s\n' "$pid" > "$STATE/$name.pid"
        return 0
      fi
      sleep 0.5
    done
    launchctl bootout "$domain/$label" 2>/dev/null || true
    fail "dev ${name} job 没有产生预期进程（日志：$STATE/$name.log）"
  else
    ( cd "$DEV" || exit 1; PATH="$launch_path" OWNWARD_DATA_ROOT="$DEV/data" OWNWARD_SOURCE_ROOT="$DEV" OWNWARD_CONFIG_ROOT="$DEV" OWNWARD_BUILD_IDENTITY="$STAGE_BUILD_IDENTITY" OWNWARD_RUNNER_BUILD_IDENTITY="$STAGE_RUNNER_BUILD_IDENTITY" exec nohup "$BUN" "$(entry_of "$name")" >> "$STATE/$name.log" 2>&1 ) &
    echo $! > "$STATE/$name.pid"
  fi
}

runner_healthy() {
  local want
  want="$(cat "$STATE/runner.pid" 2>/dev/null || true)"
  [ -n "$want" ] || return 1
  (cd "$DEV" && OWNWARD_DATA_ROOT="$DEV/data" "$BUN" src/runner/health.ts --expected-build "$STAGE_RUNNER_BUILD_IDENTITY" 2>/dev/null) \
    | "$BUN" -e 'const x=JSON.parse(await Bun.stdin.text());process.exit(x.ok===true&&x.draining===false&&String(x.pid)===process.argv[1]?0:1)' "$want" 2>/dev/null
}

# 检测当前进程是否正跑在生产 ai.ownward.v4.runner 的活跃会话树里（如工作台派给 ownward Owner 的任务）：
# 若在里面同步等 activeRuns===0 会死锁等自己结束，需走独立 launchd 一次性任务在本轮结束后立即升级。
inside_prod_runner() {
  local prod_rpid p="$$" cmd
  prod_rpid="$(cd "$PROD" && "$BUN" src/runner/health.ts 2>/dev/null | "$BUN" -e 'try{console.log(JSON.parse(await Bun.stdin.text()).pid||0)}catch{console.log(0)}')"
  [[ "$prod_rpid" =~ ^[1-9][0-9]*$ ]] || return 1
  while [ -n "$p" ] && [ "$p" -gt 1 ] 2>/dev/null; do
    if [ "$p" = "$prod_rpid" ]; then return 0; fi
    cmd="$(ps -p "$p" -o command= 2>/dev/null || true)"
    if printf '%s' "$cmd" | grep -qF "$PROD/src/runner/entry.ts"; then return 0; fi
    p="$(ps -p "$p" -o ppid= 2>/dev/null | tr -d ' ')"
  done
  return 1
}

# 检测当前进程是否正跑在生产 ai.ownward.v4.daemon 进程树里（如旧版交付卡直接 spawn）：
# 若在里面同步执行 install.sh → launchctl bootout ai.ownward.v4.daemon，launchd 会向整棵子进程树发 SIGTERM 导致升级自杀并触发回滚。
inside_prod_daemon() {
  local prod_dpid="" prod_real p="$$" cmd cwd
  if [ "${XPC_SERVICE_NAME:-}" = "$PROD_DAEMON_LABEL" ]; then return 0; fi
  prod_real="$(cd "$PROD" 2>/dev/null && pwd -P || printf '%s' "$PROD")"
  if launchd_stage; then
    prod_dpid="$(launchctl print "gui/$(id -u)/$PROD_DAEMON_LABEL" 2>/dev/null | awk '/^[[:space:]]*pid = [0-9]+/{print $3; exit}')"
  fi
  while [ -n "$p" ] && [ "$p" -gt 1 ] 2>/dev/null; do
    if [[ "$prod_dpid" =~ ^[1-9][0-9]*$ ]] && [ "$p" = "$prod_dpid" ]; then return 0; fi
    cmd="$(ps -p "$p" -o command= 2>/dev/null || true)"
    if printf '%s' "$cmd" | grep -qF "$PROD/src/daemon.ts" || printf '%s' "$cmd" | grep -qF "$prod_real/src/daemon.ts"; then return 0; fi
    if printf '%s' "$cmd" | grep -Eq '(^|[[:space:]])src/daemon\.ts([[:space:]]|$)'; then
      cwd="$(lsof -a -p "$p" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1 || true)"
      if [ -n "$cwd" ] && { [ "$cwd" = "$PROD" ] || [ "$cwd" = "$prod_real" ]; }; then return 0; fi
    fi
    p="$(ps -p "$p" -o ppid= 2>/dev/null | tr -d ' ' || true)"
  done
  return 1
}

# 单例后台生产生效器（Rollout Reconciler）：
# - 通过 $STATE/rollout.json 记录 desiredCommit 与所有并车等待的 pendingLogs；
# - 绝不 bootout 正在运行的生效器（防止打断进行中的 install.sh 或孤立前序日志）；
# - 若 Runner 指纹未变化则免等 activeRuns===0 立刻热切 daemon；若需升级 Runner 则等空闲后一次性升级，
#   并向所有已包含在本次部署提交内的 pendingLogs 补齐 INSTALL_EXIT 0，让全部历史 waiting_idle 回执收敛为已上线。
schedule_deferred_install() {
  local install_args="$1" keep_staging="$2" log="$3" desired_commit="${4:-}"
  local script="$STATE/deferred-promote.sh" tmp_script="$STATE/.deferred-promote.sh.tmp.$$"
  local plist="$STATE/promote.plist" rollout_file="$STATE/rollout.json" rollout_guard="$STATE/.rollout.guard"
  local domain="gui/$(id -u)" label="ai.ownward.staging.promote" launch_path
  [ -n "$desired_commit" ] || desired_commit="$(git -C "$PROD" rev-parse HEAD 2>/dev/null || true)"
  launch_path="$(stage_launchd_path)"
  mkdir -p "$STATE" "$(dirname "$log")" 2>/dev/null || true

  # 1) 登记本次 desiredCommit + log 到 rollout.json（用 lockf 串行化）
  local update_rollout='
    const [file, commit, logPath, installArgs, keepStaging] = process.argv.slice(1);
    let data = { desiredCommit: "", desiredAt: "", deployedCommit: "", deployedAt: "", installArgs: "", keepStaging: false, pendingLogs: [], state: "idle", lastError: "" };
    try { data = { ...data, ...JSON.parse(await Bun.file(file).text()) }; } catch {}
    if (!Array.isArray(data.pendingLogs)) data.pendingLogs = [];
    if (commit) data.desiredCommit = commit;
    data.desiredAt = new Date().toISOString();
    data.installArgs = installArgs || "";
    data.keepStaging = keepStaging === "1";
    data.state = "pending";
    data.lastError = "";
    if (logPath && !data.pendingLogs.some((e) => e && e.log === logPath)) {
      data.pendingLogs.push({ commit: commit || "", log: logPath, addedAt: data.desiredAt });
    }
    const tmp = `${file}.tmp.${process.pid}`;
    await Bun.write(tmp, JSON.stringify(data, null, 2) + "\n");
    const { renameSync, chmodSync } = await import("fs");
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  '
  if command -v lockf >/dev/null 2>&1; then
    (umask 077; lockf -k -t 15 "$rollout_guard" "$BUN" -e "$update_rollout" "$rollout_file" "$desired_commit" "$log" "$install_args" "$keep_staging") || fail "写入 rollout.json 失败"
  else
    "$BUN" -e "$update_rollout" "$rollout_file" "$desired_commit" "$log" "$install_args" "$keep_staging" || fail "写入 rollout.json 失败"
  fi
  if [ ! -s "$log" ]; then
    printf '[deferred-promote] waiting for production rollout (target %s) ...\n' "${desired_commit:0:8}" >> "$log"
    chmod 600 "$log" 2>/dev/null || true
  fi

  # 2) 原子更新 reconciler 脚本（正在运行的旧实例不受影响，下一轮启动使用新版）
  cat > "$tmp_script" <<EOF
#!/bin/bash
set -uo pipefail
export PATH="$launch_path"
PROD="$PROD"
DEV="$DEV"
STATE="$STATE"
BUN="$BUN"
ROLLOUT_FILE="$rollout_file"
ROLLOUT_GUARD="$rollout_guard"
PROD_RUNNER_LABEL="$PROD_RUNNER_LABEL"
DOMAIN="$domain"
LABEL="$label"

runner_needs_restart() {
  local prod_runner_build req_provs health_args=() status plist plist_src prod_real
  prod_runner_build="\$(cd "\$PROD" && OWNWARD_CONFIG_ROOT="\$PROD" "\$BUN" src/runner/build-identity.ts "\$PROD" 2>/dev/null || true)"
  [[ "\$prod_runner_build" =~ ^[a-f0-9]{64}\$ ]] || return 0
  if [ "\$(uname -s)" = "Darwin" ]; then
    plist="\$HOME/Library/LaunchAgents/\${PROD_RUNNER_LABEL}.plist"
    [ -f "\$plist" ] || return 0
    if [ -f "\$PROD/launchd/lib-msg.sh" ]; then
      plist_src="\$( . "\$PROD/launchd/lib-msg.sh" && s="\$(ownward_plist_env "\$plist" OWNWARD_SOURCE_ROOT "\$BUN")"; [ -n "\$s" ] || s="\$(ownward_plist_workdir "\$plist" "\$BUN")"; ownward_realpath "\$s" )"
      prod_real="\$( . "\$PROD/launchd/lib-msg.sh" && ownward_realpath "\$PROD" )"
      [ -n "\$plist_src" ] && [ "\$plist_src" = "\$prod_real" ] || return 0
    fi
  fi
  req_provs="\$(cd "\$PROD" && OWNWARD_CONFIG_ROOT="\$PROD" "\$BUN" -e 'import{cfg}from"./src/util.ts";console.log(Object.entries(cfg.providers??{}).filter(([,v])=>v?.enabled!==false).map(([id])=>id==="claude-code"?"claude":id).filter(id=>id==="claude"||id==="codex").join(" "))' 2>/dev/null || printf 'claude codex')"
  health_args=(--expected-build "\$prod_runner_build")
  for p in \$req_provs; do health_args+=(--required-provider "\$p"); done
  status="\$(cd "\$PROD" && "\$BUN" src/runner/health.ts "\${health_args[@]}" 2>/dev/null)" || return 0
  "\$BUN" -e 'const x=JSON.parse(process.argv[1]);process.exit(x.ok===true&&x.draining===false?0:1)' "\$status" 2>/dev/null || return 0
  return 1
}

read_rollout_field() {
  "\$BUN" -e 'try{const x=JSON.parse(await Bun.file(process.argv[1]).text());const v=x[process.argv[2]];console.log(typeof v==="boolean"?(v?"1":"0"):(v??""));}catch{}' "\$ROLLOUT_FILE" "\$1" 2>/dev/null || true
}

settle_rollout_logs() {
  local rc="\$1" deployed_sha="\$2" run_log="\$3"
  local settle_js='
    const [file, prod, rcStr, deployedSha, runLog] = process.argv.slice(1);
    const { existsSync, appendFileSync, readFileSync, renameSync, chmodSync } = await import("fs");
    const rc = Number(rcStr);
    let data = { desiredCommit: "", deployedCommit: "", pendingLogs: [], state: "idle", lastError: "" };
    try { data = { ...data, ...JSON.parse(readFileSync(file, "utf8")) }; } catch {}
    const pending = Array.isArray(data.pendingLogs) ? data.pendingLogs : [];
    const remaining = [];
    for (const item of pending) {
      if (!item || typeof item.log !== "string" || !item.log) continue;
      let covered = rc !== 0 || !item.commit || !deployedSha;
      if (!covered) {
        const chk = Bun.spawnSync(["git", "-C", prod, "merge-base", "--is-ancestor", item.commit, deployedSha]);
        covered = chk.exitCode === 0;
      }
      if (covered) {
        try {
          const cur = existsSync(item.log) ? readFileSync(item.log, "utf8") : "";
          if (!/^INSTALL_EXIT\s+/m.test(cur)) {
            const extra = [];
            if (rc === 0 && deployedSha) extra.push("[rollout] coalesced rollout succeeded @ " + deployedSha.slice(0, 8) + " (log: " + runLog + ")");
            extra.push("INSTALL_EXIT " + rc);
            appendFileSync(item.log, extra.join("\n") + "\n");
          }
        } catch {}
      } else {
        remaining.push(item);
      }
    }
    if (rc === 0) {
      if (deployedSha) data.deployedCommit = deployedSha;
      data.deployedAt = new Date().toISOString();
      data.pendingLogs = remaining;
      data.state = remaining.length > 0 || (data.desiredCommit && data.desiredCommit !== data.deployedCommit) ? "pending" : "idle";
      data.lastError = "";
    } else {
      data.pendingLogs = [];
      data.state = "failed";
      data.lastError = "install.sh exited with code " + rc;
    }
    const tmp = file + ".tmp." + process.pid;
    await Bun.write(tmp, JSON.stringify(data, null, 2) + "\n");
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  '
  if command -v lockf >/dev/null 2>&1; then
    (umask 077; lockf -k -t 15 "\$ROLLOUT_GUARD" "\$BUN" -e "\$settle_js" "\$ROLLOUT_FILE" "\$PROD" "\$rc" "\$deployed_sha" "\$run_log") || true
  else
    "\$BUN" -e "\$settle_js" "\$ROLLOUT_FILE" "\$PROD" "\$rc" "\$deployed_sha" "\$run_log" || true
  fi
}

while :; do
  target_commit="\$(read_rollout_field desiredCommit)"
  deployed_commit="\$(read_rollout_field deployedCommit)"
  pending_count="\$("\$BUN" -e 'try{const x=JSON.parse(await Bun.file(process.argv[1]).text());console.log(Array.isArray(x.pendingLogs)?x.pendingLogs.length:0)}catch{console.log(0)}' "\$ROLLOUT_FILE" 2>/dev/null || echo 0)"
  if [ "\$pending_count" = "0" ] && { [ -z "\$target_commit" ] || [ "\$target_commit" = "\$deployed_commit" ]; }; then
    break
  fi
  install_args="\$(read_rollout_field installArgs)"
  keep_staging="\$(read_rollout_field keepStaging)"
  run_log="\$("\$BUN" -e 'try{const x=JSON.parse(await Bun.file(process.argv[1]).text());const p=Array.isArray(x.pendingLogs)?x.pendingLogs:[];console.log(p.length?p[p.length-1].log:"")}catch{}' "\$ROLLOUT_FILE" 2>/dev/null || true)"
  [ -n "\$run_log" ] || run_log="\$STATE/install-\$(date +%Y%m%d-%H%M%S).log"

  if runner_needs_restart; then
    echo "[deferred-promote] waiting for production Runner activeRuns === 0 ..." >> "\$run_log"
    unknown=0
    while :; do
      if ! runner_needs_restart; then
        echo "[deferred-promote] Runner build unchanged; proceeding immediately." >> "\$run_log"
        break
      fi
      active="\$(cd "\$PROD" && "\$BUN" src/runner/health.ts 2>/dev/null | "\$BUN" -e 'try{console.log(JSON.parse(await Bun.stdin.text()).activeRuns.length)}catch{console.log("?")}')"
      case "\$active" in
        0) break ;;
        ''|*[!0-9]*)
          unknown=\$((unknown + 1))
          if [ "\$unknown" -ge 180 ]; then
            echo "[deferred-promote] Runner health unavailable; retry with own stage promote." >> "\$run_log"
            settle_rollout_logs 1 "" "\$run_log"
            launchctl bootout "\$DOMAIN/\$LABEL" >/dev/null 2>&1 || true
            exit 1
          fi
          ;;
        *) unknown=0 ;;
      esac
      sleep 3
    done
  else
    echo "[deferred-promote] Runner build unchanged; skipping Runner idle wait." >> "\$run_log"
  fi

  cd "\$PROD" || exit 1
  if [[ "\$run_log" = */workflows/release/*/install.log ]]; then
    # 等待 Runner 空闲期间可能已登记新一批发布。重新选取待办，不能用旧批准启动新版本。
    [ "\$(read_rollout_field desiredCommit)" = "\$target_commit" ] || continue
    expected="\$("\$BUN" -e 'console.log((await Bun.file(process.argv[1]).json()).candidate.commit)' "\$(dirname "\$run_log")/request.json" 2>/dev/null || true)"
    before_head="\$(git -C "\$PROD" rev-parse HEAD 2>/dev/null || true)"
    if [ -z "\$expected" ] || [ "\$expected" != "\$target_commit" ] || [ "\$before_head" != "\$expected" ] ||
      [ "\$(git branch --show-current)" != master ] || ! git diff --quiet || ! git diff --cached --quiet; then
      echo "[deferred-promote] approved commit no longer matches production, installation stopped" >> "\$run_log"
      settle_rollout_logs 1 "" "\$run_log"
      launchctl bootout "\$DOMAIN/\$LABEL" >/dev/null 2>&1 || true
      exit 1
    fi
  fi
  if [ -n "\$install_args" ]; then
    # shellcheck disable=SC2086
    bash install.sh \$install_args >> "\$run_log" 2>&1
  else
    bash install.sh >> "\$run_log" 2>&1
  fi
  rc=\$?
  actual_head="\$(git -C "\$PROD" rev-parse HEAD 2>/dev/null || true)"
  # 工作流只认独立回执，不能用 install.sh 的自由文本输出证明某个版本已上线。
  if [[ "\$run_log" = */workflows/release/*/install.log ]]; then
    printf '%s %s %s\n' "\$rc" "\$before_head" "\$actual_head" > "\$run_log.result.tmp" &&
      mv "\$run_log.result.tmp" "\$run_log.result"
  fi
  echo "INSTALL_EXIT \$rc" >> "\$run_log"
  settle_rollout_logs "\$rc" "\$actual_head" "\$run_log"
  if [ "\$rc" != "0" ]; then
    launchctl bootout "\$DOMAIN/\$LABEL" >/dev/null 2>&1 || true
    exit "\$rc"
  fi
  if [ "\$keep_staging" != "1" ]; then
    bash "\$PROD/scripts/stage.sh" stop >/dev/null 2>&1 || true
  fi
done

launchctl bootout "\$DOMAIN/\$LABEL" >/dev/null 2>&1 || true
exit 0
EOF
  chmod 700 "$tmp_script"
  mv -f "$tmp_script" "$script"

  # 3) 若单例 launchd 任务已在运行，绝不 bootout 踩踏，直接复用其 reconcile 循环
  if launchd_stage; then
    local probe=""
    probe="$(launchctl print "$domain/$label" 2>/dev/null || true)"
    if printf '%s\n' "$probe" | grep -Eq '^[[:space:]]*(state[[:space:]]*=[[:space:]]*running|pid[[:space:]]*=[[:space:]]*[1-9][0-9]*)\b'; then
      echo "   · 单例后台生效器 ${label} 已在运行，已合并最新目标提交（${desired_commit:0:8}）"
      return 0
    fi
    launchctl bootout "$domain/$label" 2>/dev/null || true
    local tmp_plist="$STATE/.promote.plist.tmp.$$"
    "$BUN" -e '
      const [file,label,root,script,home,user,tmp,lang,path,log] = process.argv.slice(1);
      const xml = (x) => String(x).replace(/[&<>"\x27]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","\x27":"&apos;"}[c]));
      const str = (x) => `<string>${xml(x)}</string>`;
      const args = ["/usr/bin/env", "-i", `HOME=${home}`, `USER=${user}`, `LOGNAME=${user}`, "SHELL=/bin/bash", `TMPDIR=${tmp}`, `LANG=${lang}`, `PATH=${path}`, "/bin/bash", script];
      await Bun.write(file, `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
        <key>Label</key>${str(label)}<key>ProgramArguments</key><array>${args.map(str).join("")}</array>
        <key>WorkingDirectory</key>${str(root)}<key>RunAtLoad</key><true/><key>KeepAlive</key><false/>
        <key>Umask</key><integer>63</integer>
        <key>StandardOutPath</key>${str(log)}<key>StandardErrorPath</key>${str(log)}</dict></plist>`);
    ' "$tmp_plist" "$label" "$PROD" "$script" "$HOME" "$(id -un)" "${TMPDIR:-/tmp}" "${LANG:-en_US.UTF-8}" "$launch_path" "$STATE/rollout-reconciler.log" || fail "生成延迟升级 launchd 任务失败"
    chmod 600 "$tmp_plist"
    mv -f "$tmp_plist" "$plist"
    launchctl enable "$domain/$label" 2>/dev/null || true
    launchctl bootstrap "$domain" "$plist" || fail "启动延迟升级 launchd 任务失败：$plist"
  else
    ( nohup /bin/bash "$script" > "$STATE/rollout-reconciler.log" 2>&1 </dev/null & )
  fi
}

# 供 src/workflows/release.ts 在子进程内调用。流程只发布已经逐项验收的提交；
# master 有新改动时不自动合并，要求研发合入最新基线并重新自测、验收。
workflow_owns_preview() {
  local sha branch
  [ -f "$STATE/workflow-preview" ] || return 1
  read -r sha branch < "$STATE/workflow-preview" || return 1
  [ -n "$sha" ] && [ "$sha" = "$(git -C "$DEV" rev-parse HEAD)" ] &&
    [ "${1:-$branch}" = "$branch" ] && [ "${2-$sha}" = "$sha" ]
}

workflow_check_target() {
  local wt="$1" branch="$2" sha="$3" base="$4" dirty
  # 78 告知调度器改回研发，不能一直重试已经过期的提交。
  [[ "$sha" =~ ^[a-f0-9]{40}([a-f0-9]{24})?$ ]] && [ "$branch" != master ] && [ "$branch" != dev ] &&
    [ "$branch" = "$(git -C "$wt" branch --show-current)" ] &&
    [ "$sha" = "$(git -C "$PROD" rev-parse --verify "refs/heads/$branch")" ] &&
    [ "$sha" = "$(git -C "$wt" rev-parse HEAD)" ] &&
    [ "$(git -C "$wt" rev-parse --path-format=absolute --git-common-dir)" = "$PROD/.git" ] &&
    [ "$(git -C "$DEV" rev-parse --path-format=absolute --git-common-dir)" = "$PROD/.git" ] ||
    fail "研发分支、提交或工作树已变化，请重新验收" 78
  dirty="$(git -C "$wt" status --porcelain)" && [ -z "$dirty" ] || fail "研发工作区不干净，不能发布" 78
  [ "$base" = "$(git -C "$PROD" rev-parse refs/heads/master)" ] && [ "$base" != "$sha" ] &&
    git -C "$PROD" merge-base --is-ancestor "$base" "$sha" ||
    fail "生产基线已变化或无新增提交，请研发合入最新 master 后重新自测与验收" 78
}

workflow_preview() {
  local wt="$1" branch="$2" sha="$3" job="$4" ref="$5" previous_branch="${6:-}" previous_sha="${7:-}" base
  acquire_stage_lock "workflow-preview" 0
  base="$(git -C "$PROD" rev-parse refs/heads/master)" || fail "无法读取 master"
  workflow_check_target "$wt" "$branch" "$sha" "$base"
  dev_clean || fail "dev 存在未提交改动，不能覆盖"
  # 返工可能改从新基线开分支。仅允许覆盖同分支或本任务账本记下的上一轮完整版本。
  git -C "$DEV" merge-base --is-ancestor HEAD "$base" || workflow_owns_preview "$branch" ||
    { [ -n "$previous_branch" ] && workflow_owns_preview "$previous_branch" "$previous_sha"; } ||
    fail "dev 有其他未发布的预览，请先处理原预览后重试。必要时由本人用 own stage --reset 独立验证其他分支"
  printf '%s %s\n' "$sha" "$branch" > "$STATE/workflow-preview.tmp" &&
    mv "$STATE/workflow-preview.tmp" "$STATE/workflow-preview" || fail "登记工作流预览失败"
  git -C "$DEV" reset --keep "$sha" || fail "无法切换到已验收提交"
  verify_dev_locked "$ref" "" 0
  workflow_check_target "$wt" "$branch" "$sha" "$base"
  [ "$(git -C "$DEV" rev-parse HEAD)" = "$sha" ] && cp "$STATE/passed.json" "$job/candidate.json" ||
    fail "候选版本发生变化或预发布回执缺失"
}

workflow_promote() {
  local wt="$1" branch="$2" sha="$3" job="$4" expected="$5" base="$6" build="$7" runner="$8"
  acquire_stage_lock "workflow-promote" 0
  workflow_check_target "$wt" "$branch" "$sha" "$base"
  workflow_owns_preview "$branch" && [ "$(git -C "$DEV" rev-parse HEAD)" = "$sha" ] &&
    "$BUN" -e '
      const p = await Bun.file(process.argv[1]).json(), a = JSON.parse(process.argv[2]);
      const same = ["commit","masterBase","ref","buildIdentity","runnerBuildIdentity","at","url"].every(k => a[k] && p[k] === a[k]);
      process.exit(same && p.skipVerify === false && p.with === "" ? 0 : 1);
    ' "$STATE/passed.json" "$expected" || fail "候选版本或验证回执已过期，请重新预发布"
  [ "$(compute_build_identity)" = "$build" ] && [ "$(compute_runner_build_identity)" = "$runner" ] ||
    fail "预发布构建指纹已变化，请重新验证"
  WORKFLOW_INSTALL_LOG="$job/install.log"
  promote_locked "$wt" "$branch" "$sha" "$base"
}

promote_locked() {
  local repair=0 keep_staging=0 install_args=""
  if [ -n "$WORKFLOW_INSTALL_LOG" ]; then
    local workflow_wt="$1" workflow_branch="$2" workflow_sha="$3" workflow_base="$4"
    shift 4
  fi
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --keep-staging) keep_staging=1; shift ;;
      --repair)
        [ "$#" -ge 2 ] && [ "$2" = "CONFIRM_NO_ACTIVE_RUNNER" ] || fail "用法：promote [--keep-staging] [--repair CONFIRM_NO_ACTIVE_RUNNER]" 64
        repair=1; install_args="--repair CONFIRM_NO_ACTIVE_RUNNER"; shift 2 ;;
      *) fail "未知 promote 参数：$1（支持 --keep-staging | --repair CONFIRM_NO_ACTIVE_RUNNER）" 64 ;;
    esac
  done

  local head passed
  head="$(git -C "$DEV" rev-parse HEAD)"
  if [ -z "$WORKFLOW_INSTALL_LOG" ] && workflow_owns_preview && ! git -C "$PROD" merge-base --is-ancestor "$head" master; then
    fail "该预发布版本等待工作流放行，请从对应审批卡确认"
  fi
  # 即使尚未生成预览或 dev 已有后续合并，也不能把待审批提交搭普通发布带上生产。
  if [ -z "$WORKFLOW_INSTALL_LOG" ]; then
    local pending_workflow
    pending_workflow="$(git -C "$PROD" log -1 --format=%H --extended-regexp \
      --grep='^Ownward-Workflow: [a-f0-9-]{36}$' "refs/heads/master..$head" --)" ||
      fail "无法核对工作流提交，未发布"
    [ -z "$pending_workflow" ] || fail "包含未放行的工作流提交 ${pending_workflow}，请从对应审批卡确认"
  fi
  passed="$("$BUN" -e 'try{console.log(JSON.parse(await Bun.file(process.argv[1]).text()).commit||"")}catch{}' "$STATE/passed.json" 2>/dev/null || true)"
  [ -n "$passed" ] || fail "没有预发布通过的记录：先跑 own stage"
  [ "$passed" = "$head" ] || fail "dev 现在是 ${head:0:8}，预发布通过的是 ${passed:0:8}：请重新预发布当前提交"
  "$BUN" -e 'process.exit(JSON.parse(await Bun.file(process.argv[1]).text()).skipVerify===true?1:0)' "$STATE/passed.json" \
    || fail "这一轮预发布跳过了 verify.sh（--skip-verify），不能上生产：去掉它重新预发布"
  dev_clean || fail "$DEV 有未提交的源码改动"
  [ "$(git -C "$PROD" branch --show-current)" = "master" ] || fail "生产目录不在 master 分支上：$PROD"
  git -C "$PROD" diff --quiet && git -C "$PROD" diff --cached --quiet || fail "生产目录已跟踪文件有未提交改动，先处理（不会替你覆盖）"
  git -C "$PROD" merge-base --is-ancestor master "$head" || fail "生产 master 在预发布期间有了新提交：请重跑 own stage --ship 合并验证后再发布"
  (cd "$PROD" && bash "$SELF_ROOT/scripts/pre-push" --check-commit "$head") || fail "配置备份历史检查未通过，未合入或推送"

  # 即使工作流排队、预推检查期间分支被外部工具修改，也不把旧确认用于新提交。
  if [ -n "$WORKFLOW_INSTALL_LOG" ]; then
    workflow_check_target "$workflow_wt" "$workflow_branch" "$workflow_sha" "$workflow_base"
    [ "$head" = "$workflow_sha" ] && [ "$(git -C "$DEV" rev-parse HEAD)" = "$head" ] ||
      fail "候选版本在发布检查期间已变化，请重新验收"
  fi
  say "1/3 合入生产 master 并 push"
  git -C "$PROD" merge --ff-only "$head" >/dev/null || fail "master 快进合入 dev 失败"
  ok "master @ $(git -C "$PROD" log --oneline -1)"
  if git -C "$PROD" remote get-url origin >/dev/null 2>&1; then
    git -C "$PROD" push origin "$head:refs/heads/master" >/dev/null 2>&1 || git -C "$PROD" push origin "$head:refs/heads/master" >/dev/null 2>&1 \
      || fail "push origin/master 失败（代码已合入本地 master，可重试：git -C $PROD push origin master）"
    ok "已推送 origin/master"
  else
    echo "   · 未配置 origin 远端，跳过 git push"
  fi

  local log="$STATE/install-$(date +%Y%m%d-%H%M%S)-$$.log"
  if [ -n "$WORKFLOW_INSTALL_LOG" ]; then
    # 专属日志让重启后的工作流能区分「已移交」与「实际安装成功」。
    schedule_deferred_install "$install_args" "$keep_staging" "$WORKFLOW_INSTALL_LOG" "$head"
    ok "已移交独立 launchd 任务 ai.ownward.staging.promote：等待生产生效"
    return 0
  fi
  local needs_runner_restart=1
  if [ "$repair" = 0 ] && ! prod_runner_needs_restart; then
    needs_runner_restart=0
  fi

  # 若当前处于生产 daemon 进程树内，任何情况下都移交独立 launchd 任务避免 bootout 自杀
  if [ "$repair" = 0 ] && inside_prod_daemon; then
    say "2/3 检测到当前处于生产 daemon 进程树内（免自杀移交单例生效器）"
    schedule_deferred_install "$install_args" "$keep_staging" "$log" "$head"
    ok "已移交独立 launchd 任务 ai.ownward.staging.promote：将自动升级生产服务并回收预发布"
    echo "   · 升级日志：$log"
    return 0
  fi

  if [ "$repair" = 0 ]; then
    if [ "$needs_runner_restart" = 0 ]; then
      say "2/3 检查生产 Runner（构建指纹未变化，免等空闲直接热切 daemon/Web）"
      ok "生产 Runner 无需重启（在跑任务零中断）"
    else
      local active=""
      active="$(cd "$PROD" && "$BUN" src/runner/health.ts 2>/dev/null | "$BUN" -e 'try{console.log(JSON.parse(await Bun.stdin.text()).activeRuns.length)}catch{console.log("?")}')"
      if inside_prod_runner || [ "$active" != "0" ]; then
        local why="生产当前有 ${active:-?} 个轮次在跑"
        inside_prod_runner && why="当前处于生产 Runner 进程树内（免死锁）"
        say "2/3 生产 Runner 需升级且${why}，移交单例后台生效器（立即释放发布锁）"
        schedule_deferred_install "$install_args" "$keep_staging" "$log" "$head"
        ok "已移交独立 launchd 任务 ai.ownward.staging.promote：待生产 Runner 空闲后自动排空升级生产服务并回收预发布"
        echo "   · 升级日志：$log"
        return 0
      fi
      say "2/3 生产 Runner 空闲，直接同步升级"
      ok "生产 Runner 空闲"
    fi
  else
    say "2/3 显式冷恢复模式（--repair CONFIRM_NO_ACTIVE_RUNNER）"
    ok "显式冷恢复模式（--repair CONFIRM_NO_ACTIVE_RUNNER）"
  fi

  say "3/3 生产发布（install.sh：前端构建 + 按需升级 Runner & daemon，失败自动回滚）"
  ( cd "$PROD" || exit 1; exec nohup bash -c 'bash install.sh $1; echo "INSTALL_EXIT $?"' _ "$install_args" > "$log" 2>&1 ) &
  local installer=$!
  echo "   · 日志：$log"
  tail -n +1 -f "$log" & local tailer=$!
  local waited=0
  until grep -q "^INSTALL_EXIT " "$log" 2>/dev/null; do
    if ! kill -0 "$installer" 2>/dev/null; then
      sleep 2
      grep -q "^INSTALL_EXIT " "$log" 2>/dev/null && break
      kill "$tailer" 2>/dev/null || true
      fail "install.sh 进程退出但未写结束标记：请检查 ${log} 并用 own status 确认生产状态"
    fi
    if [ "$waited" -ge 2700 ]; then
      kill "$tailer" 2>/dev/null || true
      fail "install.sh 超过 45 分钟未结束（仍在后台运行）：$log"
    fi
    sleep 2
    waited=$((waited + 2))
  done
  sleep 1
  kill "$tailer" 2>/dev/null || true
  wait "$tailer" 2>/dev/null || true
  local code
  code="$(grep "^INSTALL_EXIT " "$log" | tail -1 | awk '{print $2}')"
  [ "$code" = "0" ] || fail "install.sh 失败（退出码 ${code}），已自动回滚到上一版：$log"

  # 同步刷新 rollout.json 的 deployedCommit，顺带收敛此前可能排队等待的旧提交日志
  if [ -f "$STATE/rollout.json" ]; then
    local actual_head
    actual_head="$(git -C "$PROD" rev-parse HEAD 2>/dev/null || printf '%s' "$head")"
    "$BUN" -e '
      const [file, prod, deployedSha, runLog] = process.argv.slice(1);
      const { existsSync, appendFileSync, readFileSync, renameSync, chmodSync } = await import("fs");
      let data = { desiredCommit: "", deployedCommit: "", pendingLogs: [], state: "idle", lastError: "" };
      try { data = { ...data, ...JSON.parse(readFileSync(file, "utf8")) }; } catch {}
      const pending = Array.isArray(data.pendingLogs) ? data.pendingLogs : [];
      const remaining = [];
      for (const item of pending) {
        if (!item || typeof item.log !== "string" || !item.log) continue;
        const covered = !item.commit || Bun.spawnSync(["git", "-C", prod, "merge-base", "--is-ancestor", item.commit, deployedSha]).exitCode === 0;
        if (covered) {
          try {
            const cur = existsSync(item.log) ? readFileSync(item.log, "utf8") : "";
            if (!/^INSTALL_EXIT\s+/m.test(cur)) {
              appendFileSync(item.log, `[rollout] superseded by sync rollout @ ${deployedSha.slice(0, 8)} (log: ${runLog})\nINSTALL_EXIT 0\n`);
            }
          } catch {}
        } else {
          remaining.push(item);
        }
      }
      data.deployedCommit = deployedSha;
      data.deployedAt = new Date().toISOString();
      data.pendingLogs = remaining;
      data.state = remaining.length > 0 ? "pending" : "idle";
      data.lastError = "";
      const tmp = `${file}.tmp.${process.pid}`;
      await Bun.write(tmp, JSON.stringify(data, null, 2) + "\n");
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
    ' "$STATE/rollout.json" "$PROD" "$actual_head" "$log" 2>/dev/null || true
  fi

  if [ "$keep_staging" = 0 ]; then
    stop_all
    ok "已回收 4519 预发布实例（如需保留可传 --keep-staging）"
  fi
  ok "生产已发布：$(git -C "$PROD" log --oneline -1)"
}

verify_dev_locked() {
  local ref_label="${1:-}" with="${2:-}" skip_verify="${3:-0}"
  local head master_base
  dev_clean || fail "$DEV 有未提交的源码改动：预发布只认提交过的代码（先提交或清掉）"
  head="$(git -C "$DEV" rev-parse HEAD)"
  master_base="$(git -C "$PROD" rev-parse master)"
  rm -f "$STATE/passed.json"
  ok "dev @ $(git -C "$DEV" log --oneline -1)"

  say "2/6 验证门（verify.sh）"
  if [ "$skip_verify" = 1 ]; then
    echo "   ⚠ 跳过了 verify.sh（--skip-verify，仅可预览不可 promote）"
    (cd "$DEV" && "$BUN" install >/dev/null 2>&1 && "$BUN" run build:web >/dev/null 2>&1) || fail "预发布构建前端失败"
  else
    (cd "$DEV" && ./verify.sh >"$STATE/verify.log" 2>&1) || {
      tail -25 "$STATE/verify.log"
      fail "verify.sh 没过（全文：$STATE/verify.log）"
    }
    ok "verify.sh 六步全绿"
  fi

  say "3/6 预发布配置（生产 config.json + 安全覆盖）"
  local info vault_src
  info="$("$BUN" "$DEV/scripts/stage-config.ts" --prod "$PROD" --dev "$DEV" --with "$with")" || fail "生成 dev 配置失败"
  vault_src="$(printf '%s' "$info" | "$BUN" -e 'console.log(JSON.parse(await Bun.stdin.text()).vaultSource)')"
  printf '%s' "$info" | "$BUN" -e 'const x=JSON.parse(await Bun.stdin.text());console.log(`   · 覆盖了 ${x.overrides.length} 项：${x.overrides.join("、")}`);if(x.allowed?.length)console.log(`   ⚠ 显式开启了扩展：${x.allowed.join("、")}`)'
  mkdir -p "$DEV/data/staging-vault"
  if [ -d "$vault_src" ]; then
    rsync -a --delete --exclude='.*' "$vault_src/" "$DEV/data/staging-vault/" || fail "同步 vault 拷贝失败"
    ok "vault 拷贝已同步（$vault_src → data/staging-vault）"
  else
    echo "   ⚠ 生产 vault 不存在：${vault_src}，dev 使用空 vault"
  fi

  STAGE_BUILD_IDENTITY="$(compute_build_identity)" || fail "计算预发布 daemon 构建指纹失败"
  STAGE_RUNNER_BUILD_IDENTITY="$(compute_runner_build_identity)" || fail "计算预发布 Runner 构建指纹失败"
  [[ "$STAGE_BUILD_IDENTITY" =~ ^[a-f0-9]{64}$ ]] || fail "预发布 daemon 构建指纹无效"
  [[ "$STAGE_RUNNER_BUILD_IDENTITY" =~ ^[a-f0-9]{64}$ ]] || fail "预发布 Runner 构建指纹无效"
  [ "$(git -C "$DEV" rev-parse HEAD)" = "$head" ] && dev_clean || fail "验证期间 dev 源码发生变化，请重新预发布"

  say "4/6 起 dev 的 Runner 与 daemon（端口 ${PORT}）"
  stop_all
  start_bg runner
  for _ in $(seq 1 40); do runner_healthy && break; sleep 0.5; done
  runner_healthy || { tail -20 "$STATE/runner.log"; fail "dev Runner 没起来（日志：$STATE/runner.log）"; }
  ok "Runner 健康（pid $(cat "$STATE/runner.pid")，runnerBuild ${STAGE_RUNNER_BUILD_IDENTITY:0:12}）"

  start_bg daemon
  local state=""
  for _ in $(seq 1 60); do state="$(curl -sf "$URL/api/state" 2>/dev/null)" && break; sleep 1; done
  [ -n "$state" ] || { tail -20 "$STATE/daemon.log"; fail "dev daemon 没起来（日志：$STATE/daemon.log）"; }
  printf '%s' "$state" | grep -q '"staging":true' || fail "$URL 上的实例不是预发布模式（staging 标记缺失），中止"
  printf '%s' "$state" | "$BUN" -e 'process.exit(String(JSON.parse(await Bun.stdin.text()).pid)===process.argv[1]?0:1)' "$(cat "$STATE/daemon.pid")" \
    || fail "$URL 上响应的不是本轮刚起的 daemon（pid 不一致）"
  printf '%s' "$state" | "$BUN" -e 'const s=JSON.parse(await Bun.stdin.text());process.exit(s.build===process.argv[1].slice(0,12)?0:1)' "$STAGE_BUILD_IDENTITY" \
    || fail "daemon 构建指纹与本次预发布不一致"
  ok "daemon 就绪（pid $(cat "$STATE/daemon.pid")，build ${STAGE_BUILD_IDENTITY:0:12}）"

  say "5/6 核心接口与 Runner 联调探活"
  local bad=0 ep
  for ep in api/state "api/feed?limit=1" api/tasks api/work/items api/config api/skills api/vault/list api/dev/recent api/work/role-sessions; do
    if curl -sf -o /dev/null "$URL/$ep"; then ok "$ep"; else echo "   ❌ $ep"; bad=1; fi
  done
  if runner_healthy; then ok "Runner socket 健康且构建指纹一致"
  else echo "   ❌ Runner 健康探针失败"; bad=1; fi
  [ "$bad" = 0 ] || fail "接口探活没过（日志：$STATE/daemon.log）"

  say "6/6 页面冒烟（无头 Chrome 逐页打开 + 响应式导航/布局核查）"
  "$BUN" "$DEV/scripts/stage-smoke.ts" "$URL" || fail "页面冒烟没过"

  local final_build final_runner_build
  final_build="$(compute_build_identity)" || fail "复核预发布 daemon 源码指纹失败"
  final_runner_build="$(compute_runner_build_identity)" || fail "复核预发布 Runner 源码指纹失败"
  [ "$(git -C "$DEV" rev-parse HEAD)" = "$head" ] && dev_clean && [ "$final_build" = "$STAGE_BUILD_IDENTITY" ] && [ "$final_runner_build" = "$STAGE_RUNNER_BUILD_IDENTITY" ] \
    || fail "冒烟期间 dev 源码发生变化，请重新预发布"
  runner_healthy || fail "冒烟后 Runner 身份或健康检查失败"

  "$BUN" -e '
    const [file, commit, masterBase, ref, buildIdentity, runnerBuildIdentity, at, url, withPlugins, skip] = process.argv.slice(1);
    await Bun.write(file, JSON.stringify({ commit, masterBase, ref, buildIdentity, runnerBuildIdentity, at, url, with: withPlugins, skipVerify: skip === "1" }, null, 2) + "\n");
  ' "$STATE/passed.json" "$head" "$master_base" "$ref_label" "$STAGE_BUILD_IDENTITY" "$STAGE_RUNNER_BUILD_IDENTITY" "$(date -u +%FT%TZ)" "$URL" "$with" "$skip_verify"

  echo
  echo "✅ 预发布验证全绿：$(git -C "$DEV" log --oneline -1)"
}

up() {
  local ref="" with="" skip_verify=0 reset_dev=0 ship=0 no_wait=0 keep_staging=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --ref) [ $# -ge 2 ] || fail "--ref 后面要跟分支名" 64; ref="$2"; shift 2 ;;
      --reset) reset_dev=1; shift ;;
      --ship) ship=1; shift ;;
      --keep-staging) keep_staging=1; shift ;;
      --no-wait) no_wait=1; shift ;;
      --with) [ $# -ge 2 ] || fail "--with 后面要跟插件/扩展名（逗号分隔）" 64; with="$2"; shift 2 ;;
      --skip-verify) skip_verify=1; shift ;;
      *) fail "未知参数：$1（支持 --ref <分支> | --reset | --ship | --keep-staging | --with <id,...> | --skip-verify | --no-wait）" 64 ;;
    esac
  done
  if [ "$ship" = 1 ] && [ "$skip_verify" = 1 ]; then
    fail "--ship 自动发布不允许配合 --skip-verify" 64
  fi

  acquire_stage_lock "up${ref:+:$ref}${ship:+:ship}" "$no_wait"

  say "1/6 同步 dev 分支"
  sync_dev_branch "$ref" "$reset_dev"
  verify_dev_locked "$ref" "$with" "$skip_verify"

  if [ "$ship" = 1 ]; then
    local promote_args=()
    [ "$keep_staging" = 1 ] && promote_args+=(--keep-staging)
    promote_locked ${promote_args[@]+"${promote_args[@]}"}
  else
    echo "   预览地址：$URL （左上角挂「预发布」标）；确认无误后执行 own stage promote 上生产"
  fi
}

verify_dev_cmd() {
  local ref_label="" with="" skip_verify=0 no_wait=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --ref-label) [ $# -ge 2 ] || fail "--ref-label 后面要跟标签" 64; ref_label="$2"; shift 2 ;;
      --with) [ $# -ge 2 ] || fail "--with 后面要跟插件/扩展名（逗号分隔）" 64; with="$2"; shift 2 ;;
      --skip-verify) skip_verify=1; shift ;;
      --no-wait) no_wait=1; shift ;;
      *) fail "未知 verify-dev 参数：$1" 64 ;;
    esac
  done
  acquire_stage_lock "verify-dev${ref_label:+:$ref_label}" "$no_wait"
  verify_dev_locked "$ref_label" "$with" "$skip_verify"
}

promote() {
  local no_wait=0 args=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --no-wait) no_wait=1; shift ;;
      *) args+=("$1"); shift ;;
    esac
  done
  acquire_stage_lock "promote" "$no_wait"
  promote_locked ${args[@]+"${args[@]}"}
}

status() {
  ensure_dev
  local head master_sha passed ahead lock_info="" rollout_info=""
  head="$(git -C "$DEV" rev-parse HEAD)"
  master_sha="$(git -C "$PROD" rev-parse master)"
  ahead="$(git -C "$DEV" rev-list --count "${master_sha}..HEAD" 2>/dev/null || echo 0)"
  passed="$("$BUN" -e 'try{const x=JSON.parse(await Bun.file(process.argv[1]).text());console.log(`${x.commit} ${x.at}`)}catch{}' "$STATE/passed.json" 2>/dev/null || true)"
  if [ -f "$LOCK_DIR/owner.json" ]; then
    lock_info="$("$BUN" -e 'try{const x=JSON.parse(await Bun.file(process.argv[1]).text());console.log(`pid ${x.pid} (${x.action||"stage"})`)}catch{}' "$LOCK_DIR/owner.json" 2>/dev/null || true)"
  fi
  if [ -f "$STATE/rollout.json" ]; then
    rollout_info="$("$BUN" -e 'try{const x=JSON.parse(await Bun.file(process.argv[1]).text());if(x.state&&x.state!=="idle")console.log(`${x.state} (target ${(x.desiredCommit||"").slice(0,8)}, pending ${Array.isArray(x.pendingLogs)?x.pendingLogs.length:0})`)}catch{}' "$STATE/rollout.json" 2>/dev/null || true)"
  fi
  echo "生产:     $(git -C "$PROD" log --oneline -1)"
  echo "dev:      $(git -C "$DEV" log --oneline -1)（待发布提交：${ahead}）"
  [ -n "$lock_info" ] && echo "互斥锁:   运行中 — ${lock_info}"
  [ -n "$rollout_info" ] && echo "生效器:   ${rollout_info}"
  if [ -n "$passed" ]; then
    [ "${passed%% *}" = "$head" ] && echo "预发布:   ✅ 当前 dev 已通过（${passed#* }）" || echo "预发布:   ⚠ 通过的是 ${passed:0:8}，dev 已经变了"
  else
    echo "预发布:   尚未通过"
  fi
  local r d
  r="$(pids_of runner | tr '\n' ' ')"
  d="$(pids_of daemon | tr '\n' ' ')"
  [ -n "$r" ] && echo "Runner:   运行中（pid ${r% }）" || echo "Runner:   未运行"
  [ -n "$d" ] && echo "daemon:   运行中（pid ${d% }）→ $URL" || echo "daemon:   未运行"
  git -C "$PROD" merge-base --is-ancestor "$head" master 2>/dev/null \
    && echo "上线状态: 已在生产 master 中" \
    || echo "上线状态: 尚未合入生产 master"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  case "${1:-up}" in
    status) status ;;
    stop) acquire_stage_lock "stop" 0; stop_all; echo "dev 预发布已停" ;;
    promote|promote-dev) shift; promote "$@" ;;
    verify-dev) shift; verify_dev_cmd "$@" ;;
    up) shift; up "$@" ;;
    -*) up "$@" ;;
    -h|--help|help)
      echo "用法: own stage [--ref <分支>] [--reset] [--ship] [--keep-staging] [--with <id,...>] [--skip-verify] [--no-wait]"
      echo "      own stage status | stop | promote [--keep-staging] [--repair CONFIRM_NO_ACTIVE_RUNNER]"
      echo "      own stage verify-dev [--ref-label <标签>] [--with <id,...>] [--skip-verify] [--no-wait]"
      ;;
    *) fail "未知子命令：$1（up|status|stop|promote|verify-dev|promote-dev）" 64 ;;
  esac
fi
