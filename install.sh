#!/bin/bash
# Ownward V4 一键安装：检查/安装依赖 → 构建 Web 工作台 → 生成本机配置与数据目录 → 安装常驻 Runner + daemon。
# 幂等：重复执行不会覆盖已有的 config.json / prompts/owner.md。
set -euo pipefail
cd "$(dirname "$0")"
. launchd/lib-msg.sh

REPAIR_ARGS=()
NO_LAUNCHD=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --build-only|--no-launchd)
      NO_LAUNCHD=1
      shift
      ;;
    --repair)
      if [ "${2:-}" = "CONFIRM_NO_ACTIVE_RUNNER" ]; then
        REPAIR_ARGS=(--repair CONFIRM_NO_ACTIVE_RUNNER)
        shift 2
      else
        echo "Usage: bash install.sh [--no-launchd|--build-only] [--repair CONFIRM_NO_ACTIVE_RUNNER]" >&2
        exit 64
      fi
      ;;
    -h|--help)
      echo "Usage: bash install.sh [--no-launchd|--build-only] [--repair CONFIRM_NO_ACTIVE_RUNNER]"
      exit 0
      ;;
    *)
      echo "Usage: bash install.sh [--no-launchd|--build-only] [--repair CONFIRM_NO_ACTIVE_RUNNER]" >&2
      exit 64
      ;;
  esac
done

# ── 1. 平台与依赖检查 ──────────────────────────────────────────
if [ "$NO_LAUNCHD" = 0 ] && [ "$(uname)" != "Darwin" ]; then
  msg "❌ LaunchAgent installation requires macOS (pass --no-launchd / --build-only for build+init only)" \
      "❌ 常驻服务安装目前仅支持 macOS（仅构建与初始化可传 --no-launchd / --build-only）" >&2
  exit 1
fi

command -v git >/dev/null 2>&1 || {
  msg "❌ Git is required (macOS: xcode-select --install)" "❌ 需要 git（macOS 可运行 xcode-select --install）" >&2
  exit 1
}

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
msg "· Installing dependencies (bun install)..." "· 安装依赖（bun install）…"
bun install
msg "· Building web workbench (bun run build:web)..." "· 构建 Web 工作台（bun run build:web）…"
bun run build:web

# ── 3. 初始化运行时目录与本机配置 ─────────────────────────────
DATA_ROOT="${OWNWARD_DATA_ROOT:-$(pwd)/data}"
CONFIG_ROOT="${OWNWARD_CONFIG_ROOT:-$(pwd)}"
mkdir -p "$HOME/.ownward/skills" "$HOME/.ownward/plugins" "$DATA_ROOT/logs" "$DATA_ROOT/secrets" prompts
chmod 700 "$DATA_ROOT" "$DATA_ROOT/logs" "$DATA_ROOT/secrets"

if [ "$(ownward_realpath "$CONFIG_ROOT")" = "$(ownward_realpath "$(pwd)")" ]; then
  if [ ! -f config.json ]; then
    OWNER_NAME=""
    VAULT_ROOT="~/Documents/ownward-vault"
    if [ -t 0 ]; then
      read -r -p "$(msg "What should Ownward call you? (used in notifications and drafts; optional)" "你的称呼（通知/文档草稿里怎么称呼你，可留空）"): " OWNER_NAME || true
      read -r -p "$(msg "Vault directory for work logs and notes (press Enter for ${VAULT_ROOT})" "vault 目录（工作日志与笔记落盘处，回车用默认 ${VAULT_ROOT}）"): " V || true
      [ -n "${V:-}" ] && VAULT_ROOT="$V"
    fi
    OWNER_NAME="$OWNER_NAME" VAULT_ROOT="$VAULT_ROOT" bun -e '
      const cfg = { owner: { name: process.env.OWNER_NAME || "" }, vault: { root: process.env.VAULT_ROOT || "~/Documents/ownward-vault" } };
      await Bun.write("config.json", JSON.stringify(cfg, null, 2) + "\n");
    '
    msg "✅ Created config.json (local overrides, never committed; see config.default.json for every option)" "✅ config.json 已生成（本机覆盖层，永不进 git；全部可配项见 config.default.json）"
  else
    msg "· config.json already exists; skipping config generation" "· config.json 已存在，跳过配置生成"
  fi
  bun scripts/config-bootstrap.ts "$(pwd)/config.json" "$(pwd)" >/dev/null
  if [ ! -f prompts/owner.md ]; then
    NAME_LINE="$(grep -o '"name": *"[^"]*"' "$CONFIG_ROOT/config.json" 2>/dev/null | head -1 | sed 's/.*: *"\(.*\)"/\1/' || true)"
    cat > prompts/owner.md <<EOF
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
  echo
  msg "✅ Ownward build & initialization completed (--no-launchd; LaunchAgents skipped)." \
      "✅ Ownward 构建与本机初始化完成（--no-launchd，未变更 LaunchAgents）。"
  exit 0
fi

# ── 5. 先安装/升级独立 Runner，再安装/重启 daemon ─────────────
: "${OWNWARD_OBSERVATION_SEC:=3}"
export OWNWARD_OBSERVATION_SEC
bash launchd/install-runner.sh ${REPAIR_ARGS[@]+"${REPAIR_ARGS[@]}"}
bash launchd/install.sh

echo
msg "🚀 Ownward is installed. Web workbench: http://127.0.0.1:4517" "🚀 装好了。Web 工作台：http://127.0.0.1:4517"
msg "   CLI: own status" "   CLI：own status"
msg "   If your shell can't find own, add ~/.local/bin to your PATH" "   若 shell 找不到 own，请把 ~/.local/bin 加入 PATH"
msg "   Lark / Gmail / GitHub / stock sources are off by default; see AGENTS.md to enable them" "   飞书 / Gmail / GitHub / 股票默认关闭，开启方法见 AGENTS.md"
