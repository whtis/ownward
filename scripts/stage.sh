#!/bin/bash
# V4 预发布与自动发布流水线：
#   dev 分支在 ../dev 以「生产 config.json + 安全覆盖」起独立预发布环境（端口 4519，规则见 scripts/stage-config.ts）。
#   macOS 用独立 staging launchd jobs 常驻（stop 或 promote 成功后自动卸载），不依附调用方会话进程。
#
#   完整门禁：1/6 同步合并分支 → 2/6 verify.sh → 3/6 安全配置与 vault 拷贝 → 4/6 起 :4519 Runner+daemon
#             → 5/6 核心 API 与 Runner 探活 → 6/6 无头 Chrome 真页面冒烟（scripts/stage-smoke.ts）。
#   全过才写 passed.json；加 --ship 时自动继续 promote（快进合入生产 master → push → 等生产 Runner 空闲 → install.sh → 停预发布）。
#
# 用法：
#   own stage [--ref <分支>] [--reset] [--ship] [--with <id,...>] [--skip-verify] [--no-wait]
#   own stage status | stop | promote [--keep-staging] [--repair CONFIRM_NO_ACTIVE_RUNNER]
#
# 多 feature 并发策略：
#   1. 互斥排队锁（$DEV/data/staging/.stage.lock）：多个任务同时跑 own stage 时自动排队串行执行（默认最多等 15 分钟；--no-wait 立即返回 75）。
#   2. 自动跟进最新 master：若 dev 上次已发布，自动重置到最新生产 master 再合并 --ref（并行分支无冲突时无需手工 rebase）。
#   3. 集成列车 vs 独立快车道：若 dev 上已有未发布的特性 A，默认将特性 B 合并进 dev 一起验证（集成列车）；
#      若只想独立验证/发布特性 B（不带上未发布的 A），传 --reset --ref <分支>。
set -uo pipefail

SELF_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
_STAGE_PROD_OVERRIDE="${OWNWARD_STAGE_PROD_ROOT:-}"
_STAGE_DEV_OVERRIDE="${OWNWARD_STAGE_DEV_ROOT:-}"
_STAGE_PORT_OVERRIDE="${OWNWARD_STAGE_PORT:-}"
_STAGE_LOCK_WAIT_OVERRIDE="${OWNWARD_STAGE_LOCK_WAIT_SEC:-}"
_STAGE_BUN_OVERRIDE="${OWNWARD_BUN:-}"
_STAGE_DAEMON_LABEL_OVERRIDE="${OWNWARD_DAEMON_LABEL:-}"
# 清空继承自生产 daemon/Runner 的 OWNWARD_* 环境变量，防止 dev 进程误读生产目录与配置
for stage_var in ${!OWNWARD_@}; do unset "$stage_var"; done

PROD="${_STAGE_PROD_OVERRIDE:-$(git -C "$SELF_ROOT" worktree list --porcelain | awk '/^worktree /{print $2; exit}')}"
DEV="${_STAGE_DEV_OVERRIDE:-$(dirname "$PROD")/dev}"
STATE="$DEV/data/staging"
LOCK_DIR="$STATE/.stage.lock"
STAGE_LOCK_HELD=0
STAGE_LOCK_WAIT_SEC="${_STAGE_LOCK_WAIT_OVERRIDE:-900}"
PORT="${_STAGE_PORT_OVERRIDE:-4519}"
URL="http://127.0.0.1:$PORT"
BUN="${_STAGE_BUN_OVERRIDE:-$(command -v bun || echo /opt/homebrew/bin/bun)}"
PROD_DAEMON_LABEL="${_STAGE_DAEMON_LABEL_OVERRIDE:-ai.ownward.v4.daemon}"
STAGE_BUILD_IDENTITY=""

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

sync_dev_branch() {
  local ref="${1:-}" reset_dev="${2:-0}" master_sha ref_sha="" has_unpromoted=0 ahead conflict_hint=""
  dev_clean || fail "$DEV 有未提交的源码改动：预发布只认提交过的代码（先提交或清掉）"
  master_sha="$(git -C "$PROD" rev-parse master 2>/dev/null)" || fail "无法解析生产仓库 master 分支"
  if [ -n "$ref" ]; then
    ref_sha="$(git -C "$PROD" rev-parse --verify "${ref}^{commit}" 2>/dev/null)" || fail "找不到分支或提交：$ref"
  fi
  git -C "$DEV" merge-base --is-ancestor HEAD "$master_sha" 2>/dev/null || has_unpromoted=1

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
        git -C "$DEV" merge --no-edit -m "chore(stage): merge ${ref} onto master" "$ref_sha" >/dev/null 2>&1 || {
          conflict_hint="$(conflict_files_hint)"
          git -C "$DEV" merge --abort 2>/dev/null || true
          fail "$ref 与最新 master 存在代码冲突${conflict_hint}：请在该分支 worktree 执行 git rebase master 解决冲突后重跑"
        }
        echo "   · $ref 与最新 master 并行演进，已自动合入 dev 进行联合验证"
      fi
    fi
  else
    if ! git -C "$DEV" merge-base --is-ancestor "$master_sha" HEAD; then
      git -C "$DEV" merge --no-edit -m "chore(stage): sync latest master into dev" "$master_sha" >/dev/null 2>&1 || {
        conflict_hint="$(conflict_files_hint)"
        git -C "$DEV" merge --abort 2>/dev/null || true
        fail "dev 上的待发布改动与最新 master 冲突${conflict_hint}；若只想独立验证/发布本次分支，请加 --reset --ref ${ref:-<分支>}"
      }
    fi
    if [ -n "$ref_sha" ] && ! git -C "$DEV" merge-base --is-ancestor "$ref_sha" HEAD; then
      if git -C "$DEV" merge-base --is-ancestor HEAD "$ref_sha"; then
        git -C "$DEV" merge --ff-only "$ref_sha" >/dev/null || fail "dev 快进到 $ref 失败"
      else
        git -C "$DEV" merge --no-edit -m "chore(stage): integrate ${ref} into staging train" "$ref_sha" >/dev/null 2>&1 || {
          conflict_hint="$(conflict_files_hint)"
          git -C "$DEV" merge --abort 2>/dev/null || true
          fail "$ref 与当前 dev 预发布队列冲突${conflict_hint}；若要跳过未发布队列独立验证/发布本分支，请加 --reset --ref $ref"
        }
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
  (cd "$DEV" && OWNWARD_CONFIG_ROOT="$DEV" "$BUN" src/runner/build-identity.ts "$DEV")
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
  [[ "$STAGE_BUILD_IDENTITY" =~ ^[a-f0-9]{64}$ ]] || fail "缺少本次预发布构建指纹"
  launch_path="$(stage_launchd_path)"
  if launchd_stage; then
    local plist="$STATE/$name.plist" domain="gui/$(id -u)" label
    label="$(stage_label "$name")"
    "$BUN" -e '
      const [file,label,root,bun,entry,home,user,tmp,lang,path,log,build] = process.argv.slice(1);
      const xml = (x) => String(x).replace(/[&<>"\x27]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","\x27":"&apos;"}[c]));
      const str = (x) => `<string>${xml(x)}</string>`;
      const args = ["/usr/bin/env", "-i", `HOME=${home}`, `USER=${user}`, `LOGNAME=${user}`, "SHELL=/bin/bash", `TMPDIR=${tmp}`, `LANG=${lang}`, `PATH=${path}`, `OWNWARD_DATA_ROOT=${root}/data`, `OWNWARD_SOURCE_ROOT=${root}`, `OWNWARD_CONFIG_ROOT=${root}`, `OWNWARD_BUILD_IDENTITY=${build}`, `OWNWARD_RUNNER_BUILD_IDENTITY=${build}`, bun, entry];
      await Bun.write(file, `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
        <key>Label</key>${str(label)}<key>ProgramArguments</key><array>${args.map(str).join("")}</array>
        <key>WorkingDirectory</key>${str(root)}<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
        <key>ThrottleInterval</key><integer>30</integer><key>Umask</key><integer>63</integer>
        <key>StandardOutPath</key>${str(log)}<key>StandardErrorPath</key>${str(log)}</dict></plist>`);
    ' "$plist" "$label" "$DEV" "$BUN" "$(entry_of "$name")" "$HOME" "$(id -un)" "${TMPDIR:-/tmp}" "${LANG:-en_US.UTF-8}" \
      "$launch_path" "$STATE/$name.log" "$STAGE_BUILD_IDENTITY" || fail "生成 dev ${name} launchd 配置失败"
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
    ( cd "$DEV" || exit 1; PATH="$launch_path" OWNWARD_DATA_ROOT="$DEV/data" OWNWARD_SOURCE_ROOT="$DEV" OWNWARD_CONFIG_ROOT="$DEV" OWNWARD_BUILD_IDENTITY="$STAGE_BUILD_IDENTITY" OWNWARD_RUNNER_BUILD_IDENTITY="$STAGE_BUILD_IDENTITY" exec nohup "$BUN" "$(entry_of "$name")" >> "$STATE/$name.log" 2>&1 ) &
    echo $! > "$STATE/$name.pid"
  fi
}

runner_healthy() {
  local want
  want="$(cat "$STATE/runner.pid" 2>/dev/null || true)"
  [ -n "$want" ] || return 1
  (cd "$DEV" && OWNWARD_DATA_ROOT="$DEV/data" "$BUN" src/runner/health.ts --expected-build "$STAGE_BUILD_IDENTITY" 2>/dev/null) \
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

schedule_deferred_install() {
  local install_args="$1" keep_staging="$2" log="$3" script="$STATE/deferred-promote.sh" plist="$STATE/promote.plist"
  local domain="gui/$(id -u)" label="ai.ownward.staging.promote" launch_path
  launch_path="$(stage_launchd_path)"
  cat > "$script" <<EOF
#!/bin/bash
set -uo pipefail
export PATH="$launch_path"
PROD="$PROD"
BUN="$BUN"
echo "[deferred-promote] waiting for production Runner activeRuns === 0 ..."
unknown=0
while :; do
  active="\$(cd "\$PROD" && "\$BUN" src/runner/health.ts 2>/dev/null | "\$BUN" -e 'try{console.log(JSON.parse(await Bun.stdin.text()).activeRuns.length)}catch{console.log("?")}')"
  case "\$active" in
    0) break ;;
    ''|*[!0-9]*)
      unknown=\$((unknown + 1))
      if [ "\$unknown" -ge 180 ]; then
        echo "[deferred-promote] Runner health unavailable; retry with own stage promote."
        echo "INSTALL_EXIT 1"
        exit 1
      fi
      ;;
    *) unknown=0 ;;
  esac
  sleep 3
done
cd "\$PROD" || exit 1
bash install.sh $install_args
rc=\$?
echo "INSTALL_EXIT \$rc"
if [ "\$rc" = "0" ] && [ "$keep_staging" = "0" ]; then
  bash "\$PROD/scripts/stage.sh" stop >/dev/null 2>&1 || true
fi
launchctl bootout "$domain/$label" >/dev/null 2>&1 || true
exit "\$rc"
EOF
  chmod 700 "$script"
  if launchd_stage; then
    launchctl bootout "$domain/$label" 2>/dev/null || true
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
    ' "$plist" "$label" "$PROD" "$script" "$HOME" "$(id -un)" "${TMPDIR:-/tmp}" "${LANG:-en_US.UTF-8}" "$launch_path" "$log" || fail "生成延迟升级 launchd 任务失败"
    chmod 600 "$plist"
    launchctl enable "$domain/$label" 2>/dev/null || true
    launchctl bootstrap "$domain" "$plist" || fail "启动延迟升级 launchd 任务失败：$plist"
  else
    ( nohup /bin/bash "$script" > "$log" 2>&1 </dev/null & )
  fi
}

promote_locked() {
  local repair=0 keep_staging=0 install_args=""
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

  local log="$STATE/install-$(date +%Y%m%d-%H%M%S).log"
  local deferred_from=""
  if [ "$repair" = 0 ]; then
    if inside_prod_runner; then
      deferred_from="Runner"
    elif inside_prod_daemon; then
      deferred_from="daemon"
    fi
  fi
  if [ -n "$deferred_from" ]; then
    say "2/3 检测到当前处于生产 ${deferred_from} 进程树内（免死锁/免自杀移交）"
    schedule_deferred_install "$install_args" "$keep_staging" "$log"
    ok "已移交独立 launchd 任务 ai.ownward.staging.promote：待生产 Runner 空闲后自动排空升级生产服务并回收预发布"
    echo "   · 升级日志：$log"
    return 0
  fi

  say "2/3 等生产 Runner 空闲（install.sh 升级 Runner 前只给 60s 排空）"
  local active=""
  if [ "$repair" = 0 ]; then
    for i in $(seq 1 90); do
      active="$(cd "$PROD" && "$BUN" src/runner/health.ts 2>/dev/null | "$BUN" -e 'try{console.log(JSON.parse(await Bun.stdin.text()).activeRuns.length)}catch{console.log("?")}')"
      [ "$active" = "0" ] && break
      [ $((i % 6)) = 1 ] && echo "   · 生产还有 $active 个轮次在跑，等它们结束…"
      sleep 10
    done
    [ "$active" = "0" ] || fail "生产 Runner 15 分钟仍未空闲：代码已合入并 push，稍后执行 own stage promote 即可完成重启"
    ok "生产 Runner 空闲"
  else
    ok "显式冷恢复模式（--repair CONFIRM_NO_ACTIVE_RUNNER）"
  fi

  say "3/3 生产发布（install.sh：前端构建 + 配对升级 Runner & daemon，失败自动回滚）"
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

  if [ "$keep_staging" = 0 ]; then
    stop_all
    ok "已回收 4519 预发布实例（如需保留可传 --keep-staging）"
  fi
  ok "生产已发布：$(git -C "$PROD" log --oneline -1)"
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
  local head master_base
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

  STAGE_BUILD_IDENTITY="$(compute_build_identity)" || fail "计算预发布构建指纹失败"
  [[ "$STAGE_BUILD_IDENTITY" =~ ^[a-f0-9]{64}$ ]] || fail "预发布构建指纹无效"
  [ "$(git -C "$DEV" rev-parse HEAD)" = "$head" ] && dev_clean || fail "验证期间 dev 源码发生变化，请重新预发布"

  say "4/6 起 dev 的 Runner 与 daemon（端口 ${PORT}）"
  stop_all
  start_bg runner
  for _ in $(seq 1 40); do runner_healthy && break; sleep 0.5; done
  runner_healthy || { tail -20 "$STATE/runner.log"; fail "dev Runner 没起来（日志：$STATE/runner.log）"; }
  ok "Runner 健康（pid $(cat "$STATE/runner.pid")）"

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

  local final_build
  final_build="$(compute_build_identity)" || fail "复核预发布源码指纹失败"
  [ "$(git -C "$DEV" rev-parse HEAD)" = "$head" ] && dev_clean && [ "$final_build" = "$STAGE_BUILD_IDENTITY" ] \
    || fail "冒烟期间 dev 源码发生变化，请重新预发布"
  runner_healthy || fail "冒烟后 Runner 身份或健康检查失败"

  "$BUN" -e '
    const [file, commit, masterBase, ref, buildIdentity, at, url, withPlugins, skip] = process.argv.slice(1);
    await Bun.write(file, JSON.stringify({ commit, masterBase, ref, buildIdentity, at, url, with: withPlugins, skipVerify: skip === "1" }, null, 2) + "\n");
  ' "$STATE/passed.json" "$head" "$master_base" "$ref" "$STAGE_BUILD_IDENTITY" "$(date -u +%FT%TZ)" "$URL" "$with" "$skip_verify"

  echo
  echo "✅ 预发布验证全绿：$(git -C "$DEV" log --oneline -1)"
  if [ "$ship" = 1 ]; then
    local promote_args=()
    [ "$keep_staging" = 1 ] && promote_args+=(--keep-staging)
    promote_locked ${promote_args[@]+"${promote_args[@]}"}
  else
    echo "   预览地址：$URL （左上角挂「预发布」标）；确认无误后执行 own stage promote 上生产"
  fi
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
  local head master_sha passed ahead lock_info=""
  head="$(git -C "$DEV" rev-parse HEAD)"
  master_sha="$(git -C "$PROD" rev-parse master)"
  ahead="$(git -C "$DEV" rev-list --count "${master_sha}..HEAD" 2>/dev/null || echo 0)"
  passed="$("$BUN" -e 'try{const x=JSON.parse(await Bun.file(process.argv[1]).text());console.log(`${x.commit} ${x.at}`)}catch{}' "$STATE/passed.json" 2>/dev/null || true)"
  if [ -f "$LOCK_DIR/owner.json" ]; then
    lock_info="$("$BUN" -e 'try{const x=JSON.parse(await Bun.file(process.argv[1]).text());console.log(`pid ${x.pid} (${x.action||"stage"})`)}catch{}' "$LOCK_DIR/owner.json" 2>/dev/null || true)"
  fi
  echo "生产:     $(git -C "$PROD" log --oneline -1)"
  echo "dev:      $(git -C "$DEV" log --oneline -1)（待发布提交：${ahead}）"
  [ -n "$lock_info" ] && echo "互斥锁:   运行中 — ${lock_info}"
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
    promote) shift; promote "$@" ;;
    up) shift; up "$@" ;;
    -*) up "$@" ;;
    -h|--help|help)
      echo "用法: own stage [--ref <分支>] [--reset] [--ship] [--keep-staging] [--with <id,...>] [--skip-verify] [--no-wait]"
      echo "      own stage status | stop | promote [--keep-staging] [--repair CONFIRM_NO_ACTIVE_RUNNER]"
      ;;
    *) fail "未知子命令：$1（up|status|stop|promote）" 64 ;;
  esac
fi
