#!/bin/bash
# Ownward V4 一键安装：检查/安装依赖 → 构建 Web 工作台 → 生成本机配置与数据目录 → 安装常驻 Runner + daemon。
# 幂等：重复执行不会覆盖已有的 config.json / prompts/owner.md。
set -euo pipefail
cd "$(dirname "$0")"
. launchd/lib-msg.sh

REPAIR_ARGS=()
FORCE_RUNNER=0
NO_LAUNCHD=0
UI=app
BUNDLED=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --build-only|--no-launchd)
      NO_LAUNCHD=1
      shift
      ;;
    --browser|--no-app) UI=browser; shift ;;
    --bundled) BUNDLED=1; UI=none; shift ;;
    --force-runner) FORCE_RUNNER=1; shift ;;
    --repair)
      if [ "${2:-}" = "CONFIRM_NO_ACTIVE_RUNNER" ]; then
        REPAIR_ARGS=(--repair CONFIRM_NO_ACTIVE_RUNNER)
        shift 2
      else
        echo "Usage: bash install.sh [--no-launchd|--build-only] [--browser|--no-app] [--force-runner] [--repair CONFIRM_NO_ACTIVE_RUNNER]" >&2
        exit 64
      fi
      ;;
    -h|--help)
      echo "Usage: bash install.sh [--no-launchd|--build-only] [--browser|--no-app] [--force-runner] [--repair CONFIRM_NO_ACTIVE_RUNNER]"
      exit 0
      ;;
    *)
      echo "Usage: bash install.sh [--no-launchd|--build-only] [--browser|--no-app] [--force-runner] [--repair CONFIRM_NO_ACTIVE_RUNNER]" >&2
      exit 64
      ;;
  esac
done

# ── 1. 平台与依赖检查 ──────────────────────────────────────────
LINUX_FOREGROUND=0
if [ "$NO_LAUNCHD" = 0 ] && [ "$(uname)" = Linux ]; then
  NO_LAUNCHD=1
  LINUX_FOREGROUND=1
elif [ "$NO_LAUNCHD" = 0 ] && [ "$(uname)" != "Darwin" ]; then
  msg "❌ LaunchAgent installation requires macOS (pass --no-launchd / --build-only for build+init only)" \
      "❌ 常驻服务安装目前仅支持 macOS（仅构建与初始化可传 --no-launchd / --build-only）" >&2
  exit 1
fi

if [ "$BUNDLED" = 0 ] && ! command -v git >/dev/null 2>&1; then
  msg "❌ Git is required (macOS: xcode-select --install)" "❌ 需要 git（macOS 可运行 xcode-select --install）" >&2
  exit 1
fi

[ -d "$HOME/.bun/bin" ] && case ":$PATH:" in *":$HOME/.bun/bin:"*) ;; *) export PATH="$HOME/.bun/bin:$PATH" ;; esac
if ! command -v bun >/dev/null 2>&1; then
  if [ "${OWNWARD_AUTO_INSTALL_BUN:-1}" != 0 ] && command -v curl >/dev/null 2>&1; then
    msg "· Bun not found; installing via https://bun.sh/install ..." "· 未检测到 bun，正在自动安装（https://bun.sh/install）…"
    curl -fsSL https://bun.sh/install | bash
    export PATH="$HOME/.bun/bin:$PATH"
  fi
  command -v bun >/dev/null 2>&1 || {
    msg "❌ Bun is required: curl -fsSL https://bun.sh/install | bash" "❌ 需要 bun：curl -fsSL https://bun.sh/install | bash" >&2
    exit 1
  }
fi

# 同步探测常见 CLI 目录（与 src/config/cli-probe.ts 一致）
PATH="$(ownward_build_launchd_path):$PATH"
if [ "$BUNDLED" = 1 ]; then PATH="$(pwd)/bin:$PATH"; fi
export PATH

command -v agy >/dev/null 2>&1 || command -v claude >/dev/null 2>&1 || command -v codex >/dev/null 2>&1 || command -v codebuddy >/dev/null 2>&1 || {
  msg "⚠ None of agy / claude / codex was found. The daemon will start, but AI execution requires at least one CLI." \
      "⚠ 未检测到 agy / claude / codex 任一 CLI——daemon 可正常启动，但执行 AI 任务前请至少安装其一。"
}

# ── 1b. 若本机已安装 V4 LaunchAgent，保护源码目录并继承拆分数据/覆盖层配置 ──
DAEMON_LABEL="${OWNWARD_DAEMON_LABEL:-ai.ownward.v4.daemon}"
RUNNER_LABEL="${OWNWARD_RUNNER_LABEL:-ai.ownward.v4.runner}"
AGENT_DIR="$HOME/Library/LaunchAgents"
if [ "$NO_LAUNCHD" = 0 ]; then
  EXISTING_PLIST="$AGENT_DIR/${DAEMON_LABEL}.plist"
  [ -f "$EXISTING_PLIST" ] || EXISTING_PLIST="$AGENT_DIR/${RUNNER_LABEL}.plist"
  if [ -f "$EXISTING_PLIST" ]; then
    EXISTING_SOURCE="$(ownward_plist_env "$EXISTING_PLIST" OWNWARD_SOURCE_ROOT bun)"
    [ -n "$EXISTING_SOURCE" ] || EXISTING_SOURCE="$(ownward_plist_workdir "$EXISTING_PLIST" bun)"
    if [ -n "$EXISTING_SOURCE" ] && [ "${OWNWARD_ALLOW_SWITCH_SOURCE:-0}" != 1 ]; then
      if [ "$(ownward_realpath "$(pwd)")" != "$(ownward_realpath "$EXISTING_SOURCE")" ]; then
        msg "❌ ${DAEMON_LABEL} is already installed from ${EXISTING_SOURCE}. Run bash install.sh from that checkout (or set OWNWARD_ALLOW_SWITCH_SOURCE=1 to move it)." \
            "❌ ${DAEMON_LABEL} 已绑定在 ${EXISTING_SOURCE}；请在该生产目录运行 bash install.sh（确认要切换源码目录请显式设置 OWNWARD_ALLOW_SWITCH_SOURCE=1）。" >&2
        exit 64
      fi
    fi
    ownward_inherit_v4_env "$AGENT_DIR/${DAEMON_LABEL}.plist" "$(pwd)" bun
    ownward_inherit_v4_env "$AGENT_DIR/${RUNNER_LABEL}.plist" "$(pwd)" bun
  fi
fi

# ── 2. 安装 npm 依赖并构建前端产物（防首装 503） ───────────────
if [ "$BUNDLED" = 1 ]; then
  test -x bin/bun
  test -f web/dist/index.html
  test -f node_modules/croner/package.json
else
  msg "· Installing dependencies (bun install)..." "· 安装依赖（bun install）…"
  bun install
  msg "· Building web workbench (bun run build:web)..." "· 构建 Web 工作台（bun run build:web）…"
  bun run build:web
fi

# ── 3. 初始化运行时目录与本机配置 ─────────────────────────────
DATA_ROOT="${OWNWARD_DATA_ROOT:-$(pwd)/data}"
CONFIG_ROOT="${OWNWARD_CONFIG_ROOT:-$(pwd)}"
mkdir -p "$HOME/.ownward/skills" "$HOME/.ownward/plugins" "$DATA_ROOT/logs" "$DATA_ROOT/secrets" prompts
chmod 700 "$DATA_ROOT" "$DATA_ROOT/logs" "$DATA_ROOT/secrets"

if [ "$BUNDLED" = 1 ] || [ "$(ownward_realpath "$CONFIG_ROOT")" = "$(ownward_realpath "$(pwd)")" ]; then
  mkdir -p "$CONFIG_ROOT/prompts"
  if [ ! -f "$CONFIG_ROOT/config.json" ]; then
    VAULT_ROOT="~/Documents/ownward-vault"
    if [ "$BUNDLED" = 1 ]; then VAULT_ROOT="~/.ownward/vault"; fi
    if [ -t 0 ]; then
      read -r -p "$(msg "Vault directory for work logs and notes (press Enter for ${VAULT_ROOT})" "vault 目录（工作日志与笔记落盘处，回车用默认 ${VAULT_ROOT}）"): " V || true
      [ -n "${V:-}" ] && VAULT_ROOT="$V"
    fi
    OWNWARD_INSTALL_CONFIG="$CONFIG_ROOT/config.json" OWNWARD_BUNDLED="$BUNDLED" VAULT_ROOT="$VAULT_ROOT" bun -e '
      const cfg = { vault: { root: process.env.VAULT_ROOT || "~/Documents/ownward-vault" } };
      if (process.env.OWNWARD_BUNDLED === "1") Object.assign(cfg, { architecture: { allowedRoots: [] } });
      await Bun.write(process.env.OWNWARD_INSTALL_CONFIG, JSON.stringify(cfg, null, 2) + "\n");
    '
    msg "✅ Created config.json (local overrides, never committed; see config.default.json for every option)" "✅ config.json 已生成（本机覆盖层，永不进 git；全部可配项见 config.default.json）"
  else
    msg "· config.json already exists; skipping config generation" "· config.json 已存在，跳过配置生成"
  fi
  bun scripts/config-bootstrap.ts "$CONFIG_ROOT/config.json" "$(pwd)" >/dev/null
  if [ ! -f "$CONFIG_ROOT/prompts/owner.md" ]; then
    NAME_LINE="$(OWNWARD_INSTALL_CONFIG="$CONFIG_ROOT/config.json" bun -e '
      const name = (await Bun.file(process.env.OWNWARD_INSTALL_CONFIG).json()).owner?.name;
      if (typeof name === "string") process.stdout.write(name);
    ' 2>/dev/null || true)"
    if [ -t 0 ] && [ -z "$NAME_LINE" ]; then
      read -r -p "$(msg "Name for your owner profile (optional)" "个人画像里的称呼（可留空）"): " NAME_LINE || true
    fi
    cat > "$CONFIG_ROOT/prompts/owner.md" <<EOF
# Owner 画像（个人，不进 git）

- 称呼：${NAME_LINE:-（未填写）}
- 这段会前置注入所有后台决策（triage/heartbeat/日报/routine 草稿）的 system prompt。
- 照 prompts/owner.example.md 的结构补充角色、重要/不重要的事、文风——写得越准，通知分级越像你自己判断的。
EOF
    msg "✅ Created prompts/owner.md (fill in your profile following prompts/owner.example.md)" "✅ prompts/owner.md 已生成（按 owner.example.md 补充画像）"
  fi
else
  msg "· Using existing external config root: $CONFIG_ROOT" "· 沿用已有外部配置目录：$CONFIG_ROOT"
fi

# ── 4. 安装 CLI 软链 ──────────────────────────────────────────
CLI_DIR="$HOME/.local/bin"
mkdir -p "$CLI_DIR"
for CLI_NAME in own; do
  CLI_TARGET="$(pwd)/bin/$CLI_NAME"
  if [ "$BUNDLED" = 1 ]; then CLI_TARGET="$HOME/.ownward/desktop/current/bin/$CLI_NAME"; fi
  CLI_LINK="$CLI_DIR/$CLI_NAME"
  if [ ! -e "$CLI_LINK" ] && [ ! -L "$CLI_LINK" ]; then
    ln -s "$CLI_TARGET" "$CLI_LINK"
    msg "✅ Installed command: $CLI_LINK" "✅ 已安装命令：${CLI_LINK}"
  elif [ -L "$CLI_LINK" ] && [ "$(readlink "$CLI_LINK")" = "$CLI_TARGET" ]; then
    msg "· Command already installed: $CLI_LINK" "· 命令已存在：${CLI_LINK}"
  else
    msg "⚠ Left an existing command in place: $CLI_LINK (you can still run bin/$CLI_NAME directly)" "⚠ 未覆盖已有命令：${CLI_LINK}（仍可直接使用 bin/${CLI_NAME}）"
  fi
done

if [ "$NO_LAUNCHD" = 1 ]; then
  if [ "$LINUX_FOREGROUND" = 1 ]; then
    PORT="$(bun -e 'import {cfg} from "./src/util.ts"; console.log(cfg.dashboard?.port || 4517)')"
    URL="http://127.0.0.1:$PORT"
    msg "Linux foreground mode: start bun src/runner/entry.ts and bun run daemon, then open $URL." \
        "Linux 前台模式：分别启动 bun src/runner/entry.ts 和 bun run daemon，然后打开 $URL。"
    if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && [ -z "${SSH_CONNECTION:-}${SSH_TTY:-}" ] && command -v xdg-open >/dev/null && curl -fsS --max-time 2 "$URL/api/state" >/dev/null 2>&1; then
      xdg-open "$URL" >/dev/null 2>&1 &
    fi
  fi
  echo
  msg "✅ Ownward build & initialization completed (--no-launchd; LaunchAgents skipped)." \
      "✅ Ownward 构建与本机初始化完成（--no-launchd，未变更 LaunchAgents）。"
  exit 0
fi

# ── 5. 按需安装/升级独立 Runner，再安装/重启 daemon ──────────
: "${OWNWARD_OBSERVATION_SEC:=3}"
export OWNWARD_OBSERVATION_SEC
RUNNER_BUILD_IDENTITY="$(OWNWARD_CONFIG_ROOT="$CONFIG_ROOT" bun src/runner/build-identity.ts "$(pwd)")"
DAEMON_BUILD_IDENTITY="$(OWNWARD_CONFIG_ROOT="$CONFIG_ROOT" bun src/runner/build-identity.ts --daemon "$(pwd)")"
RUNNER_NEEDS_INSTALL=1
if [ "${#REPAIR_ARGS[@]}" -eq 0 ] && [ "$FORCE_RUNNER" = 0 ] && [ "${OWNWARD_FORCE_RUNNER_RESTART:-0}" != 1 ]; then
  RUNNER_PLIST="$AGENT_DIR/${RUNNER_LABEL}.plist"
  if [ -f "$RUNNER_PLIST" ]; then
    CUR_SRC="$(ownward_realpath "$(pwd)")"
    PLIST_SRC="$(ownward_plist_env "$RUNNER_PLIST" OWNWARD_SOURCE_ROOT bun)"
    [ -n "$PLIST_SRC" ] || PLIST_SRC="$(ownward_plist_workdir "$RUNNER_PLIST" bun)"
    PLIST_DATA="$(ownward_plist_env "$RUNNER_PLIST" OWNWARD_DATA_ROOT bun)"
    PLIST_CFG="$(ownward_plist_env "$RUNNER_PLIST" OWNWARD_CONFIG_ROOT bun)"
    PLIST_V4_OV="$(ownward_plist_env "$RUNNER_PLIST" OWNWARD_V4_OVERLAY bun)"
    PLIST_CFG_OV="$(ownward_plist_env "$RUNNER_PLIST" OWNWARD_CONFIG_OVERLAY bun)"
    if [ "$(ownward_realpath "$PLIST_SRC")" = "$CUR_SRC" ] \
      && [ "$(ownward_realpath "$PLIST_DATA")" = "$(ownward_realpath "$DATA_ROOT")" ] \
      && [ "$(ownward_realpath "$PLIST_CFG")" = "$(ownward_realpath "$CONFIG_ROOT")" ] \
      && [ "$PLIST_V4_OV" = "${OWNWARD_V4_OVERLAY:-}" ] \
      && [ "$PLIST_CFG_OV" = "${OWNWARD_CONFIG_OVERLAY:-}" ]; then
      REQ_PROVS="$(OWNWARD_CONFIG_ROOT="$CONFIG_ROOT" bun -e 'import{cfg}from"./src/util.ts";console.log(Object.entries(cfg.providers??{}).filter(([,v])=>v?.enabled!==false).map(([id])=>id==="claude-code"?"claude":id).filter(id=>id==="claude"||id==="codex").join(" "))' 2>/dev/null || printf 'claude codex')"
      HEALTH_ARGS=(--expected-build "$RUNNER_BUILD_IDENTITY")
      for p in $REQ_PROVS; do HEALTH_ARGS+=(--required-provider "$p"); done
      if RUNNER_HEALTH_JSON="$(OWNWARD_DATA_ROOT="$DATA_ROOT" bun src/runner/health.ts "${HEALTH_ARGS[@]}" 2>/dev/null)" \
        && bun -e 'const x=JSON.parse(process.argv[1]);process.exit(x.ok===true&&x.draining===false?0:1)' "$RUNNER_HEALTH_JSON" 2>/dev/null; then
        RUNNER_NEEDS_INSTALL=0
      fi
    fi
  fi
fi

if [ "$RUNNER_NEEDS_INSTALL" = 1 ]; then
  [ "$BUNDLED" = 0 ] || echo "OWNWARD_STEP 正在启动 Runner…"
  OWNWARD_RUNNER_BUILD_IDENTITY="$RUNNER_BUILD_IDENTITY" bash launchd/install-runner.sh ${REPAIR_ARGS[@]+"${REPAIR_ARGS[@]}"}
else
  msg "⏭ Runner build unchanged (${RUNNER_BUILD_IDENTITY:0:12}); skipping Runner restart (active runs untouched)" \
      "⏭ Runner 构建指纹未变化（${RUNNER_BUILD_IDENTITY:0:12}），跳过 Runner 重启（不中断在跑任务）"
fi
[ "$BUNDLED" = 0 ] || echo "OWNWARD_STEP 正在启动工作台服务…"
OWNWARD_BUILD_IDENTITY="$DAEMON_BUILD_IDENTITY" OWNWARD_RUNNER_BUILD_IDENTITY="$RUNNER_BUILD_IDENTITY" bash launchd/install.sh

echo
msg "🚀 Ownward is installed. The workbench service is ready." "🚀 装好了。工作台服务已就绪"
msg "   CLI: own status" "   CLI：own status"
msg "   If your shell can't find own, add ~/.local/bin to your PATH" "   若 shell 找不到 own，请把 ~/.local/bin 加入 PATH"
msg "   Lark / Gmail / GitHub / stock sources are off by default; see AGENTS.md to enable them" "   飞书 / Gmail / GitHub / 股票默认关闭，开启方法见 AGENTS.md"


# Only a local Aqua login can present an application. SSH users can open the
# printed address themselves (or forward the configured port).
if [ "$UI" != none ]; then
  PORT="$(bun -e 'import {cfg} from "./src/util.ts"; console.log(cfg.dashboard?.port || 4517)')"
  URL="http://127.0.0.1:$PORT"
  if [ -z "${SSH_CONNECTION:-}${SSH_TTY:-}" ] && [ "$(stat -f %Su /dev/console)" = "$(id -un)" ]; then
    if [ "$UI" = app ]; then
      MACOS_BUILD_IDENTITY="$(bun src/runner/build-identity.ts --macos "$(pwd)" 2>/dev/null || true)"
      MACOS_STAMP="$DATA_ROOT/macos-app.build-identity"
      INSTALLED_MACOS_IDENTITY="$(cat "$MACOS_STAMP" 2>/dev/null || true)"
      if [ "${OWNWARD_FORCE_MACOS_BUILD:-0}" != 1 ] && [ -n "$MACOS_BUILD_IDENTITY" ] && [ "$INSTALLED_MACOS_IDENTITY" = "$MACOS_BUILD_IDENTITY" ] && [ -d "$HOME/Applications/Ownward.app" ]; then
        msg "⏭ Ownward.app unchanged (${MACOS_BUILD_IDENTITY:0:12}); skipping macOS client rebuild" \
            "⏭ Ownward.app 源码未变化（${MACOS_BUILD_IDENTITY:0:12}），跳过 macOS 客户端重编"
      else
        bash clients/macos/build.sh --install --url "$URL"
        [ -z "$MACOS_BUILD_IDENTITY" ] || { printf '%s\n' "$MACOS_BUILD_IDENTITY" > "$MACOS_STAMP"; chmod 600 "$MACOS_STAMP" 2>/dev/null || true; }
      fi
    else
      open "$URL"
    fi
  else
    msg "Open $URL to continue." "打开 $URL 继续。"
  fi
fi
