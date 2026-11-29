// 三态审批的记忆与审计层：把「批准/拒绝」升级为「本次 / 总是批准 / 拒绝」。
// 「总是批准」按「操作类型 + 对象」记忆成规则（会话级或全局），命中的请求直接放行，
// 不再打断长任务；每一次决策（自动/人工/超时）都写审计流，可回溯、可撤销。
// 规则存 data/approval-rules.json，审计存 data/approval-audit.jsonl。
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { DATA, cfg, ensureDir, log } from "./util.ts";
import { splitShell } from "./verify-commands.ts";

export type RuleScope = "session" | "global";
export type RuleKind = "bash" | "tool";
/** 审批卡上的「记住」：本任务（session）/ 2 小时内（window）/ 总是（global）。
 *  window 不是新的 scope：落盘仍是 scope=global + expiresAt，匹配、列表、撤销都走同一套——
 *  所以 Runner 协议（只认 session / global）不用跟着改，window 在 Kernel 这层就消化掉了。 */
export type RememberChoice = RuleScope | "window";
export const APPROVAL_WINDOW_MS = 2 * 60 * 60 * 1000;
/** 外部输入（HTTP body、手机端）里的 remember：只认这三个值，其余一律当「只批本次」，不猜 */
export function normalizeRemember(v: unknown): RememberChoice | null {
  return v === "session" || v === "global" || v === "window" ? v : null;
}

export interface ApprovalRule {
  id: string;              // 唯一 id（时间戳 + 随机）
  scope: RuleScope;        // session=仅本会话 / global=全局
  sessionId?: string;      // scope=session 时归属的任务/会话 id
  kind: RuleKind;          // bash（命令）/ tool（工具名）
  pattern: string;         // 归纳出的匹配键：bash 取命令首词/子命令，tool 取工具名
  createdAt: string;
  expiresAt?: string;      // 有它 = 时间窗规则（「2 小时内」），过了就不再命中、不再列出
  /** 在哪件事里批的（DESIGN.md §9.6：每条记住的授权带它在哪件事里批的）。W6 之前记的规则没有——设置页把它们算作「旧规则」 */
  taskId?: string;
  decisionId?: string;
}
/** 记规则时顺带记的来源 */
export type RuleOrigin = { taskId: string; decisionId: string };
/** 规则还在生效：没有 expiresAt 的永久有效 */
export function ruleAlive(r: ApprovalRule, now = Date.now()): boolean {
  return !r.expiresAt || Date.parse(r.expiresAt) > now;
}
/**
 * 纯函数：把一次「记住」并进规则表，顺手清掉过期的。同 scope + sessionId + kind + pattern 已有就复用：
 * 永久的不会被「2 小时内」降级；时间窗遇到时间窗 = 顺延到更晚的那个；时间窗遇到「总是」= 升级成永久。
 */
export function mergeRule(list: ApprovalRule[], args: { choice: RememberChoice; sessionId?: string; kind: RuleKind; pattern: string; from?: RuleOrigin }, now = Date.now()):
  { list: ApprovalRule[]; rule: ApprovalRule; changed: boolean } {
  const scope: RuleScope = args.choice === "session" ? "session" : "global";
  const expiresAt = args.choice === "window" ? new Date(now + APPROVAL_WINDOW_MS).toISOString() : undefined;
  const live = list.filter((r) => ruleAlive(r, now));
  const pruned = live.length !== list.length;
  const exist = live.find((r) => r.scope === scope && r.kind === args.kind && r.pattern === args.pattern
    && (scope === "global" || r.sessionId === args.sessionId));
  if (exist) {
    // 旧规则（没记来源）再被同样的「记住」命中一次：补上这次的来源，设置页就不再把它算作「旧规则」
    const gained = !!args.from && !exist.taskId;
    if (gained) { exist.taskId = args.from!.taskId; exist.decisionId = args.from!.decisionId; }
    if (!exist.expiresAt) return { list: live, rule: exist, changed: pruned || gained };
    if (!expiresAt) delete exist.expiresAt;
    else if (Date.parse(expiresAt) > Date.parse(exist.expiresAt)) exist.expiresAt = expiresAt;
    return { list: live, rule: exist, changed: true };
  }
  const rule: ApprovalRule = {
    id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    scope, sessionId: scope === "session" ? args.sessionId : undefined,
    kind: args.kind, pattern: args.pattern, createdAt: new Date(now).toISOString(),
    ...(expiresAt ? { expiresAt } : {}),
    ...(args.from ? { taskId: args.from.taskId, decisionId: args.from.decisionId } : {}),
  };
  return { list: [...live, rule], rule, changed: true };
}

// 决策审计条目：谁在什么时候对哪个请求做了什么决定
export interface DecisionAudit {
  at: string;
  taskId: string;
  requestId?: string;
  toolName: string;
  pattern: string;
  kind: RuleKind;
  decision: "auto-allow" | "allow" | "deny" | "timeout" | "revoke";   // revoke = 设置页批量撤销规则（revokeRules），不是对某条请求的作答
  by: "rule" | "user" | "system" | "policy";   // policy = 审批策略自动作答（approval-policy.ts）
  ruleScope?: RuleScope;   // 命中/新建规则时的作用域
  ruleId?: string;         // 命中/新建的规则 id（系统页按它数命中次数；老审计没有，按 kind+pattern+scope 退化）
  decisionId?: string;     // kernel/approval 的 Decision id（`${taskId}:${requestId}`）
  via?: "web" | "lark" | "mobile" | "api";
  note?: string;           // remember-ignored（策略本来就放行的调用不记规则）/ turn-ended 之类的旁注
  detail?: string;         // 命令摘要等
}

const RULES_FILE = join(DATA, "approval-rules.json");
const AUDIT_FILE = join(DATA, "approval-audit.jsonl");

// 跨段的高危组合：curl … | sh 天然跨管道，按整条命令判
const CURL_SH = /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/;
// 高危模式：按 splitShell 切出的**每一段**判（段文本保留引号内容，bash -c '…rm -rf…' 也认得出）。
// 顺序敏感——更危险/更具体的在前（force-push 必须先于普通 push 命中，否则会被归并成同一条自动批准规则，
// 「总是批准 git push」就会顺带放行 force-push；codex review 查出的问题）。
// 2026-11 评审实测漏网：rm -v -rf / rm --recursive、git push -uf / +refspec、kill -TERM、dd of=/dev/、git clean -fdx、find -delete
const OPT_END = "(?=\\s|$|['\"])";
// daemon 自己的接口（评审第 2 条）：一条「总是允许 curl」不能顺带放行 curl 127.0.0.1:4517/api/decisions/…
const SELF_PORT = Number(cfg.dashboard?.port) || 4517;
const SELF_API = new RegExp(`(?:127\\.0\\.0\\.1|localhost|\\[::1\\]|0\\.0\\.0\\.0)\\s*:\\s*(?:${[...new Set([SELF_PORT, 4517])].join("|")})(?!\\d)`, "i");
const RISKY_KEYS: { re: RegExp; key: string }[] = [
  { re: SELF_API, key: "ownward api" },
  { re: CURL_SH, key: "curl | sh" },
  // git push 允许中间夹 -C <dir>/其它 flag；force-push 单独成规则：--force*、组合短选项（-f / -uf / -fu）、+refspec
  { re: new RegExp(`\\bgit\\b[^\\n]*\\bpush\\b[^\\n]*(?:\\s--force[\\w-]*${OPT_END}|\\s-[a-zA-Z]*f[a-zA-Z]*${OPT_END}|\\s['"]?\\+[^\\s'"])`), key: "git push --force" },
  { re: /\bgit\b[^\n]*\breset\b[^\n]*--hard\b/, key: "git reset --hard" },
  { re: new RegExp(`\\bgit\\b[^\\n]*\\bclean\\b[^\\n]*(?:\\s-[a-zA-Z]*f[a-zA-Z]*${OPT_END}|\\s--force${OPT_END})`), key: "git clean -f" },
  { re: /\bgit\b[^\n]*\bpush\b/, key: "git push" },
  { re: /\bsudo\b/, key: "sudo" },
  // rm 按词判：任一参数是含 r/R/f/F 的短选项或 --recursive / --force（rm -v -rf x、rm --recursive --force x）
  { re: new RegExp(`(?:^|[\\s;&|(\`'"])rm(?:\\s+\\S+)*?\\s+(?:-[a-zA-Z]*[rRfF][a-zA-Z]*|--recursive|--force)${OPT_END}`), key: "rm -rf" },
  { re: new RegExp(`\\bchmod\\b(?:\\s+\\S+)*?\\s+(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)${OPT_END}`), key: "chmod -R" },
  { re: new RegExp(`\\bchown\\b(?:\\s+\\S+)*?\\s+(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)${OPT_END}`), key: "chown -R" },
  { re: /\b(?:pkill|killall)\b/, key: "pkill" },
  { re: /(?:^|[\s;&|(`'"])kill\s+(?:-9|-KILL|-SIGKILL|-s\s+(?:SIG)?KILL)(?=\s|$)/, key: "kill -9" },
  // 其它信号（-TERM / -HUP / 缺省 TERM）照样是杀进程：杀错 daemon / Runner 一样收不回来
  // 后面要跟信号 / pid / %job / $变量：提交信息里的「kill the bug」不算
  { re: /(?:^|[\s;&|(`'"])kill\s+(?:-\S+|\d|%|\$)/, key: "kill" },
  { re: /\bdd\b[^\n]*\bof=\/dev\//, key: "dd of=/dev" },
  { re: /\bfind\b[^\n]*\s-delete\b/, key: "find -delete" },
  { re: /\blaunchctl\b/, key: "launchctl" },
  { re: /\bshutdown\b/, key: "shutdown" },
  { re: /\breboot\b/, key: "reboot" },
  { re: /\bdiskutil\b/, key: "diskutil" },
  { re: /\bmkfs\b/, key: "mkfs" },
];
const RISKY_SET = new Set(RISKY_KEYS.map((k) => k.key));
// 纯导航：本身不执行任何东西，和别的段一起出现时不单独要求规则（cd x && bun test 只看 bun test）
const NAV_ONLY = new Set(["cd", "pushd", "popd"]);

/** 判断某个规则 pattern 是否属于高危指令（如 force push、sudo、rm -rf 等）。 */
export function isRiskyPattern(kind: RuleKind, pattern: string): boolean {
  return kind === "bash" && RISKY_SET.has(pattern);
}

/** 高危命令：「记住」只许本任务（session）。2 小时 / 总是 = 一条规则替以后所有会话放行 rm -rf、force-push 这种
 *  点错一次就收不回来的操作（生产规则表里真出现过全局「总是允许」rm -rf / pkill / launchctl）。
 *  普通 git push 不在里面：推哪个分支由审批策略判，规则顶不掉策略的「问人」。 */
export const HIGH_RISK_PATTERNS: ReadonlySet<string> = new Set([
  "ownward api", "curl | sh", "git push --force", "git reset --hard", "git clean -f", "sudo", "rm -rf", "chmod -R", "chown -R", "pkill", "kill -9", "kill",
  "dd of=/dev", "find -delete", "launchctl", "shutdown", "reboot", "diskutil", "mkfs",
]);
export function isHighRiskPattern(kind: RuleKind, pattern: string): boolean { return kind === "bash" && HIGH_RISK_PATTERNS.has(pattern); }
/** 高危命令档位（config `approval.highRisk`）：session = 只许记到本任务（缺省）；always-ask = 每次都问，连本任务也不能记。
 *  只有这两档——不认识的值一律按 session，永远不存在比 session 更宽的高危档位（AGENTS.md 红线） */
export type HighRiskMode = "session" | "always-ask";
export function highRiskMode(c: { approval?: { highRisk?: unknown } } = cfg): HighRiskMode { return c?.approval?.highRisk === "always-ask" ? "always-ask" : "session"; }
/** 这次调用的「记住」能放到多宽：none = 不能记（提问 / 认不出规则键 / always-ask 档的高危）；session = 高危只许本任务；any = 三档都行 */
export function rememberLimit(toolName: string, input: any, mode: HighRiskMode = highRiskMode()): "none" | "session" | "any" {
  // 复合命令取各段里最严的：ls && rm -rf x 只能记到本任务（always-ask 档下干脆不能记）
  const keys = patternsFor(toolName, input);
  return !keys ? "none" : keys.some((k) => isHighRiskPattern(k.kind, k.pattern)) ? (mode === "always-ask" ? "none" : "session") : "any";
}

// 首词带子命令的工具（git/npm 等）：记忆到「二级命令」粒度更贴合「操作类型+对象」
const MULTI_WORD = new Set([
  "git", "npm", "pnpm", "yarn", "bun", "docker", "kubectl",
  "brew", "cargo", "go", "make", "systemctl", "launchctl",
]);

// 规则表的内存副本按文件指纹失效：`own approvals clear` 在另一个进程里改了文件，daemon 不能拿旧副本再写回去。
// 按文件分开缓存：Kernel 侧按自己的数据根读写（生产里就是 DATA），测试的临时数据根不碰运行环境的规则表
const caches = new Map<string, { list: ApprovalRule[]; sig: string }>();
const fileSig = (file: string): string => { try { const st = statSync(file); return `${st.size}:${st.mtimeMs}`; } catch { return "missing"; } };
/** 某个数据根的规则表路径（logDecision 的 dataRoot 同一个约定） */
export const rulesFileFor = (dataRoot = DATA): string => dataRoot === DATA ? RULES_FILE : join(dataRoot, "approval-rules.json");

function load(file = RULES_FILE): ApprovalRule[] {
  const sig = fileSig(file), c = caches.get(file);
  if (c && c.sig === sig) return c.list;
  let list: ApprovalRule[] = [];
  try { const raw = JSON.parse(readFileSync(file, "utf8")); list = Array.isArray(raw) ? raw : []; } catch { list = []; }
  caches.set(file, { list, sig });
  return list;
}

function save(list: ApprovalRule[], file = RULES_FILE) {
  ensureDir(dirname(file));
  writeFileSync(file, JSON.stringify(list, null, 2));
  caches.set(file, { list, sig: fileSig(file) });
}

// 命令首词前面可能出现、但本身不是「命令」的东西
const CONTROL_PREFIX = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "(", "time"]);
const CONTROL_HEADER = new Set(["for", "select", "case"]);     // 整段是循环 / 分支头（for x in a b），不含命令
const CONTROL_CLOSE = new Set(["fi", "done", "esac", "}", ")", "in"]);
// 包装词：真正的命令在它们后面（各自吃掉自己的选项）
const WRAPPERS: Record<string, { argFlags?: string[] }> = {
  env: { argFlags: ["-u", "-C", "-S"] }, nohup: {}, command: {}, exec: {}, builtin: {}, nice: { argFlags: ["-n"] },
  caffeinate: {}, stdbuf: {}, timeout: { argFlags: ["-s", "-k", "--signal", "--kill-after"] },
};
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
// splitShell 会吃掉 `)`（子 shell 收尾），所以 `kw() {` 到这里是 `kw( {`
const FUNC_DEF = /^(?:function\s+[\w.:-]+|[\w.:-]+\s*\(\s*\)?\s*(?:\{|$))/;

function shellWords(seg: string): string[] { return (seg.match(/'[^']*'|"(?:\\.|[^"\\])*"|\S+/g) ?? []); }
/** 一段命令（已按 && ; | 切开）里真正的命令首词与后续词；纯赋值 / 控制头 / 只有收尾词的段返回 null */
function commandWords(seg: string): string[] | null {
  let w = shellWords(seg.trim());
  if (w.length && CONTROL_HEADER.has(w[0])) return null;
  for (let guard = 0; guard < 16 && w.length; guard++) {
    const head = w[0];
    if (CONTROL_PREFIX.has(head) || CONTROL_CLOSE.has(head)) { w = w.slice(1); continue; }
    if (head.startsWith("(") || head.startsWith("{")) { const rest = head.replace(/^[({]+/, ""); w = rest ? [rest, ...w.slice(1)] : w.slice(1); continue; }
    if (ASSIGN.test(head)) { w = w.slice(1); continue; }
    const wrap = WRAPPERS[head];
    if (wrap) {
      let i = 1;
      while (i < w.length && (w[i].startsWith("-") || ASSIGN.test(w[i]) || (head === "timeout" && /^\d/.test(w[i])))) { i += wrap.argFlags?.includes(w[i]) ? 2 : 1; }
      w = w.slice(i); continue;
    }
    break;
  }
  return w.length ? w : null;
}

/** 一段命令的规则键：高危正则优先，否则真正的命令首词（子命令工具取二级词）。
 *  "skip" = 这一段没有命令（纯赋值 / 控制头 / 收尾词）；null = 归纳不出（函数定义） */
function segmentKey(text: string): { kind: RuleKind; pattern: string } | "skip" | null {
  if (FUNC_DEF.test(text.replace(/^[({]\s*/, ""))) return null;   // 函数定义：函数名不是命令，函数体是什么也说不清
  const words = commandWords(text)?.map((x) => x.replace(/^['"]|['"]$/g, ""));
  if (!words) return "skip";
  const first = words[0];
  if (!first || /^[;&|<>]/.test(first)) return "skip";
  for (const { re, key } of RISKY_KEYS) if (re.test(text)) return { kind: "bash", pattern: key };
  if (MULTI_WORD.has(first)) {
    // git -C <dir> status / git -c k=v log：跳过全局选项再取子命令
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) i += first === "git" && (words[i] === "-C" || words[i] === "-c") ? 2 : 1;
    if (words[i]) return { kind: "bash", pattern: `${first} ${words[i]}` };
  }
  return { kind: "bash", pattern: first };
}

/** 复合命令的全部规则键（splitShell 切出的每一段各一个，去重）。返回 null = 有一段归纳不出 / 一段命令都没有——
 *  这种命令既不能记规则，也不许拿规则放行。自动放行必须**每一段**都命中规则（matchRule）：
 *  以前只看第一段，`ls && python3 -c …` 被一条「总是允许 ls」放了过去。 */
export function patternsFor(toolName: string, input: any): { kind: RuleKind; pattern: string }[] | null {
  if (toolName !== "Bash") return toolName ? [{ kind: "tool", pattern: toolName }] : null;
  const cmd = String(input?.command || "").trim();
  if (!cmd) return null;
  const keys: { kind: RuleKind; pattern: string }[] = [];
  const add = (k: { kind: RuleKind; pattern: string }) => { if (!keys.some((x) => x.pattern === k.pattern)) keys.push(k); };
  if (CURL_SH.test(cmd)) add({ kind: "bash", pattern: "curl | sh" });
  for (const seg of splitShell(cmd)) {
    if (!seg.text) continue;
    const k = segmentKey(seg.text);
    if (k === null) return null;
    if (k !== "skip") add(k);
  }
  const real = keys.filter((k) => !NAV_ONLY.has(k.pattern));
  const out = real.length ? real : keys;
  return out.length ? out : null;
}

/** 从工具名 + 入参归纳出代表这条调用的 { kind, pattern }：复合命令取最危险的那一段（高危键优先），否则第一段。
 *  只用于展示 / 审计 / 单键场景；放行看 patternsFor 的全部段。
 *  返回 null = 归纳不出能记的规则键（空命令、纯赋值、函数定义、只有控制结构）——不生成规则，也不拿它去匹配。
 *  2026-11：生产规则表里有 `B=https://…;`、`for`、`kw()` 这种把变量赋值 / 控制词 / 函数名当首词记下的垃圾，就是这里以前只取第一个空白分隔词。 */
export function patternFor(toolName: string, input: any): { kind: RuleKind; pattern: string } | null {
  const keys = patternsFor(toolName, input);
  if (!keys) return null;
  for (const { key } of RISKY_KEYS) { const hit = keys.find((k) => k.pattern === key); if (hit) return hit; }
  return keys[0];
}
/** 审计用的规则键：归纳不出来的也要有个字面量（审计行的 pattern 是必填） */
export function auditKey(toolName: string, input: any): { kind: RuleKind; pattern: string } {
  return patternFor(toolName, input) ?? { kind: toolName === "Bash" ? "bash" : "tool", pattern: "(不可记忆)" };
}

/** 命中自动批准规则？（scope=global 全局命中；scope=session 需 sessionId 匹配）。复合命令每一段的键都得命中，
 *  任一段没命中 / 算不出键都不放行；返回代表键（patternFor）那条规则。
 *  高危命令的全局 / 时间窗规则不再生效（只认本任务的）：那是旧代码允许记下的，新规则已经记不出来了；
 *  approval.highRisk = always-ask 时高危连本任务规则也不认 */
export function matchRule(sessionId: string, toolName: string, input: any, rulesFile = RULES_FILE, mode: HighRiskMode = highRiskMode()): ApprovalRule | null {
  const keys = patternsFor(toolName, input);
  if (!keys) return null;
  const rules = load(rulesFile);
  const find = ({ kind, pattern }: { kind: RuleKind; pattern: string }): ApprovalRule | null => {
    const highRisk = isHighRiskPattern(kind, pattern);
    // always-ask：高危每次都问，切档之前记下的本任务规则也不再放行
    if (highRisk && mode === "always-ask") return null;
    for (const r of rules) {
      if (r.kind !== kind || r.pattern !== pattern || !ruleAlive(r)) continue;
      if (r.scope === "global" && !highRisk) return r;
      if (r.scope === "session" && r.sessionId === sessionId) return r;
    }
    return null;
  };
  const hits = keys.map(find);
  if (hits.some((h) => !h)) return null;
  const primary = patternFor(toolName, input)!;
  return hits[keys.findIndex((k) => k.pattern === primary.pattern)] ?? hits[0];
}

/** 记住一条自动批准规则（本任务 / 2 小时内 / 总是），合并语义见 mergeRule */
export function rememberRule(choice: RememberChoice, sessionId: string | undefined, kind: RuleKind, pattern: string, rulesFile = RULES_FILE, from?: RuleOrigin): ApprovalRule {
  const r = mergeRule(load(rulesFile), { choice, sessionId, kind, pattern, ...(from ? { from } : {}) });
  if (r.changed) save(r.list, rulesFile); else caches.set(rulesFile, { list: r.list, sig: fileSig(rulesFile) });
  log(`approval rule remembered: [${choice}] ${kind}:${pattern}${r.rule.sessionId ? ` @${r.rule.sessionId}` : ""}${r.rule.expiresAt ? ` until ${r.rule.expiresAt}` : ""}`);
  return r.rule;
}
/** 复合命令「记住」= 每一段的键各记一条（放行要求每段都命中，只记一段等于没记）。返回代表键那条 */
export function rememberRules(choice: RememberChoice, sessionId: string | undefined, keys: readonly { kind: RuleKind; pattern: string }[], primary: { kind: RuleKind; pattern: string }, rulesFile = RULES_FILE, from?: RuleOrigin): ApprovalRule {
  let out: ApprovalRule | null = null;
  for (const k of keys) { const r = rememberRule(choice, sessionId, k.kind, k.pattern, rulesFile, from); if (k.pattern === primary.pattern && k.kind === primary.kind) out = r; }
  return out ?? rememberRule(choice, sessionId, primary.kind, primary.pattern, rulesFile, from);
}
/** 旧入口：按 scope 记永久规则（= rememberRule 的 session / global） */
export function addRule(args: { scope: RuleScope; sessionId?: string; kind: RuleKind; pattern: string }): ApprovalRule {
  return rememberRule(args.scope, args.sessionId, args.kind, args.pattern);
}

/** 列出全部规则（新→旧） */
export function listRules(): ApprovalRule[] {
  return [...load()].filter((r) => ruleAlive(r)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** 撤销一条规则；返回是否命中 */
export function revokeRule(id: string): boolean {
  const list = load();
  const next = list.filter((r) => r.id !== id);
  if (next.length === list.length) return false;
  save(next);
  log(`approval rule revoked: ${id}`);
  return true;
}

/** 设置 → 审批「导出旧规则并清空」/「全部撤销」：一次读改写（先备份整张表，再过滤、落盘），一条审计写清撤了几条、备份在哪。
 *  返回真撤掉的条数（不存在 / 已撤的 id 不算）与备份路径；一条都没撤到就不动文件 */
export function revokeRules(ids: readonly string[], via: DecisionAudit["via"] = "web", rulesFile = RULES_FILE, now = new Date()): { revoked: number; backup: string | null } {
  const want = new Set(ids);
  const list = load(rulesFile);
  const next = list.filter((r) => !want.has(r.id));
  const revoked = list.length - next.length;
  if (!revoked) return { revoked: 0, backup: null };
  const backup = join(dirname(rulesFile), `approval-rules.backup-${now.toISOString().replace(/[:.]/g, "-")}.json`);
  ensureDir(dirname(rulesFile));
  if (existsSync(rulesFile)) copyFileSync(rulesFile, backup);
  save(next, rulesFile);
  logDecision({ taskId: "-", toolName: "approvals", kind: "tool", pattern: "(batch-revoke)", decision: "revoke", by: "user", via, note: `rules-revoked:${revoked}`, detail: `备份 ${backup}；${list.filter((r) => want.has(r.id)).map((r) => `${r.scope}:${r.kind}:${r.pattern}`).join(", ").slice(0, 400)}` }, dirname(rulesFile));
  log(`approval rules revoked: ${revoked} 条（${via}），备份 ${backup}`);
  return { revoked, backup };
}

/** 系统页的「命中次数」：数审计里 by=rule 的自动放行。新审计带 ruleId 精确对上；老审计没有，按 kind + pattern + 作用域对 */
// 审计里 by=rule 的那些行，按文件指纹（size + mtime）缓存：系统页每次打开都要数，审计只追加、会越长越大（评审第 18 条）
const ruleAuditCache = new Map<string, { sig: string; entries: DecisionAudit[] }>();
export let ruleAuditReads = 0;   // 测试用：真读了几次文件
function ruleAuditEntries(auditFile: string): DecisionAudit[] | null {
  const sig = fileSig(auditFile);
  if (sig === "missing") { ruleAuditCache.delete(auditFile); return null; }
  const hit = ruleAuditCache.get(auditFile);
  if (hit && hit.sig === sig) return hit.entries;
  let text = "";
  try { text = readFileSync(auditFile, "utf8"); } catch { return null; }
  ruleAuditReads++;
  const entries: DecisionAudit[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"by":"rule"')) continue;
    let e: DecisionAudit; try { e = JSON.parse(line); } catch { continue; }
    if (e.by === "rule") entries.push(e);
  }
  ruleAuditCache.set(auditFile, { sig, entries });
  return entries;
}
export function ruleHitCounts(rules: readonly ApprovalRule[], auditFile = AUDIT_FILE): Map<string, number> {
  const out = new Map<string, number>(rules.map((r) => [r.id, 0]));
  const entries = ruleAuditEntries(auditFile);
  if (!entries) return out;
  const byKey = new Map<string, ApprovalRule[]>();
  for (const r of rules) { const k = `${r.kind}\0${r.pattern}\0${r.scope}`; byKey.set(k, [...(byKey.get(k) ?? []), r]); }
  for (const e of entries) {
    if (e.ruleId && out.has(e.ruleId)) { out.set(e.ruleId, out.get(e.ruleId)! + 1); continue; }
    const cands = byKey.get(`${e.kind}\0${e.pattern}\0${e.ruleScope ?? "global"}`) ?? [];
    // 同一个键可能有多条（本任务规则各任务一条）：本任务规则按 sessionId 对，全局的取第一条
    const hit = cands.find((r) => r.scope === "global" || r.sessionId === e.taskId);
    if (hit) out.set(hit.id, out.get(hit.id)! + 1);
  }
  return out;
}

/** `own approvals export`：规则表原样拷到 vault 的 ownward/approval-rules-<日期>.json，返回写到哪了 */
export function exportRules(vaultOwnwardDir: string, date = new Date().toISOString().slice(0, 10), rulesFile = RULES_FILE): string {
  if (!existsSync(rulesFile)) throw new Error(`规则表不存在：${rulesFile}`);
  const target = join(vaultOwnwardDir, `approval-rules-${date}.json`);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(rulesFile, target);
  return target;
}
/** `own approvals clear --yes`：先备份（data/approval-rules.backup-<时间>.json）再清空，返回备份路径与清掉的条数 */
export function clearRules(rulesFile = RULES_FILE, now = new Date()): { backup: string | null; cleared: number } {
  if (!existsSync(rulesFile)) return { backup: null, cleared: 0 };
  let cleared = 0;
  try { const raw = JSON.parse(readFileSync(rulesFile, "utf8")); cleared = Array.isArray(raw) ? raw.length : 0; } catch { /* 坏文件照样备份后清空 */ }
  const backup = join(dirname(rulesFile), `approval-rules.backup-${now.toISOString().replace(/[:.]/g, "-")}.json`);
  copyFileSync(rulesFile, backup);
  writeFileSync(rulesFile, "[]\n");
  caches.set(rulesFile, { list: [], sig: fileSig(rulesFile) });
  log(`approval rules cleared: ${cleared} 条，备份 ${backup}`);
  return { backup, cleared };
}

/** 追加一条决策审计（jsonl 追加写，失败不阻塞主流程）。dataRoot：Kernel 侧按自己的数据根写（生产里就是 DATA），测试不落进运行环境 */
export function logDecision(entry: Omit<DecisionAudit, "at">, dataRoot = DATA) {
  try {
    ensureDir(dataRoot);
    appendFileSync(dataRoot === DATA ? AUDIT_FILE : join(dataRoot, "approval-audit.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
  } catch { /* 审计写不进不影响审批本身 */ }
}
