// 审批 / 提问卡与档位的纯逻辑（不碰 DOM，decision-model.test.ts 直接测）：
// 卡片状态机（在 decision-phase.ts，这里转导出）、「记住…」下拉能放到多宽、三档的文案、列表上那一句话、谁答的。
// 作答只有一个接口：POST /api/decisions/:id（SELF.md 规则 13）——这里只拼 body，不认识旧的 dev 审批接口。
import type { ApprovalMode, DecisionChoice, DecisionKind, DecisionNotifiedView, DecisionPrecheckView, DecisionView, PendingItem } from "../types.ts";

/* ---------------- 卡片状态机 ---------------- */
// 在 decision-phase.ts（全局状态 state/decisions.ts 只要这几样，单独一个文件随壳走；这份展示逻辑跟着用它的 chunk 走）
export { decideBody, mutationFor, nextPhase, type CardEvent, type CardPhase, type RememberValue, type RetryKey } from "./decision-phase.ts";
import type { CardPhase, RememberValue } from "./decision-phase.ts";

/** 卡上的灰态一句：「已允许 · 你 · 刚刚」/「已在别处处理（飞书）· 已拒绝 · 3m 前」 */
export function settledText(p: Extract<CardPhase, { k: "settled" }>, age: string, tr: (k: string, ...a: (string | number)[]) => string = (k, ...a) => k.replace(/\{(\d+)\}/g, (_, i) => String(a[+i] ?? ""))): string {
  const what = tr(p.choice === "allow" ? "已允许" : p.choice === "answer" ? "已回答" : "已拒绝");
  if (p.by === "you") return [what, tr("你"), age].filter(Boolean).join(" · ");
  const where = p.via === "lark" ? tr("飞书") : p.via === "mobile" ? tr("手机") : p.via === "web" ? tr("网页") : tr("飞书 / 手机");
  return [tr("已在别处处理（{0}）", where), what, age].filter(Boolean).join(" · ");
}

/* ---------------- 类别与内容 ---------------- */
export function pendingKind(p: PendingItem): DecisionKind {
  if (p.kind === "signoff") return "signoff";
  if (p.kind === "question" || p.toolName === "AskUserQuestion") return "question";
  if (p.kind === "bash" || p.toolName === "Bash") return "bash";
  return "tool";
}

/** 卡上的命令 / 参数原文：Bash 是 command；别的工具是 input 的 JSON（只取看得懂的一层） */
export function pendingBody(p: PendingItem): string {
  const input = (p.input && typeof p.input === "object" ? p.input : {}) as Record<string, unknown>;
  if (pendingKind(p) === "bash" && typeof input.command === "string") return input.command;
  const keys = Object.keys(input);
  if (!keys.length) return String(p.brief || "").replace(/^[^:]+:\s*/, "");
  try { return JSON.stringify(input, null, 2); } catch { return String(p.brief || ""); }
}
/** 长的默认收起：超过 4 行或 280 字 */
export const isLongBody = (s: string) => s.split("\n").length > 4 || s.length > 280;

export type QuestionView = { question: string; options: { label: string; description?: string }[]; multiSelect: boolean };
/** 提问的内容：优先读 Decision 投影的 question / options / multiSelect；老形状（input.questions[0]）兜底 */
export function questionOf(p: PendingItem): QuestionView {
  const q0 = ((p.input as { questions?: { question?: string; options?: { label?: string; description?: string }[]; multiSelect?: boolean }[] } | undefined)?.questions || [])[0] || {};
  const raw = Array.isArray(p.options) && p.options.length ? p.options : Array.isArray(q0.options) ? q0.options : [];
  const options = raw.filter((o) => o && typeof o.label === "string" && o.label).slice(0, 8).map((o) => ({ label: String(o.label), ...(o.description ? { description: String(o.description) } : {}) }));
  const question = String(p.question || q0.question || p.brief || "").trim() || "agent 有问题要问";
  return { question, options, multiSelect: p.multiSelect === true || q0.multiSelect === true };
}

/* ---------------- 「记住…」 ---------------- */
export type RememberOption = { value: RememberValue; label: string; disabled: boolean; why?: string };
/**
 * rememberLimit → 下拉的四项。none：只能「只这一次」（提问 / 策略已判定 / 归纳不出规则键）；
 * session：高危命令只能记到本任务；any：三档都行。禁用的项带原因（title 与下拉下面那行小字）。
 */
export function rememberOptions(limit: PendingItem["rememberLimit"]): RememberOption[] {
  const l = limit || "none";
  const noneWhy = "这一类记不住，请按次确认";
  const riskWhy = "高危命令只能记到本任务：2 小时 / 总是会替以后所有会话放行它";
  return [
    { value: "", label: "只这一次", disabled: false },
    { value: "session", label: "记住：本任务", disabled: l === "none", ...(l === "none" ? { why: noneWhy } : {}) },
    { value: "window", label: "记住：2 小时内", disabled: l !== "any", ...(l === "none" ? { why: noneWhy } : l === "session" ? { why: riskWhy } : {}) },
    { value: "global", label: "记住：总是允许", disabled: l !== "any", ...(l === "none" ? { why: noneWhy } : l === "session" ? { why: riskWhy } : {}) },
  ];
}
/** 「记住」到底记的是哪一类（服务端 patternFor）：说清楚，免得「总是」读起来像全局放行 */
export function rememberScopeText(p: PendingItem): string {
  const r = p.remember;
  if (!r?.pattern) return "";
  const pat = r.pattern.length > 32 ? `${r.pattern.slice(0, 32)}…` : r.pattern;
  return r.kind === "bash" ? `「${pat}」这类命令` : `${pat} 工具`;
}

/* ---------------- 档位 ---------------- */
export const MODES: { mode: ApprovalMode; label: string; explain: string }[] = [
  { mode: "ask", label: "策略自动", explain: "逐条判断：策略能答的自动答（读文件、跑测试这类），其余问你；「记住」过的规则也生效。" },
  { mode: "never", label: "全部问我", explain: "每条都问你：策略只给意见（卡上照写为什么），记住的规则也不生效。" },
  { mode: "all-access", label: "全部放行", explain: "agent 执行命令、改文件、联网都不再逐条询问（等同派发时选 bypass），正在等的审批也会一并放行。" },
];
export const modeLabel = (m: ApprovalMode | undefined | null) => MODES.find((x) => x.mode === m)?.label || MODES[0].label;

/** 能不能在会话里切档：只有 Runner 的 claude / codebuddy / agy 会话；全部放行还要 allowFullAccess（已经放开的总能切回） */
export function modeAvailability(dev: { providerId?: string; operability?: string; fullAccess?: boolean } | null, allowFullAccess: boolean): { can: boolean; why: string; allAccess: boolean; allWhy: string } {
  const engine = dev?.providerId === "claude" || dev?.providerId === "codebuddy" || dev?.providerId === "agy";
  if (!engine) return { can: false, why: "只有 Claude / CodeBuddy / Antigravity 会话有审批档位（Codex 用沙箱开关）", allAccess: false, allWhy: "" };
  if (dev?.operability !== "active") return { can: false, why: "会话不在运行器里（只读 / 旁观），切不了档位", allAccess: false, allWhy: "" };
  const all = !!dev.fullAccess || allowFullAccess;
  return { can: true, why: "", allAccess: all, allWhy: all ? "" : "配置里没开 architecture.allowFullAccess，不能全部放行" };
}

/* ---------------- 列表上的一句话、谁答的 ---------------- */
const clip = (s: string, n: number) => { const v = s.replace(/\s+/g, " ").trim(); return v.length > n ? `${v.slice(0, n)}…` : v; };
/** 等你那一行：「需要你批准 Bash: git push …」「等你回答：…」。d 是这件事第一条 pending Decision */
export function pendingSentence(d: Pick<DecisionView, "kind" | "subject"> | null | undefined, tr: Tr = fill): string {
  if (!d) return "";
  if (d.kind === "question") return tr("等你回答：{0}", clip(d.subject.question || d.subject.brief || "", 40));
  if (d.kind === "signoff") return tr("等你拍板：{0}", clip(d.subject.brief || "", 40));
  const tool = d.subject.toolName || tr("工具");
  const what = d.kind === "bash" ? d.subject.command || "" : String(d.subject.brief || "").replace(/^[^:]+:\s*/, "");
  return what ? tr("需要你批准 {0}: {1}", tool, clip(what, 36)) : tr("需要你批准 {0}", tool);
}
/** 翻译函数的形状（i18n.ts t）；纯逻辑默认只做占位替换，三端共享表照旧比中文原句 */
type Tr = (k: string, ...a: Array<string | number>) => string;
const fill: Tr = (k, ...a) => k.replace(/\{(\d+)\}/g, (m, i) => (a[Number(i)] !== undefined ? String(a[Number(i)]) : m));

export const BY_LABEL: Record<string, string> = { policy: "策略", rule: "规则", human: "你", timeout: "超时", "all-access": "全部放行" };
/** 已决定那一行：谁答的（策略 / 规则 / 你 / 超时）、答了什么 */
export function outcomeText(d: DecisionView): { by: string; what: string } {
  const o = d.outcome;
  if (!o) return { by: "", what: d.state === "expired" ? "已过期" : "" };
  const kept = o.remember === "session" ? "（记住：本任务）" : o.remember === "window" ? "（记住：2 小时）" : o.remember === "global" ? "（记住：总是）" : "";
  const what = o.choice === "allow" ? `允许${kept}` : o.choice === "answer" ? `回答：${clip(o.answer || "", 30)}` : o.answer ? `拒绝：${clip(o.answer, 30)}` : "拒绝";
  const via = o.by === "human" && o.via && o.via !== "web" ? `（${o.via === "lark" ? "飞书" : o.via === "mobile" ? "手机" : o.via}）` : "";
  return { by: `${BY_LABEL[o.by] || o.by}${via}`, what };
}

/* ---------------- 请求坞（W6，DESIGN.md §6「请求坞」/ §9） ---------------- */
export type RememberLimit = "none" | "session" | "any";
/** 坞与三个键能接的两种形状：会话 DTO 的 pending[]（PendingItem）和 GET /api/decisions 的一条（DecisionView）。归一成一个键目标；
 *  还没判完（PendingItem 没有 decisionId）返回 null——不能答 */
export type KeyTarget = { id: string; kind: DecisionKind; limit: RememberLimit; toolName: string; taskId?: string; risky: boolean; options?: string[]; gate?: DecisionView["gate"] };
export function keyTarget(d: DecisionView | PendingItem | null | undefined): KeyTarget | null {
  if (!d) return null;
  if ("subject" in d && d.subject && typeof (d as DecisionView).id === "string") {
    const v = d as DecisionView;
    const limit = v.kind === "signoff" ? "none" : v.rememberLimit ?? (v.kind === "question" || v.policy?.verdict === "allow" ? "none" : "any");
    return { id: v.id, kind: v.kind, limit, toolName: v.subject.toolName, taskId: v.taskId, risky: v.risky === true || limit === "session", ...(v.kind === "signoff" ? { options: (v.subject.options || []).map((o) => o.label), ...(v.gate ? { gate: v.gate } : {}) } : {}) };
  }
  const p = d as PendingItem;
  if (!p.decisionId) return null;
  const kind = pendingKind(p);
  if (kind === "signoff") return { id: p.decisionId, kind, limit: "none", toolName: p.toolName || "", risky: false, options: (p.options || []).map((o) => o.label), ...(p.gate ? { gate: p.gate } : {}) };
  return { id: p.decisionId, kind, limit: p.rememberLimit || "none", toolName: p.toolName || "", risky: !!p.remember?.risky || p.rememberLimit === "session" };
}

/** 坞头部那句：「需要你批准：运行命令 / 写文件 / 联网 / {工具}」「需要你回答」。返回 t() 的键与参数 */
const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const NET_TOOLS = new Set(["WebFetch", "WebSearch"]);
export function dockTitle(p: { kind?: string; toolName?: string; brief?: string }): [string, ...string[]] {
  if (p.kind === "signoff") return p.brief ? ["需要你拍板：{0}", p.brief] : ["需要你拍板"];
  const kind = p.kind === "question" || p.toolName === "AskUserQuestion" ? "question" : p.kind === "bash" || p.toolName === "Bash" ? "bash" : "tool";
  if (kind === "question") return ["需要你回答"];
  if (kind === "bash") return ["需要你批准：运行命令"];
  const tool = p.toolName || "";
  if (WRITE_TOOLS.has(tool)) return ["需要你批准：写文件"];
  if (NET_TOOLS.has(tool)) return ["需要你批准：联网"];
  return tool ? ["需要你批准：{0}", tool] : ["需要你批准"];
}

/** 风险芯片：高危（danger-soft）/ 低风险（success-soft）；提问、策略本来就放行、认不出规则键的不贴 */
export type RiskChip = { level: "low" | "high"; label: string };
export function riskChip(p: PendingItem): RiskChip | null {
  const k = pendingKind(p);
  if (k === "question" || k === "signoff") return null;
  if (p.remember?.risky || p.rememberLimit === "session") return { level: "high", label: "高危" };
  if (p.rememberLimit === "any") return { level: "low", label: "低风险" };
  return null;
}

/** 「为什么问你」一段：策略判定（有啥写啥）+「记住」会记哪一类 + 高危限制。没有策略判定就说不在已记住的授权里 */
export function whyText(p: PendingItem, tr: Tr = fill): string {
  const parts: string[] = [];
  // 拍板：「为什么问你」就是来源给的理由（Action.reason）；没有策略、没有「记住」
  if (pendingKind(p) === "signoff") return String(p.question || "").trim();
  const why = p.policy?.why?.trim();
  if (why && p.policy?.verdict === "ask") parts.push(tr("策略判「问」：{0}", why));
  else if (why && p.policy?.verdict === "allow") parts.push(tr("策略本可放行（{0}），这个会话的档位是每条都问你", why));
  else if (why) parts.push(why);
  else if (pendingKind(p) !== "question") parts.push(tr("策略没有判定，也不在已记住的授权里"));
  if (p.rememberLimit === "none" && (p.policy?.verdict === "ask" || p.policy?.verdict === "deny")) parts.push(tr("策略要求每次确认，已记住的授权不适用"));
  const scope = (p.rememberLimit || "none") !== "none" ? rememberScopeText(p) : "";
  if (scope) parts.push(tr("「记住」会记{0}", scope));
  if (p.rememberLimit === "session") parts.push(tr("高危命令，只能记到本任务"));
  const pc = precheckSentence(p.precheck, tr);
  if (pc) parts.push(pc);
  return parts.join("；");
}

/** 一次只问一件：按 at 升序取第一条当坞里的那条，其余只报个数（§9.2） */
export function dockQueue<T extends { at?: string }>(pending: readonly T[]): { current: T | null; rest: number } {
  if (!pending.length) return { current: null, rest: 0 };
  const ms = (x: T) => { const v = Date.parse(x.at || ""); return Number.isFinite(v) ? v : Number.MAX_SAFE_INTEGER; };
  const sorted = [...pending].sort((a, b) => ms(a) - ms(b));
  return { current: sorted[0]!, rest: sorted.length - 1 };
}

/** 三个键 + 「更多」里的两档。act 是按钮的 data-act；disabled 的带一句为什么（title / 脚注） */
export type DockKey = { act: "allow" | "session" | "deny" | "window" | "global" | "option"; label: string; choice: DecisionChoice; remember: RememberValue; disabled: boolean; why?: string; hint?: "⏎" | "esc"; answer?: string };
/** signoff：拍板的选项（每个一个键）+「搁置」；没有「记住」各档、没有「更多」 */
export function dockKeys(limit: RememberLimit | undefined, opts: { mobile?: boolean; signoff?: readonly string[] } = {}): { main: DockKey[]; more: DockKey[] } {
  if (opts.signoff) {
    const main: DockKey[] = opts.signoff.map((o) => ({ act: "option", label: o, choice: "answer", remember: "", disabled: false, answer: o }));
    main.push({ act: "deny", label: "搁置", choice: "deny", remember: "", disabled: false, hint: "esc", why: "先不定：这张卡收起，今日页也不再显示" });
    return { main, more: [] };
  }
  const o = Object.fromEntries(rememberOptions(limit).map((x) => [x.value, x])) as Record<RememberValue, RememberOption>;
  const main: DockKey[] = [
    { act: "allow", label: "允许一次", choice: "allow", remember: "", disabled: false, hint: "⏎" },
    { act: "session", label: opts.mobile ? "本任务" : "本任务都允许", choice: "allow", remember: "session", disabled: o.session.disabled, ...(o.session.why ? { why: o.session.why } : {}) },
    { act: "deny", label: "拒绝", choice: "deny", remember: "", disabled: false, hint: "esc" },
  ];
  // 手机上没有「2 小时」「总是」（§7）；桌面放进「更多 ▾」，必须点按、不给快捷键（§9.4）
  const more: DockKey[] = opts.mobile ? [] : [
    { act: "window", label: "2 小时内都允许", choice: "allow", remember: "window", disabled: o.window.disabled, ...(o.window.why ? { why: o.window.why } : {}) },
    { act: "global", label: "总是允许", choice: "allow", remember: "global", disabled: o.global.disabled, ...(o.global.why ? { why: o.global.why } : {}) },
  ];
  return { main, more };
}

/** 脚注：灰掉的档位为什么灰 + 队列计数（§9.5）。手机只说没有「总是允许」 */
export function dockFootnote(limit: RememberLimit | undefined, rest: number, opts: { mobile?: boolean; kind?: DecisionKind } = {}, tr: Tr = fill): string[] {
  const out: string[] = [];
  if (opts.kind === "question") { /* 提问没有「记住」 */ }
  else if (opts.kind === "signoff") out.push(tr("拍板没有「记住」：每次都要你亲手选"));
  else if (opts.mobile) out.push(tr("手机上没有「总是允许」"));
  else if ((limit || "none") === "any") out.push(tr("「总是允许」只对非高危命令开放，且在设置 → 审批里可撤销"));
  else if (limit === "session") out.push(tr("高危命令只能记到本任务，没有「2 小时」和「总是」"));
  else out.push(tr("这一类记不住，请按次确认"));
  if (rest > 0) out.push(tr("一次只问一件，队列里还有 {0} 个请求", rest));
  return out;
}

/** 预审芯片（DESIGN.md §6 请求坞头部右侧）：低 / 中 / 高风险 / 失败。只用风险芯片那套色（low = success-soft，high / fail = danger-soft，中 = 默认面 3）。
 *  没有 precheck（开关关着 / 老 daemon / 提问、拍板）→ null，什么都不画。预审只是参考，不影响任何键能不能点 */
export type PrecheckChip = { level: "low" | "mid" | "high" | "fail"; label: string };
export function precheckChip(pc: DecisionPrecheckView | null | undefined): PrecheckChip | null {
  if (!pc) return null;
  if ("error" in pc) return { level: "fail", label: "预审 · 失败" };
  return pc.risk === "low" ? { level: "low", label: "预审 · 低风险" } : pc.risk === "high" ? { level: "high", label: "预审 · 高风险" } : { level: "mid", label: "预审 · 中" };
}
/** 「为什么问你」段追加的那句；失败不写（芯片已经说了） */
export function precheckSentence(pc: DecisionPrecheckView | null | undefined, tr: Tr = fill): string {
  return pc && !("error" in pc) && pc.summary ? tr("Codex 预审：{0}", pc.summary) : "";
}
/** 坞脚注「已通知手机 · HH:mm」；fmt = time.ts formatTime(…, "time")（时区按 daemon） */
export function notifiedText(n: DecisionNotifiedView | null | undefined, fmt: (iso: string) => string, tr: Tr = fill): string {
  if (!n?.phone) return "";
  const hm = fmt(n.phone);
  return hm ? tr("已通知手机 · {0}", hm) : tr("已通知手机");
}
/** GET /api/decisions 的一条（拍板不在会话 DTO pending[] 里）→ 坞吃的 PendingItem 形状 */
export function pendingFromDecision(d: DecisionView): PendingItem {
  return { requestId: d.requestId, toolName: d.subject.toolName, brief: d.subject.brief, at: d.requestedAt, kind: d.kind, decisionId: d.id, policy: d.policy, rememberLimit: d.rememberLimit || "none",
    ...(d.subject.command !== undefined ? { input: { command: d.subject.command } } : {}),
    ...(d.subject.question !== undefined ? { question: d.subject.question } : {}), ...(d.subject.options ? { options: d.subject.options } : {}),
    ...(d.subject.multiSelect === true ? { multiSelect: true } : {}),
    ...(d.notified ? { notified: d.notified } : {}), ...(d.precheck ? { precheck: d.precheck } : {}), ...(d.gate ? { gate: d.gate } : {}) };
}

/* ---------------- 设置 → 审批「已记住的授权」 ---------------- */
export type RuleScopeKind = "session" | "window" | "global";
/** 落盘只有 session / global 两种 scope；带 expiresAt 的 global 就是「2 小时」 */
export function ruleScopeKind(r: { scope: string; expiresAt?: string }): RuleScopeKind {
  return r.scope === "session" ? "session" : r.expiresAt ? "window" : "global";
}
/** 旧规则 = W6 之前记的、不知道在哪件事里批的（没有 taskId）。「导出旧规则（n 条）并清空」只动这些 */
export function legacyRules<T extends { taskId?: string }>(rules: readonly T[]): T[] { return rules.filter((r) => !r.taskId); }
