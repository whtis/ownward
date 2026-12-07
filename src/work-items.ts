// 「一件事」的服务端投影（V3 P1.2）：工作看板、移动端、飞书读同一份、叫同一个名字。
//
// 以前看板在浏览器里把 /api/dev/recent + /api/assistant + /api/gh/prs 三份数据拼成卡（旧 web/board.js 的 boardItems），
// 生产里撞出四个问题：① 同一任务两个名字（看板用人的原话，会话列表用模型起的英文 title）；② 角色会话里人连问了几件事，
// 卡上标题是第一问、结论是最后一答，对不上；③「看过」只在浏览器 localStorage，手机看不到；④ 三份数据各自轮询。
// 现在：判列 / 判节点 / 判结论原样从 board.js 搬过来成纯函数（projectWorkItems，语义不改，用例表在 src/work-items.test.ts），
// 标题规则只在 workItemTitle 一处定义（会话列表的 askTitle 也用它），「看过」落 data/work-items.json，
// 变化通过 SSE `work` 推整份（节流 1s）。
//
// 线程：只有角色主会话按人的每一问切成 thread 卡（splitThreads），只有最后一条线程跟着会话状态走，更早的一律「有结论」；
// V3 之前就有的主会话（startedAt 早于 work-items.json 的 since）不上看板。
// 派出去的任务不切：人在里面追问 / 纠正多少轮都是同一件事，一张卡，标题留派发原话、结论取最后一问的答复（2026-11-06 用户定）。
import { existsSync, mkdirSync, readFileSync, statSync } from "fs";
import { dirname, join } from "path";
import { writeFileAtomic } from "./fs-durable.ts";
import { DATA, log } from "./util.ts";
import { clipSmart, firstClauseOf, LATIN_MAX } from "./headline-clip.ts";
import { isRoomsLabEnabled, labsSignature } from "./labs.ts";
import { splitEnvelopes } from "./role-context.ts";

export const WORK_DAYS = 3;
const DAY = 86_400_000;
/** 「需要你」的老化（W8 A2，用户拍板的口径）：失败 / 状态待确认 没看过、且 24h 内有动静才算需要你；更早的降到「待看」，
 *  仍带 reason（红 ✕ + 危险色原因，DESIGN §1.10「失败不许折没」）和「标记已读」 */
export const FAIL_FRESH_MS = DAY;
/** PR 只有 7 天内有动静（updatedAt）才进「需要你」；更早的折进默认收起的「PR · n」组（column=done、没看过），
 *  「不再提醒」= 对 PR 卡标看过（同 seen 机制，PR 又有新动静会重新冒出来），之后只在「已完成」与「全部」里 */
export const PR_FRESH_MS = 7 * DAY;
/** 一个会话最多读多少条尾部消息（只算 user / assistant）来切线程、找结论 */
export const THREAD_TAIL = 200;

// ---------------- 类型 ----------------
export type WorkColumn = "needs-you" | "running" | "done";
export type WorkNodeState = "pending" | "running" | "done" | "failed" | "waiting" | "skipped";
export interface WorkNode { stage?: string; label: string; state: WorkNodeState; model?: string; n?: number }
/** 卡上能点的动作（web 渲染用；判定和判列是同一处，所以放在投影里） */
export type WorkAct = "open" | "prLink" | "assistant" | "choose" | "seen";
/** 家族（W6 信息规则「归并」）：同一项目、同一句原话（normalizeAsk 后相同）、startedAt 相差 ≤ 24h 的 task 卡归为一族。
 *  族内每张卡都带：ids 按 lastAt 倒序、count = ids.length；latest=true 只标代表条（列优先 needs-you > running > done，再按 lastAt 最新）。
 *  列表只画代表条（标 ×count，展开看各次），columns 三个计数也只数代表条。thread / ask / pr 不归并 */
export interface WorkFamily { key: string; count: number; ids: string[]; latest: boolean }
export interface WorkItem {
  collaboration?: { rootTaskId: string; total: number; running: number; needsAttention: number; reported: number; ownColumn?: WorkColumn; ownFailed?: boolean };
  /** 任务：taskId；线程：`${taskId}#${n}`（n 从 1 起，人在这个会话里的第 n 问）；主助手没派出去的问：`as:${key}`；PR：`pr:${repo}#${num}` */
  id: string;
  kind: "task" | "thread" | "ask" | "pr";
  /** 永远是人的原话：派发原话 > 主助手记录的那一问 > 模型 title；单行、≤ 90 字（workItemTitle） */
  title: string;
  /** 标题行那一句（≤ 24 字，workHeadline）：task 用模型起的 title（有、且不是原话本身）截 24 字，否则原话第一子句；
   *  thread / ask 取那一问的第一子句；pr 取 PR 标题截 24 字。前端拿它当标题、title 当副标题，不自己截原话 */
  headline: string;
  /** 只有归进族的 task 卡带（见 WorkFamily）；没有重复派发的卡不带这个键 */
  family?: WorkFamily;
  /** color：角色表里这个角色的颜色（#rrggbb）；没配 / 不是角色会话就不带，前端按名字哈希兜底 */
  who: { roleId?: string; roleName: string; project: string; color?: string };
  column: WorkColumn;
  /** 为什么在这一列：待批准 / 失败 / 请你 Review …；没有特别原因是 "" */
  reason: string;
  /** 等你批准 / 答复的项数（runnerState.pending 的计数） */
  pending: number;
  /** 留给 P1.1 的 Decision：这张卡在等哪几个决定。这一版不填 */
  decisionIds?: string[];
  nodes: WorkNode[];
  /** 一句结论：角色带回的结论优先；人自己说的最后一句不当结论 */
  conclusion: string;
  lastAt: number;
  startedAt?: string;
  links: { sessionId: string; threadIndex?: number; prUrl?: string; url?: string };
  seen: boolean;
  fresh: boolean;
  acts: WorkAct[];
  /** 失败 / 状态待确认 / 主助手没办成，且没看过（W8 评审 H1）：前端三端按这个字段画 ✕ + 危险色原因，不再拿 reason 文案猜 */
  failed?: true;
  /** 从「需要你」降下来的（W8 A2）：failure = 失败超过 24h 没看（done 列、仍 failed）；pr = PR 超过 7 天没动静（done 列，「PR · n」组）。
   *  三端按它分组：failure 留在「待看」但画 ✕，pr 折进 PR 组、不算「有结论 / 待看」 */
  aged?: "failure" | "pr";
  /** 只有 kind: "task"（有 cwd 的任务）带：工作区相对派发时 startHead 的改动（含 agent 已提交的、未跟踪的新文件），
   *  算法同 /api/dev/repo/diff（work-diffstat.ts）。拿不到（目录没了 / 不是 git / git 出错）或还没算出来就不带——不带 ≠ 没改动 */
  diffstat?: { files: number; add: number; del: number };
  /** 真实来源标记：由定时职责（WorkTask.automation / routine）或 V4 Shift 自动发起的任务，供侧栏「手头事项」与「今日·例行回报」精准分流 */
  automated?: true;
  /** 真实来源标记：来自 TIS.ME（主助手事卡）的事项（主助手事卡本身、由主助手事卡派发或关联跟进的普通事项；排除普通角色直聊、外部接管会话、协作子任务与自动例行任务） */
  fromAssistant?: true;
  /** 站内多角色协作室投影元信息（id = "room:<roomId>" 时携带，旧移动端忽略该可选字段保持兼容） */
  room?: {
    id: string;
    stage: string;
    status: string;
    activeSeat: string | null;
    participantCount: number;
    autoHops: number;
    maxAutoHops: number;
    devTaskId?: string;
  };
}
export interface WorkColumns { "needs-you": number; running: number; done: number }
export interface WorkItemsPayload { items: WorkItem[]; columns: WorkColumns; generatedAt: string }
/** SSE `work` 帧：仍带整份 items；since = 上一帧广播的 generatedAt（连上时的首帧为 null）。
 *  客户端手里那份的 generatedAt 等于 since 才能只合并增量，对不上就整份替换 */
export interface WorkItemsFrame extends WorkItemsPayload { since: string | null }
/** GET /api/work/items?since=<generatedAt>：since 那一刻之后变了 / 新出现的卡 + 消失的 id + 当前三列计数。
 *  reset=true：服务端已经没有 since 那一刻的记录（太久 / daemon 重启过），items 是整份，客户端整份替换、不合并 */
export interface WorkItemsDelta { items: WorkItem[]; removed: string[]; columns: WorkColumns; generatedAt: string; since: string; reset: boolean }

/** 会话里的一条消息（来自会话索引；ord = 它在会话消息列表里的序号，稳定） */
export interface ConvoMsg { ord: number; role: string; text: string; ts: string }
/** 读过消息的会话：asks = 全部 user 消息（未过滤）；msgs = 尾部 ≤ THREAD_TAIL 条 user/assistant 消息 */
/** asksBefore：asks 只是最近一段（conversation 限条数），之前还有几条算「人的一问」——线程编号从它往后数，编号才稳定 */
export interface WorkConvo { asks: ConvoMsg[]; msgs: ConvoMsg[]; asksBefore?: number }
/** 投影的输入：/api/dev/recent 的一行 + 任务原话（WorkTask.task / modelInput / roleId）+ 读过的消息 */
export interface WorkSourceRow {
  id: string; project: string; title: string; roleName?: string; roleId?: string; kind?: string;
  status: string; exitCode?: number | null; uncertain?: boolean;
  runnerState: { pending: { toolName?: string; brief?: string }[]; turn: string };
  startedAt: string; lastAt: number; last: string; userMsgs?: number;
  task?: string; modelInput?: boolean;
  automated?: true;
  fromAssistant?: true;
  nonAssistant?: true;
  convo?: WorkConvo;
}
/** 只用到主助手状态里的这些字段（assistantState() 的子集） */
export interface WorkAssistantMsg {
  id: string; role: string; text: string; ts: string; replyTo?: string; threadId?: string; resolves?: string; divider?: true; error?: boolean; reportFor?: string;
  dispatch?: { taskId: string; mode?: "new" | "follow" };
  ask?: unknown;
  /** ask_user 卡：answer 是 /api/assistant 投影时补的（用户在卡上提交过） */
  askUser?: { id: string; answer?: unknown };
  answers?: { askId: string };
  delivery?: "withdrawn" | "breaker-rejected" | "engine-rejected";
  roleProposal?: Pick<import("./role-proposals.ts").RoleProposalView, "status" | "dispatch" | "taskId">;
  report?: { taskId: string; outcome: string };
}
export interface WorkAssistantState {
  messages: WorkAssistantMsg[];
  busy?: string[];
  orphans?: string[];
  resolvedAsks?: string[];
  archivedThreads?: Record<string, string>;
  breaker?: unknown;
  control?: {
    active?: { messageId: string; waiting?: boolean } | null;
    queued?: { messageId: string }[];
    stalled?: { messageId: string } | null;
  };
}
export interface WorkPr { repo: string; number: number; title: string; author?: string; updatedAt: string; bucket: string; state?: string; ignored?: boolean }
/** since + seen 存 data/work-items.json；dismissed（PR 的「不再提醒」）另存 data/work-pr-dismissed.json——
 *  不复用 seen：seen 按 lastAt 记、会被 markSeen 的 3 天 GC 清掉（PR 的 updatedAt 必然更早，评审 H3），语义也不同：
 *  不再提醒记下当时进「需要你」的理由，只有理由变了（CI 没过 → 有冲突、新的 Review 请求）才重新冒出来；CI 重跑、评论、push 不冒（M5） */
export interface WorkSeenStore { since: number; seen: Record<string, number>; dismissed?: Record<string, PrDismissal> }
export interface PrDismissal { at: number; reason: string }

// ---------------- 小工具（与 旧 web/tasks.js / board.js 同口径） ----------------
export const oneLine = (s: unknown, n = 120) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const firstPara = (t: unknown, n = 160) => oneLine(String(t ?? "").replace(/<\/?(?:analysis|thinking)\b[^>]*>/gi, "").split(/\n\s*\n/)[0].replace(/[#*`>]/g, ""), n);
/** 卡上那句结论：角色带回的结论优先；会话最后一句是人自己说的（「我：…」、/compact）就不当结论 */
export const workSummary = (report: string | undefined, last: string | undefined) =>
  report ? firstPara(report) : /^(我|Me)[：:]/.test(String(last || "")) ? "" : firstPara(last);

/**
 * 一件事的标题——全仓只有这一处定义（看板卡、会话列表 askTitle、移动端、飞书都用它）。
 * 派发原话（WorkTask.task，人在派发框里写的）> 主助手记录的那一问（人对 Ownward 说的那句）> 模型起的 title。
 * modelInput 的任务 t.task 是主助手改写过的指令、不是人的话，跳过它用那一问。单行、≤ 90 字。
 */
const cleanTaskText = (v: unknown) => {
  const env = splitEnvelopes(String(v ?? "").trim());
  if (env.consult || env.wakeup) return "";
  const s = oneLine(env.rest, 90);
  return /^<ownward-[a-z-]+/i.test(s) ? "" : s;
};

export function workItemTitle(task: { task?: string; title?: string; modelInput?: boolean; kind?: string }, ask?: string): string {
  const own = task.modelInput || task.kind === "role-main" ? "" : cleanTaskText(task.task);
  return own || cleanTaskText(ask) || cleanTaskText(task.title);
}

// ---------------- 标题行（headline）与家族（family）：W6 信息规则（web/DESIGN.md 第 10 节） ----------------
export const HEADLINE_MAX = 24;
/** 原话的规范形：去全部空白、全角标点统一成半角（NFKC 管不到的 。、「」『』“”‘’ 另补）、小写。家族归并与「模型 title 是不是原话本身」都按它比 */
export function normalizeAsk(s: unknown): string {
  return String(s ?? "").normalize("NFKC").replace(/\s+/g, "")
    .replace(/[。]/g, ".").replace(/[、]/g, ",").replace(/[「」『』“”]/g, "\"").replace(/[‘’]/g, "'").toLowerCase();
}
const HAS_CJK = /[\u3400-\u9fff\uf900-\ufaff]/u;
/** Latin 为主的标题（ASCII 字母 ≥ 70%）的上限：24 个字母只够三四个词，按词截到 ≤ 40 字符 */
export const HEADLINE_MAX_LATIN = LATIN_MAX;
/** 截到 ≤ n 个字（按码点）：不劈开标识符（audio_record_entity、app/erp/go.mod）、不拆成对的反引号 / 括号，去尾标点；
 *  Latin 为主的标题按词截到 ≤ 40 字符。规则全在 headline-clip.ts（前端列表同一份） */
export function clipHeadline(s: unknown, n = HEADLINE_MAX): string {
  return clipSmart(oneLine(s, 400), n).text;
}
/** 第一子句：在第一个不在括号 / 反引号里的 。！？；，（及句尾或后跟空白的半角 , .）处截断，再截到 ≤ n 字、去掉结尾标点 */
export function firstClause(s: unknown, n = HEADLINE_MAX): string {
  return clipHeadline(firstClauseOf(oneLine(s, 400)), n);
}
/**
 * 卡上那一句标题行（≤ 24 字）——全仓只有这一处定义，title（人的原话）另有 workItemTitle。
 * task：模型起的 title 存在、且不是原话本身（规范化后不相等、也不是原话的截断前缀——/api/dev/recent 没有模型 title 时拿 task 截 80 字顶上）
 *   → 模型 title 截 24 字；否则原话第一子句。thread / ask：那一问的第一子句。pr：PR 标题截 24 字。
 */
export function workHeadline(kind: WorkItem["kind"], title: unknown, modelTitle?: unknown): string {
  if (kind === "pr") return clipHeadline(title);
  if (kind === "task") {
    const modelRaw = oneLine(modelTitle, 400);
    const model = /^<ownward-[a-z-]+/i.test(modelRaw) ? "" : modelRaw;
    const own = normalizeAsk(title), m = normalizeAsk(model);
    const foreign = HAS_CJK.test(oneLine(title, 400)) && !HAS_CJK.test(model);
    if (model && m && m !== own && !foreign && !(own.startsWith(m) && own.length > m.length)) return clipHeadline(model);
  }
  return firstClause(title);
}

/** 家族归并（纯函数）：只看 kind=task 且有 startedAt 的卡；同一项目、同一句原话（normalizeAsk），按 startedAt 升序扫，
 *  离本族第一条超过 24h 就另起一族（锚在第一条，不无限链接）。单独一条不成族（不带 family 键）。
 *  代表条：列优先 needs-you > running > done，同列按 lastAt 最新；ids 按 lastAt 倒序。key 是项目 + 原话 + 族首 startedAt 的哈希，族成员换了 key 不一定变，以 ids 为准 */
export function withFamilies(items: WorkItem[]): WorkItem[] {
  const groups = new Map<string, WorkItem[]>();
  for (const it of items) {
    if (it.kind !== "task" || !it.startedAt || !Number.isFinite(Date.parse(it.startedAt))) continue;
    const g = `${it.who.project}\n${normalizeAsk(it.title)}`;
    const list = groups.get(g);
    if (list) list.push(it); else groups.set(g, [it]);
  }
  const RANK: Record<WorkColumn, number> = { "needs-you": 0, running: 1, done: 2 };
  const fam = new Map<string, WorkFamily>();
  for (const [g, list] of groups) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => Date.parse(a.startedAt!) - Date.parse(b.startedAt!));
    let cluster: WorkItem[] = [];
    const flush = () => {
      if (cluster.length < 2) { cluster = []; return; }
      const byLast = [...cluster].sort((a, b) => b.lastAt - a.lastAt);
      const rep = [...byLast].sort((a, b) => RANK[a.column] - RANK[b.column] || b.lastAt - a.lastAt)[0];
      const key = `fam:${Bun.hash(`${g}\n${cluster[0].startedAt}`).toString(36)}`, ids = byLast.map((x) => x.id);
      for (const x of cluster) fam.set(x.id, { key, count: ids.length, ids, latest: x.id === rep.id });
      cluster = [];
    };
    for (const it of sorted) {
      if (cluster.length && Date.parse(it.startedAt!) - Date.parse(cluster[0].startedAt!) > DAY) flush();
      cluster.push(it);
    }
    flush();
  }
  return fam.size ? items.map((it) => { const f = fam.get(it.id); return f ? { ...it, family: f } : it; }) : items;
}

/** 一条 user 消息算不算「人的一问」：斜杠命令（含 /btw 插话）、看门狗、PR 评论转发这类系统代发的不算。返回清理后的原话或 null */
export function askText(text: unknown): string | null {
  const raw = String(text ?? "").replace(/^📎×\d+\s*/, "").trim();
  if (!raw) return null;
  const env = splitEnvelopes(raw);
  if (env.consult || env.wakeup) return null;
  let t = env.rest.trim();
  if (!t) return null;
  if (/^<ownward-[a-z-]+\b/i.test(t)) return null;
  if (/^\/[A-Za-z][\w:-]*(\s|$)/.test(t)) return null;
  if (t.startsWith("（看门狗）") || t.startsWith("【PR 上你的新评论】")) return null;
  t = t.replace(/^【主会话转达】\s*/, "").trim();   // 主会话转达的是人的话
  return t || null;
}

/** 会话一轮的状态（旧 web/tasks.js sessionState(kind="task", fresh) 的服务端版） */
export function taskState(s: Pick<WorkSourceRow, "runnerState" | "uncertain" | "status" | "exitCode">): { key: string; label: string } | null {
  const pending = s.runnerState?.pending ?? [];
  if (pending.length) return { key: "pending", label: pending.some((p) => p?.toolName === "AskUserQuestion") ? "待答复" : "待批准" };
  if (s.uncertain || (s.status === "exited" && s.exitCode == null)) return { key: "uncertain", label: "状态待确认" };
  const turn = s.runnerState?.turn;
  if (turn === "running" || (turn === undefined && s.status === "running")) return { key: "running", label: "运行中" };
  if (s.status === "exited" && s.exitCode !== 0) return { key: "failed", label: "失败" };
  if (s.status === "done" || (s.status === "exited" && s.exitCode === 0)) return { key: "done", label: "完成" };
  return null;
}

/** 一个任务的节点：「判断 › 办理」 */
export function workNodes(state: { key: string } | null): WorkNode[] {
  const doing: WorkNodeState = state?.key === "running" ? "running" : state?.key === "pending" ? "waiting" : state?.key === "failed" || state?.key === "uncertain" ? "failed" : "done";
  return [
    { label: "判断", state: "done" },
    { label: "办理", state: doing },
  ];
}

/** 从主助手记录里取：任务 id → 那件事首问的原话 / 角色带回的最新结论 */
export function assistantIndex(st: WorkAssistantState | null | undefined): Map<string, { ask?: string; report?: string; outcome?: string }> {
  const task = new Map<string, { ask?: string; report?: string; outcome?: string }>();
  if (!st?.messages?.length) return task;
  for (const g of assistantGroups(st)) {
    for (const m of g.items) {
      if (m.dispatch?.taskId) {
        const x = task.get(m.dispatch.taskId) || {};
        if (g.user && !x.ask) x.ask = g.user.text;
        task.set(m.dispatch.taskId, x);
      }
      if (m.report?.taskId) {
        const x = task.get(m.report.taskId) || {};
        x.report = m.text; x.outcome = m.report.outcome;
        task.set(m.report.taskId, x);
      }
    }
  }
  return task;
}

const ADOPTED_TASK_PREFIX = /^接管(?:会话[：:]|\s)/;

/** 从主助手对话状态提取关联的普通任务 id（含派发/追加与角色建议确认交办） */
export function assistantTaskIds(st: WorkAssistantState | null | undefined): Set<string> {
  const ids = new Set<string>();
  for (const m of st?.messages || []) {
    if (m.dispatch?.taskId) ids.add(m.dispatch.taskId);
    if (m.roleProposal?.taskId) ids.add(m.roleProposal.taskId);
  }
  return ids;
}

export interface AssistantOriginContext {
  assistantTasks: ReadonlySet<string>;
  orgDispatchedTaskIds: ReadonlySet<string>;
  orgRequestIds: ReadonlySet<string>;
}

/** 汇总所有可证明「来自 TIS.ME 主助手事卡」的正向证据（对话线派发/角色建议 + org-main 请求台账 + Topic Master） */
export function buildAssistantOriginContext(input: {
  assistant?: WorkAssistantState | null;
  ledger?: readonly { id: string; mainTaskId: string; taskId?: string; userMsgId?: string; delegationPurpose?: string }[];
  orgTaskIds?: ReadonlySet<string>;
  topicMasterTaskIds?: ReadonlySet<string>;
}): AssistantOriginContext {
  const assistantTasks = assistantTaskIds(input.assistant);
  const orgDispatchedTaskIds = new Set<string>(input.topicMasterTaskIds ?? []);
  const orgRequestIds = new Set<string>();
  const orgIds = input.orgTaskIds ?? new Set<string>();
  for (const r of input.ledger || []) {
    if (r.delegationPurpose) continue;
    if (!orgIds.has(r.mainTaskId) && !r.userMsgId) continue;
    orgRequestIds.add(r.id);
    if (r.taskId) orgDispatchedTaskIds.add(r.taskId);
  }
  return { assistantTasks, orgDispatchedTaskIds, orgRequestIds };
}

/** 单一权威判定：一个后台任务是否属于 TIS.ME 主助手事卡来源（严格排除自动例行、角色直聊、外部接管、分叉与协作子任务） */
export function classifyTaskAssistantOrigin(
  task: {
    id: string;
    kind?: string;
    task?: string;
    mainRequestId?: string;
    delegation?: unknown;
    verticalId?: string;
  },
  opts: {
    automated?: boolean;
    sessionSource?: string;
    sessionFork?: unknown;
  },
  ctx: AssistantOriginContext,
): { fromAssistant: boolean; excluded: boolean } {
  const excluded = Boolean(
    opts.automated
    || task.kind
    || opts.sessionSource === "adopted"
    || opts.sessionFork
    || task.delegation
    || task.verticalId
    || ADOPTED_TASK_PREFIX.test(String(task.task || "").trim()),
  );
  if (excluded) return { fromAssistant: false, excluded: true };
  const fromAssistant = (
    ctx.assistantTasks.has(task.id)
    || ctx.orgDispatchedTaskIds.has(task.id)
    || Boolean(task.mainRequestId && ctx.orgRequestIds.has(task.mainRequestId))
  );
  return { fromAssistant, excluded: false };
}

export function isAssistantSourceRow(
  s: Pick<WorkSourceRow, "id" | "kind" | "automated" | "fromAssistant" | "nonAssistant" | "task">,
  assistantTasks?: ReadonlySet<string>,
): boolean {
  if (s.automated || s.kind || s.nonAssistant) return false;
  if (ADOPTED_TASK_PREFIX.test(String(s.task || "").trim())) return false;
  return s.fromAssistant === true || Boolean(assistantTasks?.has(s.id));
}

export interface WorkAssistantTurn { key: string; user: WorkAssistantMsg | null; items: WorkAssistantMsg[]; lastTs: string }
export interface WorkAssistantGroup { key: string; user: WorkAssistantMsg | null; items: WorkAssistantMsg[]; lastTs: string; turns: WorkAssistantTurn[] }

function groupParents(msgs: readonly WorkAssistantMsg[]) {
  const order = new Map<string, number>(), parent = new Map<string, string>();
  const askOwner = new Map<string, string>(), roleAskOwner = new Map<string, string>(), taskOwner = new Map<string, string>();
  const noteKey = (k: string) => { if (k && !order.has(k)) order.set(k, order.size); };
  const link = (child: string, cand: string | undefined) => {
    if (!child || !cand || child === cand || parent.has(child)) return;
    const ci = order.get(child), pi = order.get(cand);
    if (ci !== undefined && pi !== undefined && pi < ci) parent.set(child, cand);
  };
  for (const m of msgs) {
    if (m.divider) continue;
    const k = m.role === "user" ? m.id : (m.replyTo || m.id);
    noteKey(k);
    if (m.role === "user") {
      if (m.threadId) link(k, m.threadId);
      if (m.answers?.askId) link(k, askOwner.get(m.answers.askId));
    } else {
      if (m.askUser?.id && !askOwner.has(m.askUser.id)) askOwner.set(m.askUser.id, m.threadId || k);
      if (m.ask && !roleAskOwner.has(m.id)) roleAskOwner.set(m.id, m.threadId || k);
      if (m.threadId) link(k, m.threadId);
      if (m.resolves) link(k, roleAskOwner.get(m.resolves));
      if (m.dispatch?.taskId) {
        const prev = taskOwner.get(m.dispatch.taskId);
        if (!prev) taskOwner.set(m.dispatch.taskId, m.threadId || k);
        else if (m.dispatch.mode === "follow") link(k, prev);
      }
    }
  }
  const rootOf = (key: string): string => {
    let cur = key;
    const seen = new Set<string>();
    while (parent.has(cur) && !seen.has(cur)) { seen.add(cur); cur = parent.get(cur)!; }
    return cur;
  };
  return { rootOf };
}

/** 主助手对话按「一件事一块」归并（web/src/assistant/model.ts asThreads 同口径） */
export function assistantGroups(st: WorkAssistantState): WorkAssistantGroup[] {
  const msgs = st.messages || [];
  const { rootOf } = groupParents(msgs);
  const rawTurns = new Map<string, WorkAssistantTurn>();
  for (const m of msgs) {
    if (m.divider) continue;
    const k = m.role === "user" ? m.id : (m.replyTo || m.id);
    let t = rawTurns.get(k);
    if (!t) rawTurns.set(k, (t = { key: k, user: null, items: [], lastTs: m.ts || "" }));
    if (m.role === "user") t.user = m; else t.items.push(m);
    if ((m.ts || "") > t.lastTs) t.lastTs = m.ts;
  }
  const groups = new Map<string, WorkAssistantGroup>();
  for (const t of rawTurns.values()) {
    const root = rootOf(t.key);
    let g = groups.get(root);
    if (!g) groups.set(root, (g = { key: root, user: t.user, items: [], lastTs: t.lastTs, turns: [] }));
    if (!g.user && t.user && t.key === root) g.user = t.user;
    g.turns.push(t);
    g.items.push(...t.items);
    if (t.lastTs > g.lastTs) g.lastTs = t.lastTs;
  }
  return [...groups.values()].sort((a, b) => (a.lastTs < b.lastTs ? -1 : a.lastTs > b.lastTs ? 1 : 0));
}
/** ask_user 卡还在等用户：没在卡上提交、卡之后同一件事（或未归属新话）也没再说过话。web/src/assistant/model.ts askWaiting 同口径 */
export function askWaiting(m: WorkAssistantMsg, msgs: readonly WorkAssistantMsg[]): boolean {
  if (!m.askUser || m.askUser.answer) return false;
  const owner = m.threadId || m.replyTo || "";
  return !msgs.some((u) => u.role === "user" && !u.delivery && (u.ts || "") > (m.ts || "") && (!u.threadId || !owner || u.threadId === owner));
}
/** 这一件事现在什么状态（web/src/assistant/model.ts asThreadState 同口径）：run 在跑 / ask 等你 / done 办完 / bad 出了问题 */
export function assistantGroupState(g: { key: string; items: WorkAssistantMsg[]; turns?: WorkAssistantTurn[] }, st: WorkAssistantState, recent: WorkSourceRow[]): { key: string; label: string } {
  const busy = new Set(st.busy || []), orphans = new Set(st.orphans || []), resolved = new Set(st.resolvedAsks || []);
  const memberIds = g.turns?.length ? g.turns.map((t) => t.key) : [g.key];
  const memberSet = new Set(memberIds);
  const current = st.control?.active;
  if (current?.messageId && memberSet.has(current.messageId)) return current.waiting ? { key: "ask", label: "本轮等待你决定" } : { key: "run", label: "本轮正在处理" };
  if (st.control?.stalled?.messageId && memberSet.has(st.control.stalled.messageId)) return { key: "bad", label: "有一轮卡在等待结果" };
  if (st.control?.queued?.some((entry) => memberSet.has(entry.messageId))) return { key: "run", label: "消息排队中" };
  if (memberIds.some((id) => busy.has(id))) return st.breaker ? { key: "bad", label: "后台 AI 已暂停" } : { key: "run", label: "正在安排" };
  if (memberIds.some((id) => orphans.has(id))) return { key: "bad", label: "没处理完" };
  if (g.items.some((m) => m.ask && !resolved.has(m.id))) return { key: "ask", label: "等你选角色" };
  if (g.items.some((m) => askWaiting(m, st.messages || []))) return { key: "ask", label: "等你回答" };
  const proposals = g.items.flatMap((m) => m.roleProposal ? [m.roleProposal] : []);
  if (proposals.some((p) => p.status === "pending")) return { key: "ask", label: "等你确认角色" };
  const retry = proposals.find((p) => p.status === "retry");
  if (retry) return { key: "ask", label: retry.dispatch ? "等你重试交办" : "等你重试创建" };
  if (proposals.some((p) => p.status === "unknown")) return { key: "bad", label: "派发结果未知" };
  if (proposals.some((p) => p.status === "preparing")) return { key: "run", label: "正在准备角色" };
  const reported = new Set(g.items.map((m) => m.reportFor).filter(Boolean));
  const open = g.items.filter((m) => m.dispatch && !reported.has(m.id));
  for (const m of open) {
    const row = recent.find((s) => s.id === m.dispatch!.taskId);
    if (row && taskState(row)?.key === "pending") return { key: "ask", label: "等你处理" };
  }
  if (open.length) return { key: "run", label: "在跑" };
  const lastSettled = g.turns?.length ? ([...g.turns].reverse().find((t) => t.items.length > 0) ?? g.turns[g.turns.length - 1]) : { items: g.items };
  const turnReports = lastSettled.items.filter((m) => m.report), turnLast = turnReports[turnReports.length - 1];
  if (turnLast) return turnLast.report!.outcome === "done" ? { key: "done", label: "有结论" } : { key: "bad", label: ({ interrupted: "被停掉了", cancelled: "没有下发" } as Record<string, string>)[turnLast.report!.outcome] || "没办成" };
  if (lastSettled.items.some((m) => m.error)) return { key: "bad", label: "出错了" };
  const reports = g.items.filter((m) => m.report), last = reports[reports.length - 1];
  if (last) return last.report!.outcome === "done" ? { key: "done", label: "有结论" } : { key: "bad", label: ({ interrupted: "被停掉了", cancelled: "没有下发" } as Record<string, string>)[last.report!.outcome] || "没办成" };
  if (!g.turns?.length && g.items.some((m) => m.error)) return { key: "bad", label: "出错了" };
  return { key: "done", label: "已回复" };
}

// ---------------- 线程切分 ----------------
export interface ThreadSlice {
  n: number;                // 1 起：人在这个会话里的第 n 问
  ask: string;              // 清理过的原话
  askTs: string;
  fromOrd: number;          // 这一问的 ord（含）
  toOrd?: number;           // 下一问的 ord（不含）；最后一条没有
  msgs: ConvoMsg[];         // 尾部里落在 [fromOrd, toOrd) 的 user / assistant 消息
  last: boolean;
}
/** 会话 → 线程：人的每一问（askText 认的）是一条线程的开头，到下一问为止。
 *  只给尾部里看得到的线程（最后一条永远给）——更早的超出了读消息的预算，而且多半早已过了 3 天窗口 */
export function splitThreads(convo: WorkConvo): ThreadSlice[] {
  const asks = convo.asks.filter((m) => m.role === "user").map((m) => ({ m, text: askText(m.text) })).filter((x): x is { m: ConvoMsg; text: string } => x.text !== null)
    .sort((a, b) => a.m.ord - b.m.ord);
  const out: ThreadSlice[] = [], offset = convo.asksBefore ?? 0;
  asks.forEach((a, i) => {
    const toOrd = asks[i + 1]?.m.ord, last = i === asks.length - 1;
    const msgs = convo.msgs.filter((m) => m.ord >= a.m.ord && (toOrd === undefined || m.ord < toOrd));
    if (!last && !msgs.length) return;
    out.push({ n: offset + i + 1, ask: a.text, askTs: a.m.ts, fromOrd: a.m.ord, ...(toOrd !== undefined ? { toOrd } : {}), msgs, last });
  });
  return out;
}
/** 人的问一共几条（askText 认的） */
export const askCount = (convo: WorkConvo) => (convo.asksBefore ?? 0) + convo.asks.filter((m) => m.role === "user" && askText(m.text) !== null).length;
/** 一条线程里角色的最终答复。斜杠命令之后到下一条 user 消息之间的回复（「已压缩」这类回执）不算；看门狗之后的照样算——角色接着干活了 */
export function threadAnswer(t: ThreadSlice): string {
  let inCmd = false, ans = "";
  for (const m of t.msgs) {
    if (m.role === "user") { inCmd = /^\/[A-Za-z][\w:-]*(\s|$)/.test(m.text.trim()); continue; }
    if (m.role === "assistant" && !inCmd && m.text.trim()) ans = m.text;
  }
  return ans;
}
/** 这一行要不要切线程：只有角色主会话按人的每一问切（V3 之前的不切）。
 *  派出去的任务一律一张卡——人后面追问、纠正、补充都是同一件事的续（2026-11-06 用户定），问过 ≥ 2 次的走 "multi"：标题留派发原话，结论取最新一问的答复 */
export function threadMode(row: WorkSourceRow, since: number): "threads" | "multi" | "single" | "skip" {
  if (row.kind === "role-main") {
    const legacy = (Date.parse(row.startedAt) || 0) < since;
    // 角色主会话：V3 之前不上看板（用户定），V3 之后按问切；没读到消息就不知道问了什么，不上。
    // 但「待批准 / 失败」不管新旧都得上「等你」（评审第 11 条）：藏起来就没人知道它卡着——
    // work-items.json 重建时 since 取现在，所有会话一下子都成了「V3 之前」，以前会再隐身一次
    const k = taskState(row)?.key;
    if (legacy || !row.convo || !askCount(row.convo)) return k === "pending" || k === "failed" ? "single" : "skip";
    return "threads";
  }
  if (!row.convo || askCount(row.convo) < 2) return "single";
  return "multi";
}

// ---------------- 投影 ----------------
const PR_ACT: Record<string, string> = { "ci-fail": "我的 PR：CI 没过", conflict: "我的 PR：有冲突", changes: "我的 PR：被要求修改", ready: "我的 PR：可以合了" };
type Draft = Omit<WorkItem, "seen" | "fresh" | "column" | "reason" | "acts"> & { column?: WorkColumn; reason?: string; acts?: WorkAct[] };

/**
 * 看板上的全部卡片（纯函数）。recent = /api/dev/recent 的行（补上任务原话、读过的消息）；st = /api/assistant；
 * prs = /api/gh/prs；store = data/work-items.json（since + seen）；now = 毫秒。
 * 判列规则原样来自 旧 web/board.js boardItems（2026-11-03 用户定），改了要先改 src/work-items.test.ts 的表。
 */
export function projectWorkItems(recent: WorkSourceRow[], st: WorkAssistantState | null | undefined, prs: WorkPr[] | null | undefined, store: WorkSeenStore, now: number): WorkItem[] {
  const windowStart = now - WORK_DAYS * DAY, fromAs = assistantIndex(st), asTasks = assistantTaskIds(st), out: WorkItem[] = [];
  const seenAt = (id: string, lastAt: number) => store.seen[id] != null && store.seen[id] >= lastAt;
  const finish = (it: Draft & { column: WorkColumn; reason: string; acts: WorkAct[] }, archivedSeen = false) => {
    // 「等你」里人点过「知道了」的失败、以及有结论的：只留最近 3 天
    if (it.column === "done" && it.lastAt < windowStart) return;
    if (it.column === "needs-you" && it.acts.includes("seen") && it.lastAt < windowStart) return;
    const s = seenAt(it.id, it.lastAt) || archivedSeen;
    out.push({ ...it, seen: it.column === "done" && s, fresh: it.column === "done" && !s && it.lastAt > (store.since || 0) } as WorkItem);
  };
  /** 失败 / 状态待确认 / 没办成（没看过）：24h 内是「需要你」，更早的降到 done 列（前端「待看」），failed / reason / 「标记已读」都留着 */
  const failedCard = (lastAt: number): { column: WorkColumn; failed: true; aged?: "failure" } =>
    now - lastAt <= FAIL_FRESH_MS ? { column: "needs-you", failed: true } : { column: "done", failed: true, aged: "failure" };
  /** 一张跟着会话状态走的卡（普通任务卡、多问会话的最后一条线程） */
  const live = (s: WorkSourceRow, base: Draft) => {
    const state = taskState(s), seenIt = seenAt(base.id, base.lastAt);
    const it = { ...base, nodes: workNodes(state), pending: (s.runnerState?.pending ?? []).length, column: "done" as WorkColumn, reason: "", acts: [] as WorkAct[] };
    if (state?.key === "pending") Object.assign(it, { column: "needs-you", reason: state.label, acts: ["open"] });
    else if (state?.key === "running") Object.assign(it, { column: "running" });
    else if ((state?.key === "failed" || state?.key === "uncertain") && !seenIt) Object.assign(it, { ...failedCard(it.lastAt), reason: state.label, acts: ["open", "seen"] });
    else Object.assign(it, { column: "done", reason: "", acts: ["seen"] });
    finish(it);
  };
  for (const s of recent || []) {
    const mode = threadMode(s, store.since || 0);
    if (mode === "skip") continue;
    const a = fromAs.get(s.id) || {};
    const who = { ...(s.roleId ? { roleId: s.roleId } : {}), roleName: s.roleName || "", project: s.project || "" };
    const title = workItemTitle(s, a.ask);
    const fromAssistant = isAssistantSourceRow(s, asTasks);
    const base: Draft = { id: s.id, kind: "task", title, headline: workHeadline("task", title, s.title), who, pending: 0, nodes: [], conclusion: workSummary(a.report, s.last),
      lastAt: s.lastAt || 0, ...(s.startedAt ? { startedAt: s.startedAt } : {}), links: { sessionId: s.id },
      ...(s.automated ? { automated: true as const } : {}), ...(fromAssistant ? { fromAssistant: true as const } : {}) };
    if (mode === "single") { live(s, base); continue; }
    const threads = splitThreads(s.convo!);
    if (mode === "multi") {
      // 派出去的任务被追问过：还是一件事一张卡，标题 / headline 留派发原话，结论取最后一问的答复（还没答就照旧）
      const t = threads[threads.length - 1], ans = t ? threadAnswer(t) : "";
      live(s, { ...base, conclusion: ans ? firstPara(ans) : base.conclusion });
      continue;
    }
    for (const t of threads) {
      const first = t.n === 1 && s.kind !== "role-main";
      const ans = threadAnswer(t);
      const conclusion = first && a.report ? firstPara(a.report) : ans ? firstPara(ans) : "";
      const tt = first ? base.title : oneLine(t.ask, 90);
      const tb: Draft = { ...base, id: `${s.id}#${t.n}`, kind: "thread", title: tt, headline: workHeadline("thread", tt), conclusion,
        startedAt: t.askTs || base.startedAt, links: { sessionId: s.id, threadIndex: t.n } };
      if (t.last) { live(s, { ...tb, lastAt: s.lastAt || 0 }); continue; }
      const lastAt = Math.max(...t.msgs.map((m) => Date.parse(m.ts) || 0), Date.parse(t.askTs) || 0);
      finish({ ...tb, lastAt, nodes: [{ label: "判断", state: "done" }, { label: "办理", state: "done" }], column: "done", reason: "", acts: ["seen"] });
    }
  }
  // 主助手还没派出去的问（正在安排 / 等你选角色 / 等你回答 / 直接回了），以及曾派过任务但最新追问轮正在主助手侧待办/进行中的卡
  if (st) {
    const resolved = new Set(st.resolvedAsks || []);
    for (const g of assistantGroups(st)) {
      if (!g.user) continue;
      const hasDispatch = g.items.some((m) => m.dispatch);
      let state = assistantGroupState(g, st, recent || []);
      if (hasDispatch) {
        const tailTurn = g.turns?.at(-1);
        if (!tailTurn || tailTurn.items.some((m) => m.dispatch)) continue;
        const tailState = assistantGroupState({ key: tailTurn.key, items: tailTurn.items, turns: [tailTurn] }, st, recent || []);
        if (tailState.key === "done") continue;
        state = tailState;
      }
      const lastAt = Date.parse(g.lastTs) || 0, id = `as:${g.key}`;
      const archivedIso = st.archivedThreads?.[g.key];
      const archivedSeen = !!archivedIso && (!g.lastTs || g.lastTs <= archivedIso);
      const reply = [...g.items].reverse().find((m) => !m.error && m.text);
      const pendingAsk = g.items.some((m) => m.ask && !resolved.has(m.id));
      const it: Draft & { column: WorkColumn; reason: string; acts: WorkAct[] } = {
        id, kind: "ask", fromAssistant: true, title: oneLine(g.user.text, 90), headline: workHeadline("ask", g.user.text), who: { roleName: "Ownward", project: "" }, pending: 0, lastAt, startedAt: g.user.ts,
        conclusion: firstPara(reply?.text), links: { sessionId: "" },
        nodes: [{ label: "判断", state: state.key === "run" ? "running" : state.key === "bad" ? "failed" : state.key === "ask" ? "waiting" : "done" }],
        column: "done", reason: "", acts: ["seen"] };
      const seenIt = seenAt(id, lastAt) || archivedSeen;
      if (state.key === "run") Object.assign(it, { column: "running", reason: state.label, acts: [] });
      else if (state.key === "ask") Object.assign(it, { column: "needs-you", reason: state.label, acts: [pendingAsk ? "choose" : "assistant"] });
      else if (state.key === "bad" && !seenIt) Object.assign(it, { ...failedCard(lastAt), reason: state.label, acts: ["assistant", "seen"] });
      finish(it, archivedSeen);
    }
  }
  // PR（原 PR 页并进来）：别人请你 review 的、自己的 PR 卡住了 / 可以合了 → 等你
  for (const p of prs || []) {
    if (!p || p.ignored || !p.repo || !p.number) continue;
    const url = `https://github.com/${p.repo}/pull/${p.number}`;
    const reason = p.bucket === "review" ? `请你 Review${p.author ? ` · ${p.author}` : ""}` : PR_ACT[p.state || ""];
    if (!reason) continue;
    // 没点过「不再提醒」（或点的时候理由和现在不一样）：7 天内有动静 → 需要你，更早的 → done 列 aged=pr（前端折起来的「PR · n」组）；
    // 点过且理由没变 → 已完成（seen）。PR 的动静按 updatedAt 算，常常早于 3 天窗口：不走 finish 的窗口裁剪，否则「全部」里也看不到了
    const id = `pr:${p.repo}#${p.number}`, lastAt = Date.parse(p.updatedAt) || 0, dismissed = store.dismissed?.[id]?.reason === reason;
    const column: WorkColumn = !dismissed && now - lastAt <= PR_FRESH_MS ? "needs-you" : "done";
    out.push({ id, kind: "pr", column, title: oneLine(p.title, 90), headline: workHeadline("pr", p.title), who: { roleName: "", project: p.repo }, pending: 0,
      lastAt, nodes: [], reason, conclusion: "", links: { sessionId: "", url }, seen: dismissed, fresh: false, acts: ["prLink", "seen"],
      ...(column === "done" && !dismissed ? { aged: "pr" as const } : {}) });
  }
  return withFamilies(out.sort((x, y) => y.lastAt - x.lastAt));
}

// ---------------- 拍板钩子（W7：kernel/approval/signoff.ts） ----------------
/** 这件事有 pending 的拍板 Decision（kind=signoff）→ 进「需要你」：reason「等你拍板：<brief>」、pending 计入、decisionIds 填上。
 *  只认 kind=task 的卡（id = taskId）；切成线程的任务认最后一条线程（只有它跟着会话状态走）。独立的后处理，不改 projectWorkItems 的判列 */
export interface PendingSignoff { id: string; taskId: string; brief: string; requestedAt: string }
export function withSignoffs(items: WorkItem[], signoffs: readonly PendingSignoff[]): WorkItem[] {
  if (!signoffs.length) return items;
  const byTask = new Map<string, PendingSignoff[]>();
  for (const s of [...signoffs].sort((a, b) => a.requestedAt.localeCompare(b.requestedAt))) byTask.set(s.taskId, [...(byTask.get(s.taskId) ?? []), s]);
  const lastThread = new Map<string, { id: string; n: number }>();
  for (const it of items) {
    const m = it.kind === "thread" ? /^(.+)#(\d+)$/.exec(it.id) : null;
    if (m && byTask.has(m[1]!) && Number(m[2]) > (lastThread.get(m[1]!)?.n ?? 0)) lastThread.set(m[1]!, { id: it.id, n: Number(m[2]) });
  }
  return items.map((it) => {
    const taskId = it.kind === "task" ? it.id : it.kind === "thread" ? [...lastThread].find(([, v]) => v.id === it.id)?.[0] : undefined;
    const mine = taskId ? byTask.get(taskId) : undefined;
    if (!mine?.length) return it;
    const ids = [...(it.decisionIds ?? []), ...mine.map((s) => s.id).filter((id) => !it.decisionIds?.includes(id))];
    return { ...it, column: "needs-you", reason: `等你拍板：${mine[0]!.brief}`, pending: it.pending + mine.length, decisionIds: ids,
      acts: it.acts.includes("open") ? it.acts : ["open", ...it.acts], seen: false, fresh: false };
  });
}
async function pendingSignoffs(): Promise<PendingSignoff[]> {
  try {
    const { approvalService } = await import("./kernel/approval/service.ts");
    const roomsOn = isRoomsLabEnabled();
    const { hiddenRoomTaskIds, isHiddenRoomDecision } = await import("./rooms/store.ts");
    const hiddenTasks = hiddenRoomTaskIds(DATA, roomsOn);
    return approvalService(DATA)
      .list({ state: "pending" })
      .filter((d) => d.kind === "signoff" && !isHiddenRoomDecision(d, hiddenTasks, roomsOn))
      .map((d) => ({ id: d.id, taskId: d.taskId, brief: d.subject.brief, requestedAt: d.requestedAt }));
  } catch (e) { log(`work-items signoffs: ${e instanceof Error ? e.message : e}`); return []; }
}

/** 三列计数：看过的不算；归进族的只数代表条（和列表里可见的行数一致）；超过 7 天没动静的 PR 在自己的「PR · n」组，不算「待看」 */
export function workColumns(items: WorkItem[]): WorkColumns {
  const c: WorkColumns = { "needs-you": 0, running: 0, done: 0 };
  const visible = new Set(items.filter((it) => !it.family || it.family.latest).map((it) => it.id));
  for (const it of items) if (!it.seen && !(it.collaboration && it.collaboration.rootTaskId !== it.id && visible.has(it.collaboration.rootTaskId)) && !(it.family && !it.family.latest) && !(it.kind === "pr" && it.column === "done")) c[it.column]++;
  return c;
}
/** ?role= 过滤：角色 id / 角色名 / 项目（PR 卡是 repo）任一对上 */
export function filterByRole(items: WorkItem[], role: string): WorkItem[] {
  if (!role) return items;
  return items.filter((x) => x.who.roleId === role || x.who.roleName === role || x.who.project === role);
}

// ---------------- 看过 ----------------
/** 标看过：记下这张卡此刻的 lastAt（之后又有动静就重新算「新」）。顺手清掉超过 3 天、已经不在看板上的旧记录。纯函数 */
export function markSeen(store: WorkSeenStore, items: WorkItem[], ids: string[], now: number): { store: WorkSeenStore; marked: string[]; missing: string[] } {
  const seen = { ...store.seen }, dismissed = { ...(store.dismissed ?? {}) }, byId = new Map(items.map((x) => [x.id, x])), marked: string[] = [], missing: string[] = [];
  for (const id of ids) {
    const it = byId.get(id);
    if (!it) { missing.push(id); continue; }
    // PR 卡：「不再提醒」进 dismissed（记理由，不进下面的 GC）；其余照旧记 lastAt
    if (it.kind === "pr") dismissed[id] = { at: now, reason: it.reason }; else seen[id] = it.lastAt;
    marked.push(id);
  }
  const windowStart = now - WORK_DAYS * DAY;
  for (const [k, v] of Object.entries(seen)) if (!byId.has(k) && !(v >= windowStart)) delete seen[k];
  return { store: { since: store.since, seen, dismissed }, marked, missing };
}

const storeFile = (root = DATA) => join(root, "work-items.json");
/** data/work-items.json：{ since, seen }。没有就写一份（since = 现在：之前的会话都算 V3 之前的，不切线程） */
export function loadSeenStore(root = DATA, now = Date.now()): WorkSeenStore {
  const f = storeFile(root);
  if (existsSync(f)) {
    try {
      const v = JSON.parse(readFileSync(f, "utf8"));
      if (v && typeof v === "object" && Number.isFinite(v.since)) {
        const seen: Record<string, number> = {};
        for (const [k, x] of Object.entries(v.seen && typeof v.seen === "object" ? v.seen : {})) if (typeof x === "number" && Number.isFinite(x)) seen[k] = x;
        return { since: v.since, seen, dismissed: loadPrDismissed(root) };
      }
    } catch { /* 坏了：下面重建 */ }
    log(`work-items: ${f} 读不出来，重建（since 取现在，看过的记录清空）`);
  }
  const fresh = { since: now, seen: {}, dismissed: loadPrDismissed(root) };
  saveSeenStore(fresh, root);
  return fresh;
}
export function saveSeenStore(store: WorkSeenStore, root = DATA): void {
  const f = storeFile(root);
  mkdirSync(dirname(f), { recursive: true });
  writeFileAtomic(f, JSON.stringify({ since: store.since, seen: store.seen }, null, 2), { mode: 0o600 });
  if (store.dismissed) writeFileAtomic(join(root, "work-pr-dismissed.json"), JSON.stringify(store.dismissed, null, 2), { mode: 0o600 });
}
/** data/work-pr-dismissed.json：PR id → { at, reason }。读不出来当没有（只是少了「不再提醒」，不重建别的） */
export function loadPrDismissed(root = DATA): Record<string, PrDismissal> {
  try {
    const v = JSON.parse(readFileSync(join(root, "work-pr-dismissed.json"), "utf8")), out: Record<string, PrDismissal> = {};
    for (const [k, x] of Object.entries(v && typeof v === "object" ? v : {})) if (x && typeof (x as any).reason === "string" && Number.isFinite((x as any).at)) out[k] = { at: (x as any).at, reason: (x as any).reason };
    return out;
  } catch { return {}; }
}

// ---------------- 节流 ----------------
export interface ThrottleTimers { now(): number; set(fn: () => void, ms: number): unknown; clear?(h: unknown): void }
/** 头尾都发：空闲时第一次立刻发；窗口内再来的合并成窗口结束时的一次 */
export function createThrottle(fn: () => void, ms: number, timers: ThrottleTimers = { now: Date.now, set: (f, t) => setTimeout(f, t) }): () => void {
  let last = -Infinity, pending = false;
  return () => {
    if (pending) return;
    const wait = last + ms - timers.now();
    if (wait <= 0) { last = timers.now(); fn(); return; }
    pending = true;
    timers.set(() => { pending = false; last = timers.now(); fn(); }, wait);
  };
}

// ================= 读数据的壳 =================
type RecentRow = WorkSourceRow & { ik?: string; modelInput?: boolean };
let prAttemptAt = 0, prSig = "";
/** PR 列表走 gh、慢：投影只读服务端缓存（github-pr.ts 的 60s 缓存），过期了在后台刷一次，变了再推 SSE */
async function cachedPrs(now: number): Promise<WorkPr[]> {
  const G = await import("./github-pr.ts");
  const { cfg } = await import("./util.ts");
  // 没配授权根就没有 dev 域（/api/gh/prs 都不挂），也不替人跑 gh
  if (!(cfg.architecture?.allowedRoots ?? []).length) return [];
  if (G.prListStale() && now - prAttemptAt >= 60_000) {
    prAttemptAt = now;
    void G.listPrs().then((items) => { const sig = JSON.stringify(items); if (sig !== prSig) { prSig = sig; notifyWorkChanged("prs"); } })
      .catch((e) => log(`work-items: PR 列表没刷出来（${e instanceof Error ? e.message : e}），先不画 PR 卡`));
  }
  return G.prListCached() ?? [];
}

/** 读消息的预算：只读 3 天内有动静、可能要切线程的会话，尾部 ≤ THREAD_TAIL 条 */
function wantsConvo(r: RecentRow, now: number): boolean {
  return !!r.ik && r.lastAt >= now - WORK_DAYS * DAY && (r.kind === "role-main" || (r.userMsgs ?? 0) >= 2);
}

/** 拼一份投影的输入：最近会话（同 /api/dev/recent，不含已归档）+ 主助手 + PR 缓存 + 看过 */
async function sources(now: number) {
  const { recentSessionRows } = await import("./workbench.ts");
  const { isArchived } = await import("./archived-sessions.ts");
  const { assistantState } = await import("./assistant.ts");
  const { sessionIndex } = await import("./session-index.ts");
  const rows = (await recentSessionRows() as RecentRow[]).filter((s) => !isArchived(s.id, s.lastAt)).slice(0, 100);
  const idx = sessionIndex();
  const recent: WorkSourceRow[] = rows.map((r) => {
    const { ik, ...row } = r;
    if (!wantsConvo(r, now)) return row;
    try { return { ...row, convo: idx.conversation(ik!, THREAD_TAIL) }; }
    catch (e) { log(`work-items: 读不出 ${r.id} 的消息（${e instanceof Error ? e.message : e}），按一会话一卡`); return row; }
  });
  return { recent, rows, st: assistantState() as WorkAssistantState, prs: await cachedPrs(now), store: loadSeenStore(DATA, now) };
}

/** 给卡片的 who 填上角色色（纯函数，有单测）：先按 roleId，再按角色名；查不到 / 不是合法 #rrggbb 就不带 color */
export function withRoleColors(items: WorkItem[], roles: { id: string; name: string; color?: string }[]): WorkItem[] {
  const colorOf = roleColorLookup(roles);
  if (!colorOf) return items;
  return items.map((it) => {
    if (it.kind === "ask" || it.kind === "pr") return it;
    const c = colorOf(it.who);
    return c ? { ...it, who: { ...it.who, color: c } } : it;
  });
}
/** 角色色的唯一算法（看板 who.color 与 /api/dev/recent 的 roleColor 共用）：先按 roleId，再按角色名；
 *  查不到 / 不是合法 #rrggbb 回 ""。角色表里一个色都没有时回 null，调用方可以整段跳过 */
export function roleColorLookup(roles: { id: string; name: string; color?: string }[]): ((who: { roleId?: string; roleName?: string }) => string) | null {
  const ok = (c?: string) => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : "";
  const byId = new Map<string, string>(), byName = new Map<string, string>();
  for (const r of roles) { const c = ok(r.color); if (!c) continue; if (r.id) byId.set(r.id, c); if (r.name && !byName.has(r.name)) byName.set(r.name, c); }
  if (!byId.size && !byName.size) return null;
  return (who) => (who.roleId && byId.get(who.roleId)) || (who.roleName && byName.get(who.roleName)) || "";
}
/** 会话列表行（/api/dev/recent）带上同一套角色色：查不到就不带 roleColor（客户端按名字哈希兜底） */
export function withRowRoleColors<T extends { roleId?: string; roleName?: string }>(rows: T[], roles: { id: string; name: string; color?: string }[]): (T & { roleColor?: string })[] {
  const colorOf = roleColorLookup(roles);
  if (!colorOf) return rows;
  return rows.map((r) => { const c = colorOf(r); return c ? { ...r, roleColor: c } : r; });
}
let roleCache: { at: number; roles: { id: string; name: string; color?: string }[] } | null = null;
/** 角色表读一次要扫 vault：30s 缓存；读不出（vault 没挂上）就当没有角色色，不让看板跟着坏 */
export async function roleColors(now = Date.now()): Promise<{ id: string; name: string; color?: string }[]> {
  if (roleCache && now - roleCache.at < 30_000) return roleCache.roles;
  let roles: { id: string; name: string; color?: string }[] = [];
  try { const { listRoles } = await import("./roles.ts"); roles = listRoles({ includeArchived: true }).map((r) => ({ id: r.id, name: r.name, color: r.color })); }
  catch (e) { log(`work-items: 读不出角色表（${e instanceof Error ? e.message : e}），头像按名字配色`); }
  roleCache = { at: now, roles };
  return roles;
}

// ---------------- 增量（?since= 与 SSE since） ----------------
/** 卡片指纹：整张卡的内容（不止 lastAt——标看过、待批准数、列变化都不一定动 lastAt） */
const fingerprint = (it: WorkItem) => String(Bun.hash(JSON.stringify(it)));
export function workItemFingerprints(items: readonly WorkItem[]): Map<string, string> {
  return new Map(items.map((it) => [it.id, fingerprint(it)]));
}
/** 纯函数：prev → next 之间新出现 / 内容变了的卡（保持 next 的顺序）与消失的 id。prev 可以是整份卡，也可以是指纹表 */
export function diffWorkItems(prev: readonly WorkItem[] | ReadonlyMap<string, string>, next: readonly WorkItem[]): { changed: WorkItem[]; removed: string[] } {
  const before = prev instanceof Map ? prev : workItemFingerprints(prev as readonly WorkItem[]);
  const nextIds = new Set(next.map((it) => it.id));
  return {
    changed: next.filter((it) => before.get(it.id) !== fingerprint(it)),
    removed: [...before.keys()].filter((id) => !nextIds.has(id)),
  };
}
/** 最近算过的投影（generatedAt → 指纹），给 ?since= 找「那一刻有哪些卡」。只留最近 HISTORY_MAX 份、HISTORY_MS 内的 */
const HISTORY_MAX = 120, HISTORY_MS = 30 * 60_000;
const history: { at: number; generatedAt: string; prints: Map<string, string> }[] = [];
function remember(value: WorkItemsPayload): void {
  const at = Date.parse(value.generatedAt);
  if (history.length && history[history.length - 1].generatedAt === value.generatedAt) return;
  history.push({ at, generatedAt: value.generatedAt, prints: workItemFingerprints(value.items) });
  while (history.length > HISTORY_MAX || (history.length > 1 && history[0].at < at - HISTORY_MS)) history.shift();
}
/** since 那一刻客户端手里的那份：generatedAt ≤ since 的最近一份；比最早一份还早（或 since 不是时间）就是 null */
function historyAt(since: number): Map<string, string> | null {
  for (let i = history.length - 1; i >= 0; i--) if (history[i].at <= since) return history[i].prints;
  return null;
}
/** GET /api/work/items?since=：since 之后的增量。role 过滤后不在这个角色下的变化卡也算 removed（客户端没有的 id 忽略即可） */
export async function workItemsDelta(sinceRaw: string, role = ""): Promise<WorkItemsDelta | null> {
  const since = Date.parse(sinceRaw);
  if (!Number.isFinite(since)) return null;
  const snap = await workItemsSnapshot();
  const prev = historyAt(since), scoped = filterByRole(snap.items, role);
  const base = { columns: workColumns(scoped), generatedAt: snap.generatedAt, since: sinceRaw };
  if (!prev) {
    // 规则 9：不知道这段时间消失了什么，就明说 reset，给整份，不假装是增量
    log(`work-items: ?since=${sinceRaw} 早于保留的投影记录，回整份（reset）`);
    return { items: scoped, removed: [], ...base, reset: true };
  }
  const d = diffWorkItems(prev, snap.items), inRole = new Set(scoped.map((it) => it.id));
  const out = role ? d.changed.filter((it) => inRole.has(it.id)) : d.changed;
  const removed = role ? [...d.removed, ...d.changed.filter((it) => !inRole.has(it.id)).map((it) => it.id)] : d.removed;
  return { items: out, removed, ...base, reset: false };
}
/** 测试用：清掉投影历史与缓存 */
export function resetWorkHistoryForTest(): void { history.length = 0; cache = null; }

let cache: { at: number; started: number; value: WorkItemsPayload } | null = null, inflight: Promise<WorkItemsPayload> | null = null;
/** 当前整份投影。1s 内重复调用合并（多端同时拉、SSE 节流都落在这里）；fresh = 不用缓存、也不搭还在算的那一趟
 *  （那一趟可能开始于刚才的变化之前——SSE 首帧搭它，实测少了 PR 卡），自己从头算一份。晚开始的结果才许覆盖缓存 */
export async function workItemsSnapshot(opts: { fresh?: boolean; maxAgeMs?: number } = {}): Promise<WorkItemsPayload> {
  const now = Date.now();
  if (!opts.fresh && cache && now - cache.at < (opts.maxAgeMs ?? 1_000)) return cache.value;
  if (!opts.fresh && inflight) return inflight;
  const run: Promise<WorkItemsPayload> = (async () => {
    const s = await sources(now);
    const { withCollaboration } = await import("./collaboration-view.ts"), { readLedger } = await import("./agent-mcp.ts"), { loadTasks } = await import("./dispatch.ts");
    const tasksAll = loadTasks();
    const pendingList = await pendingSignoffs();
    const base = await withDiffstat(withRoleColors(withSignoffs(projectWorkItems(s.recent, s.st, s.prs, s.store, now), pendingList), await roleColors(now)));
    const collab = withCollaboration(base, tasksAll, readLedger(), s.store);
    const items = await withRoomItems(collab, pendingList, s.store);
    const value = { items, columns: workColumns(items), generatedAt: new Date(now).toISOString() };
    if (!cache || cache.started <= now) cache = { at: Date.now(), started: now, value };
    remember(value);
    return value;
  })().finally(() => { if (inflight === run) inflight = null; });
  inflight = run;
  return run;
}

/** task 卡带上 diffstat（work-diffstat.ts：按任务缓存、最多 3 个并发、在跑的 30s 复用、结束的只在 lastAt 变了才重算）。
 *  后台算完值变了就 notifyWorkChanged → 下一帧带上；出任何错都原样返回卡片，不让看板跟着坏 */
let diffstatCache: import("./work-diffstat.ts").DiffstatCache | null = null;
async function withDiffstat(items: WorkItem[]): Promise<WorkItem[]> {
  try {
    const D = await import("./work-diffstat.ts"), { loadTasks } = await import("./dispatch.ts");
    diffstatCache ??= D.createDiffstatCache({ onChange: () => notifyWorkChanged("diffstat") });
    return await diffstatCache.apply(items, loadTasks());
  } catch (e) { log(`work-items: diffstat 没算出来（${e instanceof Error ? e.message : e}），这一帧不带`); return items; }
}

/** 将单个 Room 投影为统一 WorkItem 卡（纯函数，供 withRoomItems 与单测共用） */
export function projectRoomCard(
  r: import("./rooms/types.ts").Room,
  signoffs: readonly PendingSignoff[],
  seenAt = 0,
): WorkItem {
  const stageOrder = ["spec", "dev", "verify", "deliver"] as const;
  const stageLabels: Record<string, string> = { spec: "需求", dev: "研发", verify: "验收", deliver: "交付" };
  const memberTaskIds = new Set<string>(r.participants.map((p) => p.taskId).filter((x): x is string => !!x));
  const relatedSignoffs = signoffs.filter((s) => s.taskId === r.id || memberTaskIds.has(s.taskId));
  const pending = relatedSignoffs.length;
  const decisionIds = relatedSignoffs.map((s) => s.id);

  const devP = r.participants.find((p) => p.seat === "dev");
  const activeP = r.activeSeat ? r.participants.find((p) => p.seat === r.activeSeat) : undefined;
  const primaryP = activeP ?? devP ?? r.participants[0];
  const lastAt = Date.parse(r.updatedAt) || Date.parse(r.createdAt) || Date.now();
  const isHardNeedsYou = pending > 0 || r.status === "ready_to_deliver" || r.status === "halted";
  const isWaitingHuman = r.status === "waiting_human";
  const seen = !isHardNeedsYou && seenAt >= lastAt;
  const isNeedsYou = isHardNeedsYou || (isWaitingHuman && !seen);
  const column: WorkColumn = isNeedsYou ? "needs-you" : r.status === "running" ? "running" : "done";
  const curIdx = r.stage === "done" ? 4 : Math.max(0, stageOrder.indexOf(r.stage as (typeof stageOrder)[number]));
  const hasSpec = r.participants.some((p) => p.seat === "spec");
  const hasQa = r.participants.some((p) => p.seat === "qa");
  const nodes: WorkNode[] = stageOrder.map((st, idx) => {
    if (st === "spec" && !hasSpec) return { stage: st, label: stageLabels[st]!, state: "skipped" };
    if (st === "verify" && !hasQa) return { stage: st, label: stageLabels[st]!, state: "skipped" };
    if (idx < curIdx) return { stage: st, label: stageLabels[st]!, state: "done" };
    if (idx === curIdx) {
      return {
        stage: st,
        label: stageLabels[st]!,
        state: r.status === "running"
          ? "running"
          : r.status === "halted"
            ? "failed"
            : (isHardNeedsYou || isWaitingHuman)
              ? "waiting"
              : r.status === "done"
                ? "done"
                : "pending",
      };
    }
    return { stage: st, label: stageLabels[st]!, state: "pending" };
  });
  const reason = pending > 0
    ? `等你拍板：${relatedSignoffs[0]!.brief}`
    : r.status === "halted"
      ? (r.lastError || "自动流转触发熔断，等你裁决")
      : r.status === "ready_to_deliver"
        ? "可交付放行，等你一键确认"
        : r.status === "running" && activeP
          ? `${activeP.roleName} 正在执行`
          : r.status === "waiting_human"
            ? "等待你继续指示"
            : "";
  return {
    id: `room:${r.id}`,
    kind: "task",
    title: oneLine(r.goal || r.title, 90),
    headline: clipSmart(r.title, 24).text,
    who: {
      ...(primaryP?.roleId ? { roleId: primaryP.roleId } : {}),
      roleName: primaryP?.roleName || "协作室",
      project: r.project || "协作室",
      ...(primaryP?.color ? { color: primaryP.color } : {}),
    },
    column,
    reason,
    pending,
    ...(decisionIds.length ? { decisionIds } : {}),
    nodes,
    conclusion: r.summary || "",
    lastAt,
    startedAt: r.createdAt,
    links: { sessionId: devP?.taskId || r.activeTaskId || "" },
    seen,
    fresh: !seen && column === "done",
    acts: seen ? ["open"] : ["open", "seen"],
    ...(r.status === "halted" ? { failed: true as const } : {}),
    room: {
      id: r.id,
      stage: r.stage,
      status: r.status,
      activeSeat: r.activeSeat,
      participantCount: r.participants.length,
      autoHops: r.budget.autoHops,
      maxAutoHops: r.budget.maxAutoHops,
      ...(devP?.taskId ? { devTaskId: devP.taskId } : {}),
    },
  };
}

/** 纯函数：将协作室按开关状态投影/收口进统一工作看板（便于测试验证默认关闭、开启恢复、升级原任务保留）。 */
export function applyRoomsProjection(
  items: WorkItem[],
  rooms: readonly import("./rooms/types.ts").Room[],
  signoffs: readonly PendingSignoff[],
  seen: Readonly<Record<string, number>>,
  enabled: boolean,
): WorkItem[] {
  if (!rooms.length) return items;
  const childTaskIds = new Set<string>();
  const roomCards: WorkItem[] = [];
  for (const r of rooms) {
    for (const p of r.participants) {
      if (p.taskId && (enabled || p.taskId !== r.sourceTaskId)) childTaskIds.add(p.taskId);
    }
    if (!enabled) continue;
    const seenAt = seen[`room:${r.id}`] ?? 0;
    roomCards.push(projectRoomCard(r, signoffs, seenAt));
  }
  const filtered = items.filter((it) => !(it.kind === "task" && childTaskIds.has(it.id)));
  return enabled ? [...roomCards, ...filtered] : filtered;
}

/** 站内协作室投影进统一工作看板：不破坏 iOS/Android 既有 WorkItem 形状（kind 沿用 "task"，附加可选 room 字段），
 *  并把挂靠在活跃协作室下的子席位任务收口到对应协作室卡，聚合其待拍板 Decision。
 *  当实验室「协作室」开关关闭时：不投影协作室卡、保留磁盘历史记录、仅过滤协作室内部席位任务（由普通任务升级而来的原任务仍可正常办理）。 */
async function withRoomItems(items: WorkItem[], signoffs: readonly PendingSignoff[], store: WorkSeenStore): Promise<WorkItem[]> {
  try {
    const { listRooms } = await import("./rooms/store.ts");
    const rooms = listRooms({ dataRoot: DATA });
    return applyRoomsProjection(items, rooms, signoffs, store.seen, isRoomsLabEnabled());
  } catch (e) {
    log(`work-items: 协作室投影失败（${e instanceof Error ? e.message : e}）`);
    return items;
  }
}

/** 配置热更新（例如切换实验室开关）后主动清空内存缓存，让下一次快照与 SSE 立即反映新状态。 */
export function invalidateWorkItemsCache(): void {
  cache = null;
}

/** POST /api/work/items/seen */
export async function markWorkItemsSeen(ids: string[]): Promise<{ marked: string[]; missing: string[] }> {
  const snap = await workItemsSnapshot({ fresh: true }), now = Date.now();
  const r = markSeen(loadSeenStore(DATA, now), snap.items, ids, now);
  saveSeenStore(r.store);
  const askKeys = r.marked.filter((id) => id.startsWith("as:")).map((id) => id.slice(3)).filter(Boolean);
  if (askKeys.length > 0) {
    try {
      const { setThreadArchived } = await import("./assistant.ts");
      for (const k of askKeys) setThreadArchived(k, true, DATA);
    } catch (e) { log(`work-items: 同步归档主助手卡片失败（${e instanceof Error ? e.message : e}）`); }
  }
  cache = null;
  notifyWorkChanged("seen");
  return { marked: r.marked, missing: r.missing };
}

/** GET /api/work/items/:id 的附加信息：这张卡、人的原话全文、结论全文、线程切片 */
export async function workItemExtras(id: string): Promise<{ taskId: string; card: WorkItem | null; ask: string; report: string; thread: null | { index: number; fromOrd: number; toOrd?: number; ask: string; startedAt: string; messages: { role: string; text: string; ts: string }[] } } | null> {
  const snap = await workItemsSnapshot();
  let card = snap.items.find((x) => x.id === id) ?? null;

  // 协作室卡（id = "room:<roomId>"）：兼容尚未独立接入 /api/rooms 的移动端（iOS/Android）打开详情页与拍板，避免 404
  if (id.startsWith("room:")) {
    if (!isRoomsLabEnabled()) return null;
    const roomId = id.slice("room:".length);
    const { getRoom, readTimeline } = await import("./rooms/store.ts");
    const room = getRoom(roomId, DATA);
    if (!room) return null;
    const devP = room.participants.find((p) => p.seat === "dev");
    const linkedTaskId = devP?.taskId || room.activeTaskId || room.participants.find((p) => p.taskId)?.taskId || "";
    const timeline = readTimeline(room.id, { limit: 12, dataRoot: DATA });
    const lastRoleEv = [...timeline].reverse().find((e) => e.type === "role_reply" || e.type === "artifact_update" || e.type === "delivery_card" || e.type === "system_halt");
    const report = lastRoleEv?.text || room.summary || "";
    const { loadTasks } = await import("./dispatch.ts");
    const hasLinkedTask = !!linkedTaskId && loadTasks().some((t) => t.id === linkedTaskId);
    return {
      taskId: hasLinkedTask ? linkedTaskId : "",
      card,
      ask: room.goal || room.title,
      report,
      thread: null,
    };
  }

  const m = /^(.+)#(\d+)$/.exec(id), taskId = id.startsWith("pr:") || id.startsWith("as:") ? "" : m ? m[1] : id, n = m && taskId ? Number(m[2]) : 0;
  if (!taskId) {
    if (!card && id.startsWith("as:")) {
      const key = id.slice(3);
      const { assistantState } = await import("./assistant.ts");
      const st = assistantState() as WorkAssistantState;
      const g = assistantGroups(st).find((x) => x.key === key);
      if (g?.user) {
        const reply = [...g.items].reverse().find((msg) => !msg.error && msg.text);
        card = {
          id, kind: "ask", fromAssistant: true, column: "done", title: oneLine(g.user.text, 90), headline: workHeadline("ask", g.user.text),
          who: { roleName: "Ownward", project: "" }, pending: 0, lastAt: Date.parse(g.lastTs) || 0, startedAt: g.user.ts,
          conclusion: firstPara(reply?.text), links: { sessionId: "" }, nodes: [{ label: "判断", state: "done" }],
          reason: "", seen: true, fresh: false, acts: ["seen"],
        };
      }
    }
    return card ? { taskId: "", card, ask: card.title, report: "", thread: null } : null;
  }
  const { loadTasks } = await import("./dispatch.ts");
  const task = loadTasks().find((t) => t.id === taskId);
  if (!task) return null;
  const { assistantState } = await import("./assistant.ts");
  const a = assistantIndex(assistantState() as WorkAssistantState).get(taskId) || {};
  const ask = (task.modelInput || task.kind === "role-main" ? "" : String(task.task || "")) || a.ask || String(task.title || "");
  if (!n) return { taskId, card, ask, report: a.report ?? "", thread: null };
  const { recentSessionRows } = await import("./workbench.ts");
  const row = (await recentSessionRows() as RecentRow[]).find((r) => r.id === taskId);
  if (!row?.ik) return null;
  const { sessionIndex } = await import("./session-index.ts");
  const t = splitThreads(sessionIndex().conversation(row.ik, THREAD_TAIL, 32_000)).find((x) => x.n === n);
  if (!t) return null;
  const first = t.n === 1 && task.kind !== "role-main";
  return {
    taskId, card, ask: first ? ask : t.ask, report: first && a.report ? a.report : threadAnswer(t),
    thread: { index: t.n, fromOrd: t.fromOrd, ...(t.toOrd !== undefined ? { toOrd: t.toOrd } : {}), ask: t.ask, startedAt: t.askTs, messages: t.msgs.map(({ role, text, ts }) => ({ role, text, ts })) },
  };
}

// ---------------- SSE `work` ----------------
let broadcaster: ((payload: WorkItemsFrame) => void) | null = null, hasClients: () => boolean = () => false, lastSig = "", lastInputs = "", lastFrameAt: string | null = null;
const sigOf = (p: WorkItemsPayload) => JSON.stringify([p.items, p.columns]);
/** server.ts 启动时挂上：怎么广播、现在有没有人在听（没人听就不算） */
export function setWorkBroadcaster(fn: (payload: WorkItemsFrame) => void, active: () => boolean): void { broadcaster = fn; hasClients = active; }

/** 定时检查用的便宜签名：投影的输入文件（size + mtime）+ PR 缓存时间戳 + 主助手在办的句数 + 30s 时间桶。
 *  签名没变就不重算——以前只要有 SSE 客户端，每 5s 全量扫一遍会话索引、读两份 Runner journal、上百条 SQL。
 *  时间桶兜住不经过这些文件的变化（codex rollout 在 ~/.codex 下、3 天窗口滑动、待批准的 90s grace、角色色 30s 缓存） */
export async function workInputsSignature(root = DATA, now = Date.now()): Promise<string> {
  const st = (f: string) => { try { const x = statSync(f); return `${x.size}:${x.mtimeMs}`; } catch { return "-"; } };
  const { kernelSessionsFile } = await import("./storage/layout.ts");
  const files = [join(root, "runner", "events.jsonl"), join(root, "runner", "commands.jsonl"), join(root, "kernel", "decisions.jsonl"), join(root, "tasks.json"),
    join(root, "assistant", "thread.jsonl"), join(root, "assistant", "archived.json"), join(root, "roles", "main-requests.jsonl"), join(root, "orchestrator", "topics.json"), join(root, "rooms", "index.json"), join(root, "rooms", "delivery-jobs.json"), join(root, "work-items.json"), join(root, "work-pr-dismissed.json"), join(root, "archived-sessions.json"), kernelSessionsFile(root),
    // legacy 会话文件 / codex 元数据都是原子写（临时文件 + rename），目录 mtime 跟着变
    join(root, "tasks")];
  const G = await import("./github-pr.ts"), A = await import("./assistant.ts");
  return [...files.map(st), `labs:${labsSignature()}`, G.prListCachedAt(), A.assistantPendingCount(), Math.floor(now / 30_000)].join("|");
}

/** 测试可替换：签名的数据根与时钟（时间桶） */
export const workTickEnv = { root: DATA, now: () => Date.now() };
async function publish(): Promise<void> {
  if (!broadcaster || !hasClients()) return;
  const inputs = await workInputsSignature(workTickEnv.root, workTickEnv.now());
  const snap = await workItemsSnapshot({ fresh: true }), sig = sigOf(snap);
  lastInputs = inputs;
  if (sig === lastSig) return;   // 没变就不推：定时检查（会话轮次、待批准的变化不经过任何写入口）也走这里
  lastSig = sig;
  const since = lastFrameAt;
  lastFrameAt = snap.generatedAt;
  broadcaster({ ...snap, since });
}
/** 单飞：同一时刻只算一份；算的过程中又有变化，算完再补算一次（不叠着跑——以前一次算超过 5s，下一个 tick 又起一份） */
let publishing: Promise<void> | null = null, publishAgain = false;
export const workPublishStats = { runs: 0, maxConcurrent: 0, active: 0 };
function requestPublish(): Promise<void> {
  if (publishing) { publishAgain = true; return publishing; }
  publishing = (async () => {
    do {
      publishAgain = false;
      workPublishStats.runs++; workPublishStats.active++; workPublishStats.maxConcurrent = Math.max(workPublishStats.maxConcurrent, workPublishStats.active);
      try { await publish(); } catch (e) { log(`work-items: SSE 推送失败 ${e instanceof Error ? e.message : e}`); }
      finally { workPublishStats.active--; }
    } while (publishAgain);
  })().finally(() => { publishing = null; });
  return publishing;
}
/** 定时检查：先比便宜签名，变了才进单飞的重算 */
async function tick(): Promise<void> {
  if (!broadcaster || !hasClients()) return;
  if (publishing) return;   // 正在算：算完的那份已经是最新的
  if (lastInputs && (await workInputsSignature(workTickEnv.root, workTickEnv.now())) === lastInputs) return;
  await requestPublish();
}
const throttledPublish = createThrottle(() => { void requestPublish(); }, 1_000);
/** 有东西可能变了（任务、主助手、PR、看过）：节流 1s 重算，变了才推。reason="tick"（server 的 5s 定时）先比便宜签名 */
export function notifyWorkChanged(reason?: string): void {
  if (reason === "tick") { void tick().catch((e) => log(`work-items: tick 失败 ${e instanceof Error ? e.message : e}`)); return; }
  throttledPublish();
}
/** 测试用：等当前这一份算完 */
export function workPublishIdle(): Promise<void> { return publishing ?? Promise.resolve(); }
/** 测试用：直接走一次定时检查 / 一次重算（不经节流） */
export const __workTick = tick, __workPublish = requestPublish;
export function resetWorkPublishForTest(opts: { keepFrameAt?: boolean } = {}): void { lastSig = ""; lastInputs = ""; if (!opts.keepFrameAt) lastFrameAt = null; publishAgain = false; Object.assign(workPublishStats, { runs: 0, maxConcurrent: 0, active: 0 }); }
