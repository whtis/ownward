// 主助手对话的纯逻辑：一件事一块（旧 web/tasks.js asThreads）、每块的状态（asThreadState）、「新结论」、顶上状态条的计数与筛选。
// 服务端 src/work-items.ts 有同口径的 assistantGroups / assistantGroupState（看板投影 ask 卡用）；这里是界面那份，两边语义一致。
import type { AssistantActivity, AssistantMsg, AssistantState } from "../types.ts";

export type ThreadTurn = { key: string; user: AssistantMsg | null; items: AssistantMsg[]; lastTs: string };
export type Thread = { key: string; user: AssistantMsg | null; items: AssistantMsg[]; lastTs: string; turns: ThreadTurn[] };
export type ThreadInput = Omit<Thread, "turns"> & { turns?: ThreadTurn[] };
export type ThreadKey = "run" | "ask" | "done" | "bad";
export type AsFilter = "all" | "run" | "ask" | "new";
/** 派出去的那个任务现在怎样：pending = 等人批准 / 回答；其余照列表的口径 */
export type TaskLookup = (taskId: string) => "pending" | "running" | "done" | "failed" | "";

/** 计算每轮归属的事项根 key（服务端 src/assistant.ts threadParents、移动端 AssistantModel 同口径）：
 *  显式 threadId、ask_user 提交的 answers.askId、选角色卡 resolves、follow_task 同 taskId 均归入最早的一问 */
export function threadParents(msgs: readonly AssistantMsg[]) {
  const order = new Map<string, number>();
  const parent = new Map<string, string>();
  const askOwner = new Map<string, string>();
  const roleAskOwner = new Map<string, string>();
  const taskOwner = new Map<string, string>();
  const noteKey = (k: string) => { if (k && !order.has(k)) order.set(k, order.size); };
  const link = (child: string, cand: string | undefined) => {
    if (!child || !cand || child === cand || parent.has(child)) return;
    const ci = order.get(child), pi = order.get(cand);
    if (ci !== undefined && pi !== undefined && pi < ci) parent.set(child, cand);
  };
  for (const m of msgs) {
    if (m.divider) continue;
    const k = m.role === "user" ? m.id : m.replyTo || m.id;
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

/** 「新对话」：最后一条分隔线之后才是这一段对话。默认只画这一段——
 *  分隔线之后回来的旧结论（派出去的任务办完了）要连同它回应的整张旧卡片一起带进来，不然只剩一张没头的结论卡。
 *  earlier = 分隔线之前、没被带进来的条数（「查看更早」上写）；没有分隔线就整份照旧 */
export function currentConversation(msgs: readonly AssistantMsg[]): { messages: AssistantMsg[]; divider: AssistantMsg | null; earlier: number } {
  let at = -1;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].divider) { at = i; break; }
  if (at < 0) return { messages: [...msgs], divider: null, earlier: 0 };
  const pre = msgs.slice(0, at), after = msgs.slice(at + 1);
  const { rootOf } = threadParents(pre);
  const wantedRoots = new Set<string>();
  for (const m of after) {
    const ref = m.replyTo || m.threadId;
    if (ref && pre.some((p) => p.id === ref || p.replyTo === ref)) wantedRoots.add(rootOf(ref));
  }
  const pulled = wantedRoots.size
    ? pre.filter((m) => !m.divider && !m.report && wantedRoots.has(rootOf(m.role === "user" ? m.id : m.replyTo || m.id)))
    : [];
  return { messages: [...pulled, ...after], divider: msgs[at], earlier: at - pulled.length };
}

/** 一件事一张卡：同一件事的多轮提问、回复、派发与结论归入同一个根 key；按最近动静排，有新动静的沉到最下面 */
export function asThreads(st: Pick<AssistantState, "messages"> | null | undefined): Thread[] {
  const msgs = st?.messages || [];
  const { rootOf } = threadParents(msgs);
  const rawTurns = new Map<string, ThreadTurn>();
  for (const m of msgs) {
    if (m.divider) continue;   // 分隔线不成块：界面在它的位置单独画一条线（AssistantView）
    const k = m.role === "user" ? m.id : m.replyTo || m.id;
    let t = rawTurns.get(k);
    if (!t) rawTurns.set(k, (t = { key: k, user: null, items: [], lastTs: m.ts || "" }));
    if (m.role === "user") t.user = m; else t.items.push(m);
    if ((m.ts || "") > t.lastTs) t.lastTs = m.ts;
  }
  const groups = new Map<string, Thread>();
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

export function visibleTurnControls(state?: AssistantState | null, turnIds?: ReadonlySet<string>) {
  const all = state?.controls ?? (state?.control ? [state.control] : []);
  if (!turnIds) return all;
  const belongs = (id?: string) => !!id && turnIds.has(id);
  return all.map(({ active, queued, stalled }) => ({
    active: belongs(active?.messageId) ? active : undefined,
    queued: queued.filter(q => belongs(q.messageId)),
    stalled: belongs(stalled?.messageId) ? stalled : undefined,
  })).filter(c => c.active || c.queued.length || c.stalled);
}

const OUTCOME_BAD: Record<string, string> = { interrupted: "被停掉了", cancelled: "没有下发" };
/** 这一块现在什么状态：run 在跑 / ask 等你 / done 办完 / bad 出了问题 */
export function asThreadState(g: ThreadInput, st: AssistantState, task: TaskLookup = () => ""): { key: ThreadKey; label: string } {
  const busy = new Set(st.busy || []), orphans = new Set(st.orphans || []), resolved = new Set(st.resolvedAsks || []);
  const memberIds = new Set(g.turns?.length ? g.turns.map((t) => t.key) : [g.key]);
  const controls = visibleTurnControls(st, memberIds);
  if (controls.some(c => c.active?.waiting)) return { key: "ask", label: "本轮等待你决定" };
  if (controls.some(c => c.active)) return { key: "run", label: "本轮正在处理" };
  if (controls.some(c => c.stalled)) return { key: "bad", label: "有一轮卡在等待结果" };
  if (controls.some(c => c.queued.length)) return { key: "run", label: "消息排队中" };
  if ([...memberIds].some((id) => busy.has(id))) return st.breaker ? { key: "bad", label: "后台 AI 已暂停" } : { key: "run", label: "正在安排" };
  if ([...memberIds].some((id) => orphans.has(id))) return { key: "bad", label: "没处理完" };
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
  const lastSettled = g.turns?.length ? ([...g.turns].reverse().find((t) => t.items.length > 0) ?? g.turns[g.turns.length - 1]) : { items: g.items };
  const turnReports = lastSettled.items.filter((m) => m.report), turnLast = turnReports[turnReports.length - 1];
  if (turnLast) return turnLast.report!.outcome === "done" ? { key: "done", label: "有结论" } : { key: "bad", label: OUTCOME_BAD[turnLast.report!.outcome] || "没办成" };
  if (lastSettled.items.some((m) => m.error)) return { key: "bad", label: "出错了" };
  const reports = g.items.filter((m) => m.report), last = reports[reports.length - 1];
  if (last) return last.report!.outcome === "done" ? { key: "done", label: "有结论" } : { key: "bad", label: OUTCOME_BAD[last.report!.outcome] || "没办成" };
  if (!g.turns?.length && g.items.some((m) => m.error)) return { key: "bad", label: "出错了" };
  return { key: "done", label: "已回复" };
}

/** 多轮卡片里前序已收口轮次能否自动折叠：后面已有带回复的新轮次才折；在跑、待答、出错、异常结论一律不折（规则 12：失败不许折没） */
export function turnAutoFoldable(turn: ThreadTurn, st: AssistantState, hasLaterReply: boolean, task: TaskLookup = () => ""): boolean {
  if (!hasLaterReply) return false;
  return asThreadState({ key: turn.key, user: turn.user, items: turn.items, lastTs: turn.lastTs }, st, task).key === "done";
}

/** 前序折叠轮次的一行摘要：这轮说了什么 + 收口状态 */
export function turnFoldSummary(turn: ThreadTurn): { prompt: string; status: "有结论" | "已派工" | "已回复" } {
  const raw = String(turn.user?.text || "").replace(/^我的选择：\s*/m, "").replace(/\s+/g, " ").trim();
  const prompt = raw.length > 64 ? `${raw.slice(0, 64)}…` : raw;
  const status = turn.items.some((m) => m.report?.outcome === "done") ? "有结论" : turn.items.some((m) => m.dispatch) ? "已派工" : "已回复";
  return { prompt, status };
}

/** 续聊引用条显示的卡片短标题（取首问第一行） */
export function threadBriefTitle(g: Pick<ThreadInput, "user" | "items">): string {
  const line = String(g.user?.text || g.items[0]?.text || "").split("\n").map((s) => s.trim()).find(Boolean) || "";
  return line.length > 44 ? `${line.slice(0, 44)}…` : line;
}

/** 卡片是否已手动收口（若之后有新回复/新结论且 lastTs > archivedAt，则自动复活回案头） */
export function isThreadArchived(g: Pick<ThreadInput, "key" | "lastTs">, st?: Pick<AssistantState, "archivedThreads"> | null): boolean {
  const at = st?.archivedThreads?.[g.key];
  return !!at && (!g.lastTs || g.lastTs <= at);
}

/** 这次打开之前看到哪了（seenAt）：之后回来的结论标「新结论」 */
export const asIsNew = (g: Thread, seenAt: string) => !!seenAt && g.items.some((m) => m.report && (m.ts || "") > seenAt);

/** 是否属于「未读新结论」：上次离开后回来的结论，或关联看板「有结果」卡片尚未标为已读（已收口或本次已看过的不再标新） */
export function asIsUnreadNew(
  g: Thread,
  seenAt: string,
  unreadTaskIds?: ReadonlySet<string>,
  st?: Pick<AssistantState, "archivedThreads"> | null,
  localSeenKeys?: ReadonlySet<string>,
): boolean {
  if (localSeenKeys?.has(g.key)) return false;
  if (isThreadArchived(g, st)) return false;
  if (asIsNew(g, seenAt)) return true;
  if (!unreadTaskIds?.size) return false;
  return threadTaskIds(g).some((id) => unreadTaskIds.has(id));
}

export function asCounts(
  threads: Thread[],
  st: AssistantState,
  seenAt: string,
  task?: TaskLookup,
  unreadTaskIds?: ReadonlySet<string>,
  localSeenKeys?: ReadonlySet<string>,
) {
  const n = { all: threads.length, run: 0, ask: 0, new: 0 };
  for (const g of threads) {
    const k = asThreadState(g, st, task).key;
    if (k === "run") n.run++;
    if (k === "ask") n.ask++;
    if (asIsUnreadNew(g, seenAt, unreadTaskIds, st, localSeenKeys)) n.new++;
  }
  return n;
}
export function asFiltered(
  threads: Thread[],
  st: AssistantState,
  f: AsFilter,
  seenAt: string,
  task?: TaskLookup,
  unreadTaskIds?: ReadonlySet<string>,
  localSeenKeys?: ReadonlySet<string>,
): Thread[] {
  return f === "all"
    ? threads
    : threads.filter((g) => (f === "new" ? asIsUnreadNew(g, seenAt, unreadTaskIds, st, localSeenKeys) : asThreadState(g, st, task).key === f));
}

/** 卡片摘要（方案 B 双栏 Bento 瓷砖 2–3 行预览）：优先最近结论 / 助手答复 / 派发说明 / 原话 */
export function threadSummaryText(g: Pick<ThreadInput, "user" | "items">): string {
  for (let i = g.items.length - 1; i >= 0; i--) {
    const m = g.items[i]!;
    if (m.report && m.text?.trim()) return m.text.replace(/\s+/g, " ").trim();
  }
  for (let i = g.items.length - 1; i >= 0; i--) {
    const m = g.items[i]!;
    if (m.ask?.instruction?.trim()) return m.ask.instruction.replace(/\s+/g, " ").trim();
    if (m.askUser?.questions?.length) return m.askUser.questions.map((q) => q.question).join(" · ");
    if (m.roleProposal?.description?.trim()) return m.roleProposal.description.replace(/\s+/g, " ").trim();
    if (m.text?.trim()) return m.text.replace(/\s+/g, " ").trim();
  }
  return String(g.user?.text || "").replace(/\s+/g, " ").trim();
}

/** 卡片归属角色/项目芯片（取最近一次结论或派发的角色与项目） */
export function threadPrimaryRole(g: Pick<ThreadInput, "items">): { name: string; project: string } | null {
  for (let i = g.items.length - 1; i >= 0; i--) {
    const m = g.items[i]!;
    if (m.report && (m.report.roleName || m.report.project)) {
      return { name: m.report.roleName || m.report.project || "", project: m.report.project || "" };
    }
    if (m.dispatch && (m.dispatch.roleName || m.dispatch.project)) {
      return { name: m.dispatch.roleName || m.dispatch.project || "", project: m.dispatch.project || "" };
    }
  }
  return null;
}

/** 卡片关联的任务 ID（去重，用于从主页直接跳转或同步标为已读） */
export function threadTaskIds(g: Pick<ThreadInput, "items">): string[] {
  const ids = new Set<string>();
  for (const m of g.items) {
    if (m.dispatch?.taskId) ids.add(m.dispatch.taskId);
    if (m.report?.taskId) ids.add(m.report.taskId);
  }
  return [...ids];
}

/** Shift 定时异常/告警卡关联的最近执行任务 ID（用于直达例行执行会话，不计入主助手派发未读结论） */
export function threadShiftTaskId(g: Pick<ThreadInput, "items">): string {
  for (let i = g.items.length - 1; i >= 0; i--) {
    const tid = g.items[i]?.shift?.taskId;
    if (tid) return tid;
  }
  return "";
}

/** 方案 B 双栏 Bento 分组与排序：待拍板/异常/进行中/未读新结论/未收口置顶，已手动收口（archived）归入已收口分组 */
export function splitBentoThreads(
  threads: readonly Thread[],
  st: AssistantState,
  seenAt: string,
  task: TaskLookup = () => "",
  unreadTaskIds?: ReadonlySet<string>,
  localSeenKeys?: ReadonlySet<string>,
): { active: Thread[]; settled: Thread[] } {
  const rank = (g: Thread): number => {
    const k = asThreadState(g, st, task).key;
    if (k === "ask") return 0;
    if (k === "run") return 2;
    if (isThreadArchived(g, st)) return 5;
    if (k === "bad") return 1;
    return asIsUnreadNew(g, seenAt, unreadTaskIds, st, localSeenKeys) ? 3 : 4;
  };
  const byOrder = (a: Thread, b: Thread) => {
    const ra = rank(a), rb = rank(b);
    if (ra !== rb) return ra - rb;
    return a.lastTs > b.lastTs ? -1 : a.lastTs < b.lastTs ? 1 : 0;
  };
  const active: Thread[] = [];
  const settled: Thread[] = [];
  for (const g of threads) {
    if (rank(g) <= 4) active.push(g);
    else settled.push(g);
  }
  active.sort(byOrder);
  settled.sort(byOrder);
  return { active, settled };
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
  const msgs = st?.messages || [];
  const { rootOf } = threadParents(msgs);
  const turnKeys = new Set(msgs.filter((m) => !m.divider).map((m) => (m.role === "user" ? m.id : m.replyTo || m.id)));
  for (const a of acts) {
    if (!a.replyTo || !turnKeys.has(a.replyTo)) { if (otherInWindow(a, now)) other.push(a); continue; }
    const root = rootOf(a.replyTo);
    const l = byThread.get(root);
    if (l) l.push(a); else byThread.set(root, [a]);
  }
  const byStart = (a: AssistantActivity, b: AssistantActivity) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0);
  for (const l of byThread.values()) l.sort(byStart);
  other.sort(byStart);
  return { byThread, other };
}

/** 卡内某一轮挂哪些了解情况：按各自 turn.key 归位；卡片级没对上子轮的落首轮 */
export function activityForTurn(list: readonly AssistantActivity[] | undefined, turnKey: string, isFirstTurn: boolean, turnKeys: ReadonlySet<string>): AssistantActivity[] {
  if (!list?.length) return [];
  return list.filter((a) => a.replyTo === turnKey || (isFirstTurn && !turnKeys.has(a.replyTo)));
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

/** 卡还在等你：没在卡上提交、卡之后同一件事（或未显式归属别卡的新话）也没再说过话 */
export function askWaiting(m: Pick<AssistantMsg, "askUser" | "ts" | "replyTo" | "threadId">, msgs: readonly Pick<AssistantMsg, "role" | "ts" | "delivery" | "threadId">[]): boolean {
  if (!m.askUser || m.askUser.answer) return false;
  const owner = m.threadId || m.replyTo || "";
  return !msgs.some((u) => u.role === "user" && !u.delivery && (u.ts || "") > (m.ts || "") && (!u.threadId || !owner || u.threadId === owner));
}
