// 主助手对话的纯逻辑：一件事一块（旧 web/tasks.js asThreads）、每块的状态（asThreadState）、「新结论」、顶上状态条的计数与筛选。
// 服务端 src/work-items.ts 有同口径的 assistantGroups / assistantGroupState（看板投影 ask 卡用）；这里是界面那份，两边语义一致。
import type { AssistantActivity, AssistantMsg, AssistantState } from "../types.ts";

export type Thread = { key: string; user: AssistantMsg | null; items: AssistantMsg[]; lastTs: string };
export type ThreadKey = "run" | "ask" | "done" | "bad";
export type AsFilter = "all" | "run" | "ask" | "new";
/** 派出去的那个任务现在怎样：pending = 等人批准 / 回答；其余照列表的口径 */
export type TaskLookup = (taskId: string) => "pending" | "running" | "done" | "failed" | "";

/** 「新对话」：最后一条分隔线之后才是这一段对话。默认只画这一段——
 *  分隔线之后回来的旧结论（派出去的任务办完了）要连同它回应的那一问一起带进来，不然只剩一张没头的结论卡。
 *  earlier = 分隔线之前、没被带进来的条数（「查看更早」上写）；没有分隔线就整份照旧 */
export function currentConversation(msgs: readonly AssistantMsg[]): { messages: AssistantMsg[]; divider: AssistantMsg | null; earlier: number } {
  let at = -1;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].divider) { at = i; break; }
  if (at < 0) return { messages: [...msgs], divider: null, earlier: 0 };
  const after = msgs.slice(at + 1), wanted = new Set(after.map((m) => m.replyTo).filter(Boolean) as string[]);
  const pulled = msgs.slice(0, at).filter((m) => wanted.has(m.id) || (!!m.replyTo && wanted.has(m.replyTo) && !m.report));
  return { messages: [...pulled, ...after], divider: msgs[at], earlier: at - pulled.length };
}

/** 回复都带 replyTo（那一问的 id）；问题本身已不在窗口里的（太早被截掉）单独成块。块按最近动静排，刚回结论的沉到最下面 */
export function asThreads(st: Pick<AssistantState, "messages"> | null | undefined): Thread[] {
  const groups = new Map<string, Thread>();
  for (const m of st?.messages || []) {
    if (m.divider) continue;   // 分隔线不成块：界面在它的位置单独画一条线（AssistantView）
    const key = m.role === "user" ? m.id : m.replyTo || m.id;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, user: null, items: [], lastTs: m.ts || "" }));
    if (m.role === "user") g.user = m; else g.items.push(m);
    if ((m.ts || "") > g.lastTs) g.lastTs = m.ts;
  }
  return [...groups.values()].sort((a, b) => (a.lastTs < b.lastTs ? -1 : a.lastTs > b.lastTs ? 1 : 0));
}

const OUTCOME_BAD: Record<string, string> = { interrupted: "被停掉了", cancelled: "没有下发" };
/** 这一块现在什么状态：run 在跑 / ask 等你 / done 办完 / bad 出了问题 */
export function asThreadState(g: Thread, st: AssistantState, task: TaskLookup = () => ""): { key: ThreadKey; label: string } {
  const busy = new Set(st.busy || []), orphans = new Set(st.orphans || []), resolved = new Set(st.resolvedAsks || []);
  const current = st.control?.active;
  if (current?.messageId === g.key) return current.waiting ? { key: "ask", label: "本轮等待你决定" } : { key: "run", label: "本轮正在处理" };
  if (st.control?.stalled?.messageId === g.key) return { key: "bad", label: "有一轮卡在等待结果" };
  if (st.control?.queued.some((entry) => entry.messageId === g.key)) return { key: "run", label: "消息排队中" };
  if (busy.has(g.key)) return st.breaker ? { key: "bad", label: "后台 AI 已暂停" } : { key: "run", label: "正在安排" };
  if (orphans.has(g.key)) return { key: "bad", label: "没处理完" };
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
  if (open.some((m) => task(m.dispatch!.taskId) === "pending")) return { key: "ask", label: "等你处理" };
  if (open.length) return { key: "run", label: "在跑" };
  const reports = g.items.filter((m) => m.report), last = reports[reports.length - 1];
  if (last) return last.report!.outcome === "done" ? { key: "done", label: "有结论" } : { key: "bad", label: OUTCOME_BAD[last.report!.outcome] || "没办成" };
  if (g.items.some((m) => m.error)) return { key: "bad", label: "出错了" };
  return { key: "done", label: "已回复" };
}

/** 这次打开之前看到哪了（seenAt）：之后回来的结论标「新结论」 */
export const asIsNew = (g: Thread, seenAt: string) => !!seenAt && g.items.some((m) => m.report && (m.ts || "") > seenAt);

export function asCounts(threads: Thread[], st: AssistantState, seenAt: string, task?: TaskLookup) {
  const n = { all: threads.length, run: 0, ask: 0, new: 0 };
  for (const g of threads) { const k = asThreadState(g, st, task).key; if (k === "run") n.run++; if (k === "ask") n.ask++; if (asIsNew(g, seenAt)) n.new++; }
  return n;
}
export function asFiltered(threads: Thread[], st: AssistantState, f: AsFilter, seenAt: string, task?: TaskLookup): Thread[] {
  return f === "all" ? threads : threads.filter((g) => (f === "new" ? asIsNew(g, seenAt) : asThreadState(g, st, task).key === f));
}

/** 结论默认只露第一段（≤400 字），点开看全文 */
export function reportFold(text: string): { short: string; folded: boolean } {
  const full = String(text || ""), first = full.split(/\n\s*\n/)[0], short = first.length > 400 ? `${first.slice(0, 400)}…` : first;
  return { short, folded: short.length < full.trim().length };
}

/** 看板上 ask 卡的 id 是 `as:<那一问的 id>`，点开就定位到那一块 */
export const askKeyOf = (itemId: string | null | undefined): string => (itemId && itemId.startsWith("as:") ? itemId.slice(3) : "");

// ---- 「了解情况」：主助手回答前问了哪些角色（/api/assistant 的 activity；老 daemon 没有这个字段 = 没问过谁） ----

/** 「其他了解情况」块的时间窗 = 服务端等迟到答复的上限（src/consult-role.ts LATE_GIVE_UP_MS，2 小时）：
 *  过了这个点服务端也不再等这条的答复，它不会再有新动静，就不必挂在对话最末。web 引不了服务端常量，改那边要跟着改这里 */
export const OTHER_WINDOW_MS = 2 * 3600_000;
const otherInWindow = (a: AssistantActivity, now: number): boolean => {
  if (a.state === "running") return true;
  // 超时后迟到的答复：endedAt 是超时那一刻，答复真正到的是 lateAt——按它算，不然超时 1.9 小时后才到的答复只露几分钟
  const end = Date.parse(a.lateAt || a.endedAt || a.startedAt);
  return Number.isFinite(end) ? now - end <= OTHER_WINDOW_MS : true;   // 时间解不出：宁可留着（不许悄悄少一条）
};

/** 每一块（Thread.key）挂哪些 consult，按 startedAt 正序：replyTo 对得上某一块 key 的挂那一块。
 *  replyTo 为空（服务端解不出是哪句）、或指向的那一问和它的回话都不在窗口里的，统一进 other（「其他了解情况」块，画在对话最末、
 *  输入框之前）。不借「正在安排」的那句：那句不忙了这些 consult（含失败的）就没处挂、整条消失，违背「失败不许折没」（DESIGN 原则 10）。
 *  other 限时间窗（OTHER_WINDOW_MS）：在问的（running）一律收；已结束的只收最后动静（迟到答复的 lateAt，否则 endedAt，再没有就 startedAt）在窗口内的——
 *  否则对不上哪一问的旧 consult 会一直挂在对话最末，直到掉出服务端最近 50 条。按块挂上的不受这条影响。now 可注入（测试用） */
export function activityByThread(st: Pick<AssistantState, "messages" | "activity"> | null | undefined, now: number = Date.now()): { byThread: Map<string, AssistantActivity[]>; other: AssistantActivity[] } {
  const byThread = new Map<string, AssistantActivity[]>(), other: AssistantActivity[] = [];
  const acts = Array.isArray(st?.activity) ? st!.activity : [];
  if (!acts.length) return { byThread, other };
  const keys = new Set((st?.messages || []).map((m) => (m.role === "user" ? m.id : m.replyTo || m.id)));
  for (const a of acts) {
    if (!a.replyTo || !keys.has(a.replyTo)) { if (otherInWindow(a, now)) other.push(a); continue; }
    const l = byThread.get(a.replyTo);
    if (l) l.push(a); else byThread.set(a.replyTo, [a]);
  }
  const byStart = (a: AssistantActivity, b: AssistantActivity) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0);
  for (const l of byThread.values()) l.sort(byStart);
  other.sort(byStart);
  return { byThread, other };
}

export type ConsultTone = "run" | "done" | "bad";
/** 一条 consult 的状态字。颜色（DESIGN 原则 5）：失败、没等到用危险色（tone=bad），其余一律 tertiary；超时不是「需要你」，不用暖色。
 *  超时之后（late）才有结果的：state 仍是 timeout，按那次命令的 outcome 分——done =「超时后已答」，其它（含不再等了）=「没等到」。
 *  running 的计时另画（consultElapsed），这里只给前缀 */
export function consultStatus(a: Pick<AssistantActivity, "state" | "late" | "outcome">): { tone: ConsultTone; label: string } {
  switch (a.state) {
    case "running": return { tone: "run", label: "正在问" };
    case "answered": return { tone: "done", label: a.late ? "超时后已答" : "已答" };
    case "timeout":
      if (!a.late) return { tone: "done", label: "超时，答复会稍后送到" };
      return a.outcome === "done" ? { tone: "done", label: "超时后已答" } : { tone: "bad", label: "没等到" };
    case "failed": return { tone: "bad", label: "失败" };
    default: return { tone: "done", label: "" };
  }
}
/** 答复正文按 markdown 画：答上了的（含超时后迟到的答复）；其余（超时 / 失败的一句原因）是纯文本 */
export const consultAnswerIsMd = (a: Pick<AssistantActivity, "state" | "late">): boolean => a.state === "answered" || (a.state === "timeout" && !!a.late);

/** 折起来那一行的计数：bad = 失败 + 没等到（危险色，规则 10 不许折没）；timeout = 超时了、迟到的答复还没到 */
export function consultTally(list: Pick<AssistantActivity, "state" | "late" | "outcome">[]): { bad: number; timeout: number } {
  let bad = 0, timeout = 0;
  for (const a of list) { if (consultStatus(a).tone === "bad") bad++; else if (a.state === "timeout" && !a.late) timeout++; }
  return { bad, timeout };
}

/** running 的已用时长（毫秒）：now - startedAt，时间解析不出给 0；结束了的用 endedAt - startedAt */
export function consultElapsed(a: Pick<AssistantActivity, "state" | "startedAt" | "endedAt">, now: number): number {
  const s = Date.parse(a.startedAt), e = a.state === "running" ? now : Date.parse(a.endedAt || "");
  return Number.isFinite(s) && Number.isFinite(e) ? Math.max(0, e - s) : 0;
}

type Tr = (key: string, ...args: Array<string | number>) => string;
const zh: Tr = (key, ...args) => key.replace(/\{(\d+)\}/g, (m, i) => (args[Number(i)] !== undefined ? String(args[Number(i)]) : m));
/** 计时文字：「12 秒」「1 分 20 秒」「1 小时 5 分」（秒级跳动，所以分钟档也带秒） */
export function elapsedText(ms: number, tr: Tr = zh): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return tr("{0} 秒", sec);
  if (sec < 3600) return tr("{0} 分 {1} 秒", Math.floor(sec / 60), sec % 60);
  return tr("{0} 小时 {1} 分", Math.floor(sec / 3600), Math.floor((sec % 3600) / 60));
}

/** 问题的前一子句（一行里只放这么多，全文点开看）：按中英文标点 / 换行切第一段，切不出就整句 */
export function questionHead(q: string): string {
  const s = String(q || "").trim(), head = s.split(/[，。；！？,;!?\n]/)[0].trim();
  return head || s;
}

/** 角色名去重、按出现顺序：折叠行「问了 ERP、web-portal」与输入框上方「正在问 ERP…」共用 */
export function consultRoles(list: Pick<AssistantActivity, "roleName" | "roleId">[]): string[] {
  return [...new Set(list.map((a) => a.roleName || a.roleId).filter(Boolean))];
}

/** 输入框上方那一行：现在还在问的角色（整份 activity，不分块） */
export const runningRoles = (st: Pick<AssistantState, "activity"> | null | undefined): string[] =>
  consultRoles((Array.isArray(st?.activity) ? st!.activity : []).filter((a) => a.state === "running").sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0)));

// ---- ask_user 卡：主会话派活前一次问清的几道题（服务端 src/ask-ledger.ts；看板口径 src/work-items.ts askWaiting） ----

/** 卡还在等你：没在卡上提交、卡之后你也没再说过话（直接打字回答也算回了，卡照样能点） */
export function askWaiting(m: Pick<AssistantMsg, "askUser" | "ts">, msgs: readonly Pick<AssistantMsg, "role" | "ts" | "delivery">[]): boolean {
  return !!m.askUser && !m.askUser.answer && !msgs.some((u) => u.role === "user" && !u.delivery && (u.ts || "") > (m.ts || ""));
}
