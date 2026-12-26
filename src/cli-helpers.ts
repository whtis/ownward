// Ownward CLI 共享纯函数：参数解析、本地 daemon HTTP 客户端、帮助文本与展示格式化。
import type { AssistantMsg } from "./assistant.ts";
import type { DevMsg } from "./kernel/sessions/types.ts";
import type { ShiftSchedule } from "./shift/types.ts";

export interface ArgSpec {
  valueFlags?: readonly string[];
  boolFlags?: readonly string[];
  /** 短旗标映射，如 { "-n": "--lines", "-f": "--follow", "-h": "--help" } */
  aliases?: Readonly<Record<string, string>>;
}

export interface ParsedArgs {
  flags: Set<string>;
  values: Map<string, string>;
  positionals: string[];
  unknownFlags: string[];
}

export function parseCliArgs(argv: readonly string[], spec: ArgSpec = {}): ParsedArgs {
  const valueSet = new Set(spec.valueFlags ?? []);
  const boolSet = new Set(spec.boolFlags ?? []);
  const aliases = spec.aliases ?? {};
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const positionals: string[] = [];
  const unknownFlags: string[] = [];

  const canonical = (raw: string): string => aliases[raw] ?? raw;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      for (let j = i + 1; j < argv.length; j++) positionals.push(argv[j]!);
      break;
    }
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    if (eqIdx > 0) {
      const rawKey = token.slice(0, eqIdx);
      const val = token.slice(eqIdx + 1);
      const key = canonical(rawKey);
      if (valueSet.has(key)) {
        values.set(key, val);
        flags.add(key);
      } else if (boolSet.has(key)) {
        if (val === "false" || val === "0") flags.delete(key);
        else flags.add(key);
      } else {
        unknownFlags.push(rawKey);
      }
      continue;
    }
    const key = canonical(token);
    if (valueSet.has(key)) {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`参数 ${token} 缺少取值`);
      }
      values.set(key, next);
      flags.add(key);
      i++;
      continue;
    }
    if (boolSet.has(key)) {
      flags.add(key);
      continue;
    }
    unknownFlags.push(token);
  }

  return { flags, values, positionals, unknownFlags };
}

export function wantsHelp(argv: readonly string[]): boolean {
  return argv.some((a) => a === "--help" || a === "-h");
}

export function resolveDaemonBaseUrl(defaultPort = 4517, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.OWNWARD_URL || "").trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  const port = Number.isFinite(defaultPort) && defaultPort > 0 ? defaultPort : 4517;
  return `http://127.0.0.1:${port}`;
}

export class DaemonRequestError extends Error {
  constructor(
    message: string,
    readonly code: "DAEMON_UNREACHABLE" | "DAEMON_HTTP_ERROR",
    readonly status?: number,
    readonly payload?: unknown,
  ) {
    super(message);
  }
}

export async function daemonFetchJson<T = any>(
  path: string,
  opts: {
    method?: "GET" | "POST" | "PATCH" | "DELETE";
    body?: unknown;
    timeoutMs?: number;
    baseUrl?: string;
    port?: number;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<T> {
  const baseUrl = opts.baseUrl ?? resolveDaemonBaseUrl(opts.port);
  const url = `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  let res: Response;
  try {
    res = await fetchFn(url, {
      method,
      headers: opts.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new DaemonRequestError(
      `无法连接 Ownward daemon（${baseUrl}）：${reason}。请确认服务已启动，或运行 own status / own doctor 检查。`,
      "DAEMON_UNREACHABLE",
    );
  }

  const text = await res.text();
  let data: any = null;
  if (text.trim()) {
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  }
  if (!res.ok) {
    const detail = data?.msg || data?.error?.message || data?.error || text.slice(0, 200) || `HTTP ${res.status}`;
    throw new DaemonRequestError(String(detail), "DAEMON_HTTP_ERROR", res.status, data);
  }
  return data as T;
}

export function formatRunnerProviders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    } else if (item && typeof item === "object") {
      const id = typeof (item as any).id === "string" ? (item as any).id.trim() : "";
      if (!id) continue;
      const state = typeof (item as any).state === "string" ? (item as any).state.trim() : "";
      out.push(state && state !== "ready" ? `${id}:${state}` : id);
    }
  }
  return out;
}

export function formatShiftSchedule(schedule: ShiftSchedule): string {
  switch (schedule.kind) {
    case "cron":
      return `cron "${schedule.expr}"${schedule.tz ? ` (${schedule.tz})` : ""}`;
    case "at":
      return `at ${schedule.at}`;
    case "dates": {
      const head = schedule.dates.slice(0, 3).join(",");
      const more = schedule.dates.length > 3 ? ` (+${schedule.dates.length - 3})` : "";
      return `dates ${head}${more}${schedule.tz ? ` (${schedule.tz})` : ""}`;
    }
    case "every": {
      const ms = schedule.everyMs;
      if (ms % 86_400_000 === 0) return `every ${ms / 86_400_000}d`;
      if (ms % 3_600_000 === 0) return `every ${ms / 3_600_000}h`;
      if (ms % 60_000 === 0) return `every ${ms / 60_000}m`;
      return `every ${Math.max(1, Math.round(ms / 1000))}s`;
    }
  }
}

export function clipSingleLine(text: string | undefined, maxLen = 80): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function formatDurationCompact(startedAt: string, endedAt?: string, nowMs = Date.now()): string {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "-";
  const endMs = endedAt ? Date.parse(endedAt) : nowMs;
  const mins = Math.max(0, Math.round((endMs - startMs) / 60_000));
  return endedAt ? `${mins}m` : `${mins}m~`;
}

export interface AssistantPollOutcome {
  settled: boolean;
  orphan: boolean;
  hasError: boolean;
  replies: AssistantMsg[];
}

/** 根据 GET /api/assistant 快照判断指定 userMsgId 是否已有最终落定结果。 */
export function extractAssistantOutcome(
  state: { messages?: AssistantMsg[]; busy?: string[]; orphans?: string[] },
  userMsgId: string,
): AssistantPollOutcome {
  const messages = Array.isArray(state.messages) ? state.messages : [];
  const busy = Array.isArray(state.busy) ? state.busy : [];
  const orphans = Array.isArray(state.orphans) ? state.orphans : [];
  const replies = messages.filter((m) => m.role === "assistant" && m.replyTo === userMsgId);
  const isBusy = busy.includes(userMsgId);
  const isOrphan = !isBusy && orphans.includes(userMsgId) && replies.length === 0;
  const settled = !isBusy && (replies.length > 0 || isOrphan);
  const hasError = isOrphan || (replies.length > 0 && replies.every((r) => r.error === true));
  return { settled, orphan: isOrphan, hasError, replies };
}

export interface TaskMessageDigest {
  role: DevMsg["role"];
  ts: string;
  name?: string;
  text: string;
}

export function summarizeTaskMessages(
  messages: readonly DevMsg[] | undefined,
  opts: { includeAll?: boolean; limit?: number; maxChars?: number } = {},
): TaskMessageDigest[] {
  if (!Array.isArray(messages) || !messages.length) return [];
  const includeAll = opts.includeAll === true;
  const limit = Math.max(1, opts.limit ?? 8);
  const maxChars = Math.max(40, opts.maxChars ?? 600);
  const filtered = messages.filter((m) => {
    if (!m || !String(m.text ?? "").trim()) return false;
    return includeAll ? true : (m.role === "user" || m.role === "assistant");
  });
  return filtered.slice(-limit).map((m) => {
    const raw = String(m.text ?? "").trim();
    const text = raw.length > maxChars ? `${raw.slice(0, maxChars - 1)}…` : raw;
    return {
      role: m.role,
      ts: m.ts || "",
      ...(m.name ? { name: m.name } : {}),
      text,
    };
  });
}

const COMMAND_HELP: Record<string, string> = {
  status: [
    "用法: own status [--json]",
    "查看 daemon 运行状态、Runner 健康状态、当前生效引擎、在跑任务数与事件队列积压。",
  ].join("\n"),
  doctor: [
    "用法: own doctor [--json]",
    "执行本机综合只读诊断：daemon 探活、Runner socket 健康、CLI 探测（claude/agy/codex/codebuddy/pi）、当前引擎、连接器、插件与 vault 检查。",
  ].join("\n"),
  logs: [
    "用法: own logs [-n <行数>] [-f|--follow] [--runner]",
    "查看 Ownward 日志（默认 daemon 最近 40 行）。",
    "示例:",
    "  own logs -n 100",
    "  own logs --runner -f",
  ].join("\n"),
  ask: [
    '用法: own ask "<一句话>" [--wait] [--timeout <秒>] [--thread <id>] [--engine <引擎>] [--model <模型>] [--effort <深度>] [--json]',
    "向运行中的 Ownward 主助手发送消息（走本地 daemon /api/assistant/send）；不传正文或传 - 时支持从标准输入读取。",
    "示例:",
    '  own ask "帮我查一下今天有没有挂起的任务" --wait',
    '  own ask "继续上个话题" --thread <threadId> --engine agy --wait',
  ].join("\n"),
  work: [
    '用法: own work <项目目录> "<任务描述>" [--bg] [--engine <agy|claude|codex|codebuddy|pi>] [--codex] [--model <模型>] [--effort <深度>] [--worktree|--no-worktree] [--branch <名>] [--role <角色id>|--no-role] [--json]',
    "派发新任务（默认在本机终端打开交互会话；加 --bg 走常驻 Runner 后台隔离 worktree）。",
    "示例:",
    '  own work ~/workspace/my-repo "补全单测" --bg --engine agy',
    '  own work . "排查登录超时" --bg --role owner-internal --model opus --effort high',
  ].join("\n"),
  tasks: [
    "用法: own tasks [--running] [--role <角色id>] [--limit <N>] [--json]",
    "列出任务清单（默认最近 20 条）。",
    "示例:",
    "  own tasks --running",
    "  own tasks --role owner-internal --limit 10",
  ].join("\n"),
  task: [
    "用法:",
    "  own task show <id> [--tail <N>] [--all-events] [--json]   查看任务详情、实时状态与最近对话",
    '  own task send <id> "<追问>" [--json]                      向任务发送追问（依赖运行中的 daemon）',
    "  own task stop <id> [--json]                               请求中断任务当前轮次（依赖运行中的 daemon）",
  ].join("\n"),
  done: [
    "用法: own done <taskId> [--no-harvest]",
    "将任务标记为已完成，默认执行过程收割并写入飞行记录。",
  ].join("\n"),
  roles: [
    "用法: own roles [--all] [--scope <work|private>] [--json]",
    "列出当前已配置的 Ownward 角色（--all 包含已归档角色），方便查看 roleId 与绑定目录。",
  ].join("\n"),
  engine: [
    "用法:",
    "  own engine [show] [--json]                                         查看当前全局活跃引擎与本机 CLI 探测结果",
    "  own engine set <agy|claude|codex|codebuddy|pi|auto> [--model <m>] [--effort <e>] [--json]",
    "  own engine reset [--json]                                          恢复自动探测（等价 set auto）",
    "修改 config.json 后由 daemon 文件监听自动热重载生效（无需重启）。",
  ].join("\n"),
  shift: [
    "用法:",
    "  own shift list [--json]                  列出全部 Shift 定时排班",
    "  own shift run <id> [--json]              立即手动触发一次指定 Shift",
    "  own shift history <id> [--limit <N>] [--json]  查看最近运行记录",
    "  own shift enable <id> [--json]           启用指定 Shift",
    "  own shift disable <id> [--json]          停用指定 Shift",
  ].join("\n"),
  shares: [
    "用法:",
    "  own shares list [--all] [--json]",
    "  own shares publish <路径> [--title <t>] [--visibility <passcode|link|private>] [--expire <天>] [--passcode <码>] [--entry <文件>] [--summary <摘要>] [--slug <名>] [--json]",
    "  own shares update <token> <路径> [--title <t>] [--note <说明>] [--entry <文件>] [--json]",
    "  own shares rollback <token> <revision>",
    "  own shares visibility <token> <private|passcode|link>",
    "  own shares expire <token> <天数|YYYY-MM-DD|permanent>",
    "  own shares reset-code <token>",
    "  own shares delete <token>",
    "（支持 share / shares 别名；publish 也支持 create 别名）",
  ].join("\n"),
  "git-hygiene": [
    "用法: own git-hygiene [--json] [--notify] [--force]",
    "扫描本机工作区仓库脏改动、未推送提交、陈旧分支/stash 及残留 worktree。",
  ].join("\n"),
  worktrees: [
    "用法:",
    "  own worktrees                                              列出全部 worktree 与磁盘占用",
    "  own worktrees clean [name...] [--force] [--include-unmerged] [--keep-branch]",
  ].join("\n"),
  skills: [
    "用法: own skills <list | sync <name> | unlink <name>>",
    "管理 ~/.ownward/skills 与 claude / codex / agents 目录的跨引擎软链同步。",
  ].join("\n"),
  plugins: [
    "用法: own plugins <list | link <dir> [--id <id>] [--replace] | unlink <id> [--force] | enable <id> | disable <id> | monitors-now>",
    "管理远程 MCP OAuth 连接器状态与本地标准插件（~/.ownward/plugins；支持 plugin / plugins 别名）。",
  ].join("\n"),
  memory: [
    "用法:",
    "  own memory briefing [--days <N>] [--json]                  查看近期记忆自动处理简报与记录",
    "  own memory triage [--scope work|private|all] [--dry-run] [--json]  按分级规则幂等批处理存量待确认候选",
    "  own memory undo <id> [--scope work|private] [--restore] [--json]   撤销指定自动处理记录",
    "  own memory sync-curators [--dry-run] [--json]              同步 work/private 整理员 Shift 提示词",
  ].join("\n"),
  stage: [
    "用法:",
    "  own stage [--ref <分支>] [--reset] [--ship] [--keep-staging] [--with <id,...>] [--skip-verify] [--no-wait]",
    "  own stage status | stop | promote [--keep-staging] [--no-wait] [--repair CONFIRM_NO_ACTIVE_RUNNER]",
    "  own stage verify-dev [--ref-label <标签>] [--with <id,...>] [--skip-verify] [--no-wait]",
  ].join("\n"),
  approvals: [
    "用法: own approvals <export | clear --yes>",
    "导出或清空自动批准规则表（data/approval-rules.json）。注：运行中待确认审批仅限工作台 / 移动端 / 飞书人工处置。",
  ].join("\n"),
  "runner-compact": [
    "用法: own runner-compact [--dry-run] [--delete-orphans] [--no-shard] [--no-legacy-index] [--retention-days <N>] [--json]",
    "整理 Runner 热事件归档、payload 分片、孤儿文件与历史废弃索引。",
  ].join("\n"),
  "test-notify": [
    "用法: own test-notify [测试文案]",
    "发送一条飞书测试通知，校验飞书通知通道是否连通。",
  ].join("\n"),
  "triage-now": [
    "用法: own triage-now",
    "立即对事件队列执行一次 LLM 分流决策与通知/归档。",
  ].join("\n"),
  "heartbeat-now": [
    "用法: own heartbeat-now",
    "立即执行一次心跳巡检（受配置开关、静默时段与熔断状态约束）。",
  ].join("\n"),
};

const HELP_ALIASES: Record<string, string> = {
  role: "roles",
  shifts: "shift",
  share: "shares",
  plugin: "plugins",
};

export function formatHelp(topic?: string): string {
  if (topic) {
    const key = HELP_ALIASES[topic] ?? topic;
    const hit = COMMAND_HELP[key];
    if (hit) return `Ownward V4 · ${key}\n${hit}`;
  }
  return [
    "Ownward V4 CLI (own)",
    "",
    "状态与诊断:",
    "  status [--json]                     查看 daemon / Runner / 生效引擎 / 在跑任务 / 队列",
    "  doctor [--json]                     全面只读诊断（服务、CLI、连接器、插件、vault）",
    "  logs [-n <行>] [-f] [--runner]      查看或跟踪 daemon / Runner 日志",
    "  test-notify [text]                  发送飞书测试通知",
    "  triage-now | heartbeat-now          手动触发一次事件分流 / 心跳巡检",
    "",
    "对话、任务与引擎:",
    '  ask "<内容>" [--wait] [...]         给主助手发消息（可选等待回复）',
    '  work <目录> "<任务>" [--bg] [...]   派发任务（支持 --engine / --model / --effort / --role）',
    "  tasks [--running] [--role <id>]     列出任务",
    "  task <show|send|stop> <id> [...]    查看详情、追问或中断任务",
    "  done <id> [--no-harvest]            标记完成并收割 / 写飞行记录",
    "  roles [--all] [--scope <s >]        列出角色与绑定目录",
    "  engine [show|set <p>|reset]         查看或热切换全局活跃引擎",
    "",
    "排班、分享与工作区:",
    "  shift <list|run|history|enable|disable>  管理 Shift 定时排班",
    "  memory <briefing|triage|undo|sync-curators>  管理记忆分级处理与整理员同步",
    "  shares <list|publish|update|rollback|visibility|expire|reset-code|delete>",
    "  git-hygiene [--json] [--notify] [--force]",
    "  worktrees [clean [name...]]         查看或清理 worktree",
    "",
    "发布、扩展与维护:",
    "  stage [up|status|stop|promote] [--ref <分支>] [--reset] [--ship]",
    "  skills <list|sync <name>|unlink <name>>",
    "  plugins <list|link|unlink|enable|disable|monitors-now>",
    "  approvals <export|clear --yes>",
    "  runner-compact [--dry-run] [--delete-orphans] [...]",
    "",
    "查看子命令详情: own help <命令> 或 own <命令> --help",
  ].join("\n");
}
