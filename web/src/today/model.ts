// 「今日」页的纯逻辑（不碰 DOM、不碰 signal，today/model.test.ts 直接测）。
// W6（DESIGN.md §7「今日页」）：今日页是「当天的切面」——左栏 需要你（与工作页同一份数据：workItems 的 needs-you 代表条 + pending Decision）
// → 待你审的草稿（同一 routine 只留最新一张）→ 助理观察；右栏 日程 → 项目（只列有动静的）→ 今天已收口（当天 done 的工作项）。
// 行动项 / 预制草稿 / 货架 / Routine 这几段是 旧 web/today.js 的原样移植（移动端 TodayModel.kt / .swift 同一张表，别随手改口径）。
import type { ActionView, DecisionView, MeetingView, ProactiveRuleView, RoutineCard, ShelfItemView, StewardView, TodayShiftView, WorkItem } from "../types.ts";
import { clipTitle, needsYouWork } from "../work/list-model.ts";
import { assistantName } from "../state/assistant-name.ts";

/* ---------------- 行动项 ---------------- */

/** 任务类：会话里的工具审批 / 提问（perm:<taskId>:<requestId>，现在由 Decision 承载）。
 *  它们在工作页「等你」列有完整上下文和答复入口，今日页再摆一份只会让人在两处处理同一件事。 */
export function isTaskClass(a: Pick<ActionView, "id">): boolean {
  return a.id.startsWith("perm:");
}

/** V4 已移除旧 routines 引擎：遗留的 routine:* 行动项不再进入行动卡列表（草稿由 /api/report-drafts 承载） */
export function isLegacyRoutine(a: Pick<ActionView, "id">): boolean {
  return a.id.startsWith("routine:");
}

/** 今日页「需要你处理」的行动项：open / snoozed，去掉任务类与旧 routine 行动项；审批类（演进等上线批准）排前面，其余保持服务端顺序 */
export function todayActions(list: readonly ActionView[]): ActionView[] {
  const open = list.filter((a) => (a.state === "open" || a.state === "snoozed") && !isTaskClass(a) && !isLegacyRoutine(a));
  return open.map((a, i) => ({ a, i })).sort((x, y) => (x.a.kind === "approve" ? 0 : 1) - (y.a.kind === "approve" ? 0 : 1) || x.i - y.i).map((x) => x.a);
}

export const KIND_LABEL: Record<string, string> = { reply: "回复", review: "Review", approve: "审批", follow_up: "跟进", decide: "决定" };

export type BatchState = "resolved" | "dismissed" | "snoozed";
/** 单卡与批处理同一个接口：ids 优先（服务端一次写盘）。snoozeMin 由调用方算（「推迟到明天」= 到明天 09:00 的分钟数，见 snoozeUntilTomorrowMin） */
export function actionStateBody(ids: string | readonly string[], state: BatchState, snoozeMin = 120): { id?: string; ids?: string[]; state: BatchState; snoozeMin: number } {
  return typeof ids === "string" ? { id: ids, state, snoozeMin } : { ids: [...ids], state, snoozeMin };
}
/** 「推迟到明天」：从 daemon 时区的此刻（HH:MM）到明天 09:00 的分钟数（跨夏令时的一小时误差不值得为它读整张时区表） */
export function snoozeUntilTomorrowMin(nowHm: string): number {
  const m = /^(\d{1,2}):(\d{2})/.exec(nowHm);
  const cur = m ? Number(m[1]) * 60 + Number(m[2]) : 0;
  return 24 * 60 - cur + 9 * 60;
}

/** 勾完之后被别处收掉的不再算选中，免得计数和实际提交对不上 */
export function prunePicked(picked: ReadonlySet<string>, open: readonly ActionView[]): Set<string> {
  const live = new Set(open.map((a) => a.id));
  return new Set([...picked].filter((id) => live.has(id)));
}

/** 像是「出了问题、值得查一下根因」的行动项（与 src/actions.ts isInvestigable 同一条规则，服务端也拦） */
export function investigable(a: Pick<ActionView, "source" | "kind" | "title" | "reason">): boolean {
  if (a.source === "assistant") return false;
  const text = `${a.title || ""} ${a.reason || ""}`;
  return a.kind === "follow_up" || /\bCI\b/.test(text) || /失败|crash/i.test(text);
}

/** routine 草稿行动：id 形如 routine:<routineId>:<YYYY-MM-DD> */
export function routineRef(id: string): { id: string; date: string } | null {
  const m = id.match(/^routine:(.+):(\d{4}-\d{2}-\d{2})$/);
  return m ? { id: m[1], date: m[2] } : null;
}
export function vetRef(a: Pick<ActionView, "id" | "source" | "ref">): string {
  if (a.source === "vet" || a.ref?.vet_id || a.id.startsWith("vet:")) return a.ref?.vet_id || a.id.replace(/^vet:/, "");
  return "";
}
/** 周目标确认（src/memory.ts：memory:goals:<week>）：归「待你审的草稿」，给「打开笔记 / 本周不提醒」 */
export const isGoalsAction = (a: Pick<ActionView, "id">) => a.id.startsWith("memory:goals:");

/* ---------------- 需要你（与工作页同一份数据） ---------------- */

/** 服务端 A 块正在给 WorkItem 加 headline（模型一句话）与 family（同一原话 24h 内重复派发的家族，代表条 latest=true）；
 *  合并前这里按结构读、缺了就退回：没 headline 用原话前 24 字（DESIGN §10），没 family 就当每条都是代表条 */
export type FamilyBrief = { latest?: boolean; n?: number; count?: number };
export type WorkItemX = WorkItem & { headline?: string; family?: FamilyBrief };
const clip = (s: string, n: number) => { const v = String(s || "").replace(/\s+/g, " ").trim(); const cs = Array.from(v); return cs.length > n ? `${cs.slice(0, n).join("")}…` : v; };
export function itemHeadline(it: Pick<WorkItemX, "headline" | "title">): string {
  return String(it.headline || "").trim() || clipTitle(it.title, 24);   // 和工作页同一套截法（不劈开标识符，A1）
}
export function familyCount(it: Pick<WorkItemX, "family">): number {
  const f = it.family;
  const n = f?.n ?? f?.count;
  return typeof n === "number" && n > 1 ? n : 1;
}
/** 代表条：没 family 字段 = 单条；有 family 只取 latest === true 的那一条 */
export function isFamilyLatest(it: Pick<WorkItemX, "family">): boolean {
  return it.family ? it.family.latest === true : true;
}
const sessionOf = (it: Pick<WorkItem, "id" | "links">) => it.links?.sessionId || it.id;

export type NeedCard =
  | { kind: "decision"; key: string; d: DecisionView; item: WorkItemX | null }
  | { kind: "pr"; key: string; item: WorkItemX }
  | { kind: "item"; key: string; item: WorkItemX }
  | { kind: "action"; key: string; a: ActionView };

/**
 * 「需要你」= workItems 里 needs-you 的代表条 × pendingDecisions × 行动项，合并去重：
 * 同一 sessionId 只一张——有 pending Decision 的那件事画成 Decision 卡（三个键），其余按服务端的 kind / acts 分成 可发布 / PR / 其它；
 * 没对上工作项的 Decision 也要画（它是真的在等你，不能因为看板没它就藏起来）；行动项去掉 routine 草稿与周目标（它们在「待你审的草稿」）。
 * 顺序：Decision 按等待时长（先来的先答）→ 工作项按服务端顺序 → 行动项（审批类在前）。
 */
export function needsYou(items: readonly WorkItemX[] | null | undefined, decisions: readonly DecisionView[], actions: readonly ActionView[]): NeedCard[] {
  const out: NeedCard[] = [];
  // 工作这一半和轨徽标、工作页是同一个函数（list-model needsYouWork），计数不各算一份
  for (const w of needsYouWork(items as WorkItemX[] | null | undefined, decisions)) {
    if (w.decision) { out.push({ kind: "decision", key: `d:${w.decision.id}`, d: w.decision, item: w.item }); continue; }
    const it = w.item!;
    if (it.kind === "pr") out.push({ kind: "pr", key: `w:${it.id}`, item: it });
    else out.push({ kind: "item", key: `w:${it.id}`, item: it });
  }
  // 同一张决策卡已经桥成拍板 Decision（kernel/approval/signoff.ts）：画 Decision 那张（同样的键、进坞），行动卡不再重复摆
  const bridged = signoffActionIds(decisions);
  // 任务失败 / 结果待确认的行动卡（daemon reap 开的 task-fail:<id> / runner-uncertain:<id>）：这件事还在看板上，就以看板那张为准——
  // 否则同一个失败在「工作」和「行动项」里各数一次，看板按 24h 老化了它还挂在今日页（W8 A3）
  const onBoard = new Set((items || []).map((it) => it.id));
  const dupOfBoard = (a: ActionView) => /^(task-fail|runner-uncertain):/.test(a.id) && !!a.ref?.task_id && onBoard.has(a.ref.task_id);
  for (const a of todayActions(actions)) if (!routineRef(a.id) && !isGoalsAction(a) && !bridged.has(a.id) && !dupOfBoard(a)) out.push({ kind: "action", key: `a:${a.id}`, a });
  return out;
}

/** 超过 7 天没动的行动项（updatedAt）折进默认收起的「更早的行动项 · n」组，不算进「需要你 n」（W8 A3） */
export const ACTION_FRESH_MS = 7 * 86_400_000;
export function staleAction(a: Pick<ActionView, "updatedAt" | "createdAt">, now: number): boolean {
  const at = Date.parse(a.updatedAt || a.createdAt);
  return Number.isFinite(at) && now - at > ACTION_FRESH_MS;
}
/** 今日页「需要你」整段：上面的卡（needsYou 去掉更早的行动项）、更早的行动项、7 天没动静的 PR（工作页同一个「PR · n」组），
 *  和标题 / 副标题的计数：work = 工作卡（Decision + 工作项，等于工作页「需要你」与轨徽标），vets = 论证，actions = 其余行动项 */
export type NeedsSummary = { cards: NeedCard[]; older: ActionView[]; prs: WorkItemX[]; work: number; actions: number; vets: number };
export function needsSummary(items: readonly WorkItemX[] | null | undefined, decisions: readonly DecisionView[], actions: readonly ActionView[], now: number): NeedsSummary {
  const cards: NeedCard[] = [], older: ActionView[] = [];
  let work = 0, acts = 0, vets = 0;
  for (const c of needsYou(items, decisions, actions)) {
    if (c.kind !== "action") { cards.push(c); work++; continue; }
    if (staleAction(c.a, now)) { older.push(c.a); continue; }
    cards.push(c);
    if (vetRef(c.a)) vets++; else acts++;
  }
  const prs = (items || []).filter((it) => (it.aged === "pr" || it.kind === "pr") && !it.seen && isFamilyLatest(it)).sort((a, b) => b.lastAt - a.lastAt);
  return { cards, older, prs, work, actions: acts, vets };
}
/** 副标题「工作 a · 行动项 b · 论证 c」：只写非零项（每段单独一条，界面词典按整串命中） */
export function needsBreakdown(s: Pick<NeedsSummary, "work" | "actions" | "vets">): [string, number][] {
  return ([["工作 {0}", s.work], ["行动项 {0}", s.actions], ["论证 {0}", s.vets]] as [string, number][]).filter(([, n]) => n > 0);
}
/** 独立「今日 → 总览」画非工作类行动项 + 静默折叠的 GitHub PR（PR 不占工作侧栏待处理，留在今日安静查看） */
export function personalNeeds(s: NeedsSummary): NeedsSummary {
  const cards = s.cards.filter((c) => c.kind === "action");
  return { cards, older: s.older, prs: s.prs, work: 0, actions: s.actions, vets: s.vets };
}

/** pending 的拍板 Decision 背后的 Action id（actionId；老 daemon 没这个字段时看 requestId = action:<id>，与服务端 actionIdOf 同一条） */
export function signoffActionIds(decisions: readonly Pick<DecisionView, "kind" | "state" | "requestId" | "actionId">[]): Set<string> {
  const ids = new Set<string>();
  for (const d of decisions) {
    if (d.state !== "pending" || d.kind !== "signoff") continue;
    const id = d.actionId || (d.requestId.startsWith("action:") ? d.requestId.slice("action:".length) : "");
    if (id) ids.add(id);
  }
  return ids;
}

/** Decision 卡的一句标题：「<角色> 想运行 <命令>」/「<角色> 想用 <工具>」/「<角色> 在问你：…」。body 另给，界面用等宽芯片画 */
export function decisionTitle(d: Pick<DecisionView, "kind" | "subject">, who: string): { lead: string; args: string[]; body: string } {
  if (d.kind === "signoff") return { lead: "需要你拍板：{0}", args: [clip(d.subject.brief || d.subject.question || "待确认的事项", 60)], body: "" };
  if (d.kind === "question") return { lead: "{0} 在问你：{1}", args: [who, clip(d.subject.question || d.subject.brief || "", 48)], body: "" };
  if (d.kind === "bash") return { lead: "{0} 想运行", args: [who], body: clip(d.subject.command || d.subject.brief || "", 60) };
  return { lead: "{0} 想用 {1}", args: [who, d.subject.toolName || "tool"], body: clip(String(d.subject.brief || "").replace(/^[^:]+:\s*/, ""), 60) };
}
/** 服务端每条 Decision 都带 rememberLimit（src/contract/decisions.ts）；前端的手抄子集还没收这个字段，这里按可选读 */
export type DecisionX = DecisionView & { rememberLimit?: "none" | "session" | "any" };
/** Decision 卡的理由行：事名 · 第 n 轮（流水线在跑的那一段）· 高危 / 策略的话 · 等了多久（waited 由调用方按 ageText 算好） */
export function decisionWhy(d: Pick<DecisionX, "policy" | "rememberLimit">, item: WorkItemX | null, waited: string): string[] {
  const parts: string[] = [];
  if (item) parts.push(itemHeadline(item));
  const cur = item?.nodes.find((n) => n.state === "running" || n.state === "waiting");
  if (cur?.n) parts.push(`第 ${cur.n} 轮`);
  if (d.rememberLimit === "session") parts.push("高危");
  const why = d.policy?.why?.trim();
  if (why) parts.push(clip(why, 40));
  if (waited) parts.push(waited);
  return parts;
}
/** 三个键能不能用（DESIGN §9.5：灰掉的要写一句为什么）。本任务：rememberLimit none 不能记；提问没有允许 / 拒绝，只有去答 / 跳过 */
export function decisionKeyState(d: Pick<DecisionX, "kind" | "rememberLimit">): { allow: boolean; session: boolean; sessionWhy: string } {
  if (d.kind === "question" || d.kind === "signoff") return { allow: false, session: false, sessionWhy: "" };
  const limit = d.rememberLimit || "none";
  return { allow: true, session: limit !== "none", sessionWhy: limit === "none" ? "这一类记不住，请按次确认" : "" };
}

/** 卡头字形（DESIGN §5）：Decision 锁 / 提问 半圆；PR 分叉；可发布 勾；行动项 回复·跟进 半圆、Review 分叉、拍板·审批 菱形；
 *  其它工作项：等批准 半圆、失败 叉、主助手等你选 菱形、其余 空圆 */
export type Glyph = "lock" | "diamond" | "fork" | "check" | "half" | "cross" | "open" | "info" | "doc";
export function cardGlyph(c: NeedCard): Glyph {
  if (c.kind === "decision") return c.d.kind === "question" ? "half" : c.d.kind === "signoff" ? "diamond" : "lock";
  if (c.kind === "pr") return "fork";
  if (c.kind === "action") return c.a.kind === "review" ? "fork" : c.a.kind === "reply" || c.a.kind === "follow_up" ? "half" : "diamond";
  const it = c.item;
  if (it.pending) return "half";
  if (/失败|没过|不确定/.test(it.reason)) return "cross";
  return it.kind === "ask" ? "diamond" : "open";
}

/* ---------------- 预制草稿（Staged Actions） ---------------- */

const STAGE_ERR: Record<string, string> = { llm_unavailable: "模型暂时不可用", context_unavailable: "取不到上下文", parse: "模型输出解析失败", budget: "今日预制额度已用完" };
export const stageErr = (code?: string) => STAGE_ERR[code || ""] || code || "未知原因";

export type StageBadge = { tone: "" | "accent" | "warn" | "bad"; text: string; title: string; toggle: boolean };
/** 卡片上的草稿徽标：就绪 / 已更新可点开，其余状态只是提示（失败把原因写进 title，不藏） */
export function stageBadge(a: Pick<ActionView, "stage">): StageBadge | null {
  const st = a.stage;
  if (!st?.status) return null;
  switch (st.status) {
    case "ready": return { tone: "accent", text: "草稿就绪", title: "展开草稿", toggle: true };
    case "stale": return { tone: "warn", text: "草稿已更新", title: "草稿生成后又有新消息，发送前留意；可重新生成", toggle: true };
    case "running": return { tone: "", text: "预制中…", title: "", toggle: false };
    case "queued": return { tone: "", text: "待预制", title: st.error ? stageErr(st.error) : "", toggle: false };
    case "failed": return { tone: "bad", text: "预制失败", title: `预制失败：${stageErr(st.error)}`, toggle: false };
    default: return null;
  }
}
export function stagePreview(a: Pick<ActionView, "stage">): string {
  const st = a.stage;
  return st?.preview && (st.status === "ready" || st.status === "stale") ? st.preview : "";
}
/** 邮件引用：mail_id 可写成 `<账号邮箱>:<id>`（与 src/staging.ts parseMailRef 同一约定） */
export function mailRef(a: Pick<ActionView, "ref">): { id: string; account?: string } | null {
  const s = String(a?.ref?.mail_id || "").trim(), i = s.lastIndexOf(":");
  if (!s) return null;
  return i > 0 ? { id: s.slice(i + 1), account: s.slice(0, i) } : { id: s };
}
/** 草稿怎么发：review_brief 只复制；Gmail 回邮件；其余回飞书会话。缺 id 就不能发（按钮禁用并说明） */
export function stageSendPlan(a: Pick<ActionView, "id" | "source" | "ref" | "stage">, artKind?: string):
  | { kind: "copy" }
  | { kind: "mail"; id: string; account?: string; resolveAfter: true }
  | { kind: "lark"; chatId: string; resolveAfter: boolean }
  | { kind: "none"; why: string } {
  if ((artKind || a.stage?.kind) === "review_brief") return { kind: "copy" };
  if (a.source === "gmail") {
    const m = mailRef(a);
    return m ? { kind: "mail", id: m.id, ...(m.account ? { account: m.account } : {}), resolveAfter: true } : { kind: "none", why: "缺邮件 id，无法直接发送" };
  }
  const chat = a.ref?.chat_id;
  // /api/lark/send 只收 lark:<chat_id> 这一种 id 的行动项；别的 id 形态发完要自己补一刀 resolved
  return chat ? { kind: "lark", chatId: chat, resolveAfter: a.id !== `lark:${chat}` } : { kind: "none", why: "缺会话 id，无法直接发送" };
}
/** 与原稿一致算「原样采用」，否则算「改过」——这是预制质量的反馈信号 */
export function stageOutcome(text: string, body: string): "sent_as_is" | "edited" {
  return String(text ?? "").trim() === String(body ?? "").trim() ? "sent_as_is" : "edited";
}

/* ---------------- 货架 / 主动开工 ---------------- */

export const SHELF_LABEL: Record<string, string> = { suggestion: "建议", risk: "风险", pattern: "规律" };
/** 72h 过期倒计时：还剩几小时（不到 1 小时按分钟）；过了就是「已过期」 */
export function shelfExpiry(item: Pick<ShelfItemView, "expiresAt">, now = Date.now()): { text: string; args: number[]; soon: boolean } {
  const left = Date.parse(item.expiresAt) - now;
  if (!Number.isFinite(left)) return { text: "", args: [], soon: false };
  if (left <= 0) return { text: "已过期", args: [], soon: true };
  if (left < 3_600_000) return { text: "{0} 分钟后过期", args: [Math.max(1, Math.round(left / 60_000))], soon: true };
  return { text: "{0} 小时后过期", args: [Math.round(left / 3_600_000)], soon: left < 6 * 3_600_000 };
}
/** 采纳的结果说人话：派了任务 / 已有同一件待办 / 开了一条待办 */
export function adoptMessage(r: { ok: boolean; taskId?: string; linked?: boolean; msg?: string }): string {
  if (!r.ok) return r.msg || "采纳失败";
  return r.taskId ? "已派任务" : r.linked ? "这件事已经在待办里了，没另开一条" : "已加进今日焦点";
}
/** 一条规则的账：判过几次、本来会开几次、采纳率（采纳 / 本来会开）、自动开几次 */
export function proactiveStats(r: ProactiveRuleView): { judged: number; would: number; rate: string; auto: number } {
  const s = r.stats;
  return { judged: s.would + s.declined + s.auto, would: s.would, rate: s.would ? `${s.adopted}/${s.would}` : "—", auto: s.auto };
}
export const PRO_MODE: Record<string, string> = { off: "停用", observe: "只记下", auto: "自动开工" };

/* ---------------- 项目（只列有动静的） ---------------- */

export const PROJECTS_SHOW = 6;
export type ProjectRow = { name: string; needsYou: number; running: number; prTrouble: number; changes: number; staleDays?: number };
/** 一个项目的动静：看板上几件需要你 / 在跑 / PR 有冲突、CI 没过、被要求修改；主目录几处未提交（领域管家 /api/roles/stewards）。
 *  一样都没有的不列（设计：「只列有动静的」）；排序 需要你 → 在跑 → PR 麻烦 → 未提交数。total = 认识的项目总数（有动静的 + 管家名下的） */
export function projectRows(items: readonly WorkItemX[] | null | undefined, stewards: readonly StewardView[]): { rows: ProjectRow[]; total: number } {
  const acc = new Map<string, ProjectRow>();
  const row = (name: string) => { let r = acc.get(name); if (!r) { r = { name, needsYou: 0, running: 0, prTrouble: 0, changes: 0 }; acc.set(name, r); } return r; };
  for (const it of items || []) {
    const name = it.who?.project;
    if (!name || it.unjudged || it.seen || !isFamilyLatest(it)) continue;
    if (it.kind === "pr") { if (/冲突|CI 没过|被要求修改/.test(it.reason)) row(name).prTrouble++; continue; }
    if (it.column === "needs-you") row(name).needsYou++;
    else if (it.column === "running") row(name).running++;
  }
  const names = new Set<string>(acc.keys());
  for (const s of stewards) {
    if (s.type !== "project") continue;
    names.add(s.name);
    if (s.gitDirty) { const r = row(s.name); r.changes = Math.max(r.changes, s.changes || 1); if (s.staleLog && s.daysSinceLog !== undefined) r.staleDays = s.daysSinceLog; }
  }
  const rows = [...acc.values()].filter((r) => r.needsYou || r.running || r.prTrouble || r.changes)
    .sort((x, y) => y.needsYou - x.needsYou || y.running - x.running || y.prTrouble - x.prTrouble || y.changes - x.changes || x.name.localeCompare(y.name));
  return { rows, total: names.size };
}
/** 项目行第二行的片段，每段单独一条（界面词典按整串命中） */
export function projectParts(r: ProjectRow): [string, number][] {
  const parts: [string, number][] = [];
  if (r.needsYou) parts.push(["{0} 件需要你", r.needsYou]);
  if (r.running) parts.push(["{0} 件在跑", r.running]);
  if (r.prTrouble) parts.push(["{0} 个 PR 要处理", r.prTrouble]);
  if (r.changes) parts.push(["{0} 处未提交改动", r.changes]);
  if (r.staleDays !== undefined) parts.push(["{0} 天没写日志", r.staleDays]);
  return parts;
}

/* ---------------- 今天已收口 ---------------- */

export type DoneRow = { id: string; at: number; title: string; project: string; note: string };
/** 当天 done 的工作项（代表条），按时间正序。「当天」按 daemon 时区：dateOf 由调用方用 time.ts formatTime(…, "date") 给。
 *  note：服务端给的 reason（已上线）；主助手 / 线程「已答」；其余「有结论」 */
export function doneToday(items: readonly WorkItemX[] | null | undefined, now: number, dateOf: (ms: number) => string): DoneRow[] {
  const today = dateOf(now), out: DoneRow[] = [], seen = new Set<string>();
  for (const it of items || []) {
    // PR 卡不是「今天收口的事」（M3）：updatedAt 落在今天的旧 PR、点过不再提醒的 PR 都不算
    if (it.column !== "done" || it.kind === "pr" || it.unjudged || !it.lastAt || !isFamilyLatest(it) || dateOf(it.lastAt) !== today) continue;
    const key = it.kind === "thread" ? it.id : sessionOf(it);
    if (seen.has(key)) continue;
    seen.add(key);
    const note = it.reason || (it.kind === "ask" || it.kind === "thread" ? "已答" : "有结论");
    out.push({ id: it.id, at: it.lastAt, title: itemHeadline(it), project: it.who?.project || (it.kind === "ask" ? assistantName() : ""), note });
  }
  return out.sort((x, y) => x.at - y.at);
}

/* ---------------- Routine ---------------- */

/** 要你动手的职责：逾期、生成失败、今天到期还没写完的（写入中也留着，看得到进度） */
export function routineDue(r: RoutineCard): boolean {
  return r.overdue || r.status === "failed" || (r.isToday && ["pending", "draft", "writing"].includes(r.status));
}
/** 与后端 isRoutineExitable 同口径：写入中的不算，任务还在跑 */
export function overdueCount(list: readonly RoutineCard[]): number {
  return list.filter((r) => (r.overdue || r.status === "failed") && r.status !== "writing").length;
}
export function routineExitable(r: RoutineCard): boolean {
  return (r.overdue || r.status === "failed" || r.status === "draft") && r.status !== "writing";
}
export function routineStatus(r: RoutineCard): { label: string; args: string[]; tone: "" | "bad" | "warn" | "ok" } {
  const tone = r.overdue || r.status === "failed" ? "bad" : r.status === "draft" ? "warn" : r.status === "written" ? "ok" : "";
  if (r.overdue) return { label: "逾期·{0}", args: [r.date.slice(5)], tone };
  const map: Record<string, string> = { pending: "待生成", draft: "草稿待审", writing: "写入中", written: "已写入", skipped: "已跳过", failed: "生成失败" };
  if (r.status === "upcoming") return { label: "下次 {0}", args: [r.nextLabel], tone };
  return { label: map[r.status] || r.status, args: [], tone };
}
export type RoutineAct = "generate" | "retry" | "review" | "task" | "";
export function routineAct(r: RoutineCard): RoutineAct {
  if (!(r.isToday || r.overdue || r.status === "failed")) return "";
  if (r.status === "pending") return "generate";
  if (r.status === "failed") return "retry";
  if (r.status === "draft") return "review";
  if (r.status === "writing" && r.taskId) return "task";
  return "";
}
/** 「待你审的草稿」：要动手的职责按 routine 归并——同一 routine 只留最新一张（date 最大），folded = 一共提醒了几期（≥ 2 时写「已提醒 n 次，合成一条」） */
export type DraftCard = { r: RoutineCard; folded: number };
export function draftCards(routines: readonly RoutineCard[]): DraftCard[] {
  const by = new Map<string, DraftCard>();
  for (const r of routines) {
    if (!routineDue(r)) continue;
    const cur = by.get(r.id);
    if (!cur) by.set(r.id, { r, folded: 1 });
    else { cur.folded++; if (r.date > cur.r.date) cur.r = r; }
  }
  return [...by.values()];
}
export function routineSourceSummary(v: { materialDays?: string[]; materialPeople?: string[]; sources?: { url?: string; hash?: string; fetchedAt?: string }[]; warnings?: string[] }): string[] {
  const days = Array.isArray(v.materialDays) ? v.materialDays : [];
  const lines = days.length ? [`取材日期：${days[0]} 至 ${days[days.length - 1]}`] : [];
  if (Array.isArray(v.materialPeople) && v.materialPeople.length) lines.push(`覆盖人员：${v.materialPeople.join("、")}`);
  for (const s of Array.isArray(v.sources) ? v.sources : []) lines.push(`来源：${s.url || "未知"} · 版本 ${String(s.hash || "未知").slice(0, 12)} · 获取 ${s.fetchedAt || "未知"}`);
  for (const w of Array.isArray(v.warnings) ? v.warnings : []) lines.push(`⚠ ${w}`);
  return lines;
}

/* ---------------- 日程 ---------------- */

export type ScheduleRow =
  | { kind: "meeting"; key: string; when: string; title: string; end: string; joinUrl: string; docUrl: string; platform: string; ended: boolean }
  | { kind: "routine"; key: string; when: string; title: string; written: boolean; skipped: boolean; docUrl: string; ended: boolean };
type Fmt = (iso: string) => string;
/** 入会链接的平台名（只认得出来的几家；认不出就不写） */
export function meetingPlatform(url: string): string {
  const u = String(url || "").toLowerCase();
  if (!u) return "";
  if (/feishu|larksuite|lark\./.test(u)) return "飞书";
  if (/zoom\./.test(u)) return "Zoom";
  if (/meet\.google/.test(u)) return "Google Meet";
  if (/teams\.(microsoft|live)/.test(u)) return "Teams";
  if (/tencent|wemeet/.test(u)) return "腾讯会议";
  return "";
}
/** 今天的切面：今天的会议 + 今天的周期职责（到期要动手的在左栏，调用方先滤掉），按时刻排；已过的标 ended（整行 tertiary）。
 *  hm：ISO → daemon 时区 HH:MM（time.ts formatTime），safe：外部链接只放行 http(s)，nowHm：此刻 HH:MM（空串 = 不判已过） */
export function scheduleRows(meetings: readonly MeetingView[], routines: readonly RoutineCard[], hm: Fmt, safe: (u: unknown) => string, nowHm = ""): ScheduleRow[] {
  const rows: ScheduleRow[] = [];
  for (const m of meetings) {
    const when = hm(m.start), end = hm(m.end), join = safe(m.meetingUrl);
    rows.push({ kind: "meeting", key: `${when} 0`, when, title: m.title, end, joinUrl: join, docUrl: safe(m.appLink), platform: meetingPlatform(join), ended: !!nowHm && !!(end || when) && (end || when) <= nowHm });
  }
  for (const r of routines) {
    if (!r.isToday) continue;
    const when = r.time || "";
    rows.push({ kind: "routine", key: `${when} 1`, when, title: r.name, written: r.status === "written", skipped: r.status === "skipped", docUrl: safe(r.docUrl), ended: r.status === "written" || r.status === "skipped" || (!!nowHm && !!when && when <= nowHm) });
  }
  return rows.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
}

/* ---------------- 页头 ---------------- */

/** 距下一场会还有多久（毫秒）；没有还没开始的会就是 null */
export function nextMeetingIn(meetings: readonly MeetingView[], now: number): { ms: number; title: string } | null {
  let best: { ms: number; title: string } | null = null;
  for (const m of meetings) {
    const ms = Date.parse(m.start) - now;
    if (!Number.isFinite(ms) || ms <= 0) continue;
    if (!best || ms < best.ms) best = { ms, title: m.title };
  }
  return best;
}
const TZ_CITY_ZH: Record<string, string> = { Shanghai: "上海", Beijing: "北京", Chongqing: "重庆", Hong_Kong: "香港", Taipei: "台北", Tokyo: "东京", Seoul: "首尔", Singapore: "新加坡", London: "伦敦", Paris: "巴黎", Berlin: "柏林", New_York: "纽约", Los_Angeles: "洛杉矶", Sydney: "悉尼" };
/** 时区 → 城市名（/api/state.timezone，如 Asia/Shanghai）。中文界面认得的几座城翻成中文，其余照 IANA 的拼法（下划线换空格） */
export function tzCity(tz: string | undefined, zh: boolean): string {
  const seg = String(tz || "").split("/").pop() || "";
  if (!seg) return "";
  return (zh && TZ_CITY_ZH[seg]) || seg.replace(/_/g, " ");
}

/* ---------------- 今日 · 生效定时任务 ---------------- */

export type ShiftStatusKey = "running" | "error" | "done-today" | "ok" | "idle";
export type ActiveShiftRow = {
  id: string;
  name: string;
  roleName: string;
  status: ShiftStatusKey;
  statusLabel: string;
  whenLabel: string;
  scheduleLabel: string;
  scheduleArgs: (string | number)[];
  summary: string;
  nextLabel: string;
  taskId: string;
  lastAt: number;
  nextRunAtMs: number | null;
  latestDraft?: TodayShiftView["latestDraft"];
};

function cleanOneLine(raw: string | undefined, max = 56): string {
  if (!raw) return "";
  for (const line of raw.split(/\r?\n/)) {
    const t = line
      .replace(/^\s*(?:#{1,6}\s+|[-*•]\s+|\d+\.\s+|>\s*)+/, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[*_`~]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (t) return clip(t, max);
  }
  return "";
}

function shiftScheduleParts(s: TodayShiftView["schedule"]): { label: string; args: (string | number)[] } {
  if (s.kind === "every") {
    const ms = Number(s.everyMs) || 0;
    if (ms >= 3_600_000) return { label: "每 {0} 小时", args: [Math.max(1, Math.round(ms / 3_600_000))] };
    return { label: "每 {0} 分钟", args: [Math.max(1, Math.round(ms / 60_000))] };
  }
  if (s.kind === "at") return { label: "单次定时", args: [] };
  if (s.kind === "dates") return { label: "指定日期", args: [] };
  const parts = String(s.expr || "").trim().split(/\s+/);
  if (parts.length === 5 && /^\d{1,2}$/.test(parts[0]!) && /^\d{1,2}$/.test(parts[1]!) && parts[2] === "*" && parts[3] === "*") {
    const hhmm = `${parts[1]!.padStart(2, "0")}:${parts[0]!.padStart(2, "0")}`;
    const dow = parts[4]!;
    if (dow === "*") return { label: "每天 {0}", args: [hhmm] };
    if (dow === "1-5") return { label: "工作日 {0}", args: [hhmm] };
    if (dow === "0,6" || dow === "6,0") return { label: "周末 {0}", args: [hhmm] };
  }
  return { label: s.expr || "cron", args: [] };
}

const SHIFT_PRIORITY: Record<ShiftStatusKey, number> = {
  running: 0,
  error: 1,
  "done-today": 2,
  ok: 3,
  idle: 4,
};

/** 仅保留当前生效（enabled=true）的 Shift 定时任务，并附带完成状态、摘要与可直达的最近任务 ID */
export function activeShiftRows(
  shifts: readonly TodayShiftView[] | null | undefined,
  now: number,
  dateOf: (ms: number) => string,
  timeOf: (ms: number) => string,
): ActiveShiftRow[] {
  const todayStr = dateOf(now);
  const out: ActiveShiftRow[] = [];
  for (const s of shifts || []) {
    if (!s.enabled) continue;
    const runs = Array.isArray(s.recentRuns) ? s.recentRuns : [];
    const latestRun = runs.length ? runs[runs.length - 1] : undefined;
    const latestTaskRun = [...runs].reverse().find((r) => !!r.taskId);
    const running = !!s.state?.runningAtMs || !!s.state?.runningTaskId || latestRun?.status === "running";
    const taskId = s.state?.runningTaskId || latestTaskRun?.taskId || "";
    const lastAt = Number(s.state?.lastRunAtMs) || (latestRun ? (Date.parse(latestRun.endedAt || latestRun.runAt) || 0) : 0);
    const ranToday = lastAt > 0 && dateOf(lastAt) === todayStr;
    const isErr = !running && (s.state?.lastStatus === "error" || latestRun?.status === "error");

    let status: ShiftStatusKey = "idle";
    let statusLabel = "待运行";
    if (running) { status = "running"; statusLabel = "运行中"; }
    else if (isErr) { status = "error"; statusLabel = "执行失败"; }
    else if (ranToday) { status = "done-today"; statusLabel = "今日已完成"; }
    else if (lastAt > 0) { status = "ok"; statusLabel = "上次成功"; }

    const nextMs = typeof s.state?.nextRunAtMs === "number" && Number.isFinite(s.state.nextRunAtMs) ? s.state.nextRunAtMs : null;
    const nextLabel = nextMs ? (dateOf(nextMs) === todayStr ? timeOf(nextMs) : `${dateOf(nextMs).slice(5)} ${timeOf(nextMs)}`) : "";
    const whenLabel = running
      ? "运行中"
      : lastAt > 0
        ? (ranToday ? timeOf(lastAt) : dateOf(lastAt).slice(5))
        : nextMs
          ? (dateOf(nextMs) === todayStr ? timeOf(nextMs) : dateOf(nextMs).slice(5))
          : "待跑";

    const sched = shiftScheduleParts(s.schedule);
    const summary = isErr
      ? cleanOneLine(s.state?.lastError || latestRun?.error || "执行异常", 56)
      : cleanOneLine(latestRun?.summary, 56);

    out.push({
      id: s.id,
      name: s.name || s.id,
      roleName: s.roleName || (s.roleId && s.roleId !== "none" ? s.roleId : ""),
      status,
      statusLabel,
      whenLabel,
      scheduleLabel: sched.label,
      scheduleArgs: sched.args,
      summary,
      nextLabel,
      taskId,
      lastAt,
      nextRunAtMs: nextMs,
      ...(s.latestDraft ? { latestDraft: s.latestDraft } : {}),
    });
  }
  return out.sort(
    (a, b) =>
      SHIFT_PRIORITY[a.status] - SHIFT_PRIORITY[b.status]
      || b.lastAt - a.lastAt
      || (a.nextRunAtMs ?? Infinity) - (b.nextRunAtMs ?? Infinity)
      || a.name.localeCompare(b.name),
  );
}
