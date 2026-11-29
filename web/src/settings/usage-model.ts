// 设置 → 用量：GET /api/stats?days=N 的手抄类型 + 纯函数（格式化、每天 token 的堆叠坐标、按角色折「其他」、覆盖率提示）。
// 不碰 DOM、不引 i18n（usage-model.test.ts 直接测）；界面在 UsageSection.tsx。
// 图表规范照 dataviz：细柱 ≤ 24px、只在数据端 4px 圆角、相邻填充留 2px 底色缝、单轴、刻度取整。

export interface UsageTotals { turns: number; inputTokens: number; cacheReadTokens: number; cacheCreateTokens: number; outputTokens: number; costUsd: number | null }
export type UsageKind = "task" | "role-main" | "org-main" | "chat" | "other";
/** /api/stats 的响应（字段名与服务端一一对应，一个不改）。inputTokens 含缓存读取与写入；cacheRead / cacheCreate 是其中的拆分（老记录为 0）。
 *  costUsd 是 Claude CLI 自报的折算 API 费用（订阅制，只是折算），一桶里一轮都没带费用 = null */
export interface UsageStats {
  days: number; from: string; to: string;
  generatedAt: string;
  totals: UsageTotals & { sessions: number; tasks: number; consults: number; dispatches: number };
  byDay: Array<{ day: string } & UsageTotals & { tasks: number; sessions: number }>;
  byRole: Array<{ roleId: string; roleName: string } & UsageTotals & { tasks: number }>;
  byModel: Array<{ model: string } & UsageTotals>;
  byKind: Array<{ kind: UsageKind } & UsageTotals & { sessions: number }>;
  topSessions: Array<{ sessionId: string; taskId: string; title: string; roleName: string; kind: string; lastAt: string } & UsageTotals>;
  coverage: { turns: number; turnsWithModel: number; turnsWithCost: number; firstDetailedAt: string | null };
}
export type UsageDay = UsageStats["byDay"][number];
export type UsageRole = UsageStats["byRole"][number];

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const cost = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const arr = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const totalsOf = (x: Partial<UsageTotals> | null | undefined): UsageTotals => ({
  turns: num(x?.turns), inputTokens: num(x?.inputTokens), cacheReadTokens: num(x?.cacheReadTokens), cacheCreateTokens: num(x?.cacheCreateTokens), outputTokens: num(x?.outputTokens), costUsd: cost(x?.costUsd),
});

/** 回包是不是这个形状：缺了 totals / byDay 这种骨架就当「接口回的不是统计」，界面照实说，不拿半截数据画图。
 *  数组缺了按空、数字缺了按 0（服务端早期版本可能少字段，不至于整页红） */
export function normalizeStats(raw: unknown): UsageStats | null {
  const r = raw as Partial<UsageStats> | null;
  if (!r || typeof r !== "object" || !r.totals || typeof r.totals !== "object" || !Array.isArray(r.byDay)) return null;
  const t = r.totals;
  return {
    days: num(r.days) || r.byDay.length, from: String(r.from || ""), to: String(r.to || ""), generatedAt: String(r.generatedAt || ""),
    totals: { ...totalsOf(t), sessions: num(t.sessions), tasks: num(t.tasks), consults: num(t.consults), dispatches: num(t.dispatches) },
    byDay: r.byDay.map((d) => ({ day: String(d?.day || ""), ...totalsOf(d), tasks: num(d?.tasks), sessions: num(d?.sessions) })),
    byRole: arr<UsageRole>(r.byRole).map((x) => ({ roleId: String(x?.roleId || ""), roleName: String(x?.roleName || ""), ...totalsOf(x), tasks: num(x?.tasks) })),
    byModel: arr<UsageStats["byModel"][number]>(r.byModel).map((x) => ({ model: String(x?.model || ""), ...totalsOf(x) })),
    byKind: arr<UsageStats["byKind"][number]>(r.byKind).map((x) => ({ kind: x?.kind, ...totalsOf(x), sessions: num(x?.sessions) })),
    topSessions: arr<UsageStats["topSessions"][number]>(r.topSessions).map((x) => ({
      sessionId: String(x?.sessionId || ""), taskId: String(x?.taskId || ""), title: String(x?.title || ""), roleName: String(x?.roleName || ""), kind: String(x?.kind || ""), lastAt: String(x?.lastAt || ""), ...totalsOf(x),
    })),
    coverage: { turns: num(r.coverage?.turns), turnsWithModel: num(r.coverage?.turnsWithModel), turnsWithCost: num(r.coverage?.turnsWithCost), firstDetailedAt: r.coverage?.firstDetailedAt ? String(r.coverage.firstDetailedAt) : null },
  };
}

/** 一桶的 token 合计 = 输入（已含缓存读写）+ 输出 */
export const tokensOf = (x: Pick<UsageTotals, "inputTokens" | "outputTokens">): number => num(x.inputTokens) + num(x.outputTokens);

/** token 合计牌的小字拆分：inputTokens 几乎全是缓存读，「输入 x」会让人以为是直接喂进去的。
 *  拆成 直接输入（= 输入 − 缓存读 − 缓存写，不为负）/ 缓存读写（读 + 写并一段，写通常是零头）/ 输出；
 *  回 null（界面退回「输入 · 输出」两段）的两种情况：拆分全 0（全是老记录）；窗口里新老记录混着（coverage.turnsWithModel < turns）——
 *  老记录的 inputTokens 本来就含缓存、拆分却是 0，一减「直接输入」就被撑大，宁可不拆 */
export function tokenSplit(x: Pick<UsageTotals, "inputTokens" | "cacheReadTokens" | "cacheCreateTokens" | "outputTokens">, cov: Pick<UsageStats["coverage"], "turns" | "turnsWithModel">): { direct: number; cache: number; output: number } | null {
  const cache = num(x.cacheReadTokens) + num(x.cacheCreateTokens);
  if (!(cache > 0) || cov.turnsWithModel < cov.turns) return null;
  return { direct: Math.max(0, num(x.inputTokens) - cache), cache, output: num(x.outputTokens) };
}

/** token 缩写：< 1000 原样整数；之后 k / M / B，1 位小数（999.96k 进位成 1.0M，不出「1000.0k」） */
export function fmtTokens(n: number): string {
  const v = Math.max(0, Math.round(num(n)));
  if (v < 1000) return String(v);
  const units: [number, string][] = [[1e9, "B"], [1e6, "M"], [1e3, "k"]];
  for (let i = 0; i < units.length; i++) {
    const [base, u] = units[i]!;
    if (v < base) continue;
    const s = (v / base).toFixed(1);
    // 进位到 1000.0 就升一档（只可能发生在 k→M、M→B）
    if (Number(s) >= 1000 && i > 0) return `${(v / units[i - 1]![0]).toFixed(1)}${units[i - 1]![1]}`;
    return `${s}${u}`;
  }
  return String(v);
}
/** 轴刻度：同 fmtTokens 但去掉「.0」（0 / 20k / 40k 比 20.0k 安静） */
export const fmtAxis = (n: number): string => fmtTokens(n).replace(/\.0(?=[kMB]$)/, "");
/** 折算费用：两位小数带 $；null（这一桶一轮都没带费用）= 「—」 */
export const fmtCost = (c: number | null | undefined): string => (typeof c === "number" && Number.isFinite(c) ? `$${c.toFixed(2)}` : "—");
/** 计数（轮次、会话…）：千分位 */
export const fmtCount = (n: number): string => Math.round(num(n)).toLocaleString("en-US");
/** 列表里的日子：YYYY-MM-DD → MM-DD */
export const shortDay = (day: string): string => (/^\d{4}-\d{2}-\d{2}$/.test(day) ? day.slice(5) : day);

/** 这个窗口一点用量都没有（不是接口坏了：接口好好的、这 N 天确实没用） */
export function isEmptyStats(s: UsageStats): boolean {
  const t = s.totals;
  return !t.turns && !tokensOf(t) && !t.sessions && !t.tasks && !t.consults && !t.dispatches && !(t.costUsd ?? 0);
}

/** 老记录提示：有轮次没带模型 / 费用明细（升级前写的）。null = 全有明细，不用提示 */
export function coverageNote(c: UsageStats["coverage"]): { oldTurns: number; turns: number; since: string | null } | null {
  if (!(c.turns > 0) || c.turnsWithModel >= c.turns) return null;
  return { oldTurns: c.turns - c.turnsWithModel, turns: c.turns, since: c.firstDetailedAt };
}
/** 折算费用只覆盖了部分轮次（有的轮没带费用，比如 Codex、升级前的老记录）：tile 上要写「只含 x/y 轮」，不让人把它当全额 */
export const costPartial = (c: UsageStats["coverage"]): boolean => c.turns > 0 && c.turnsWithCost < c.turns;

// ---- 按角色：横向条，最多 MAX_ROLES 条，其余并成「其他」 ----

export const MAX_ROLES = 8;
export type RoleBar = UsageTotals & { key: string; roleId: string; name: string; tasks: number; tokens: number; folded: number };
const addCost = (a: number | null, b: number | null): number | null => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));

/** 按 token（输入 + 输出）降序；超过 max 条时前 max-1 条照列，其余并成一条「其他」（folded = 并进去几个角色），总条数不超过 max。
 *  name 空（roleId "" = 没角色的：手工派发、聊天）留给界面写，这里不定文案 */
export function foldRoles(rows: UsageRole[], max = MAX_ROLES): RoleBar[] {
  const bars: RoleBar[] = rows.map((r) => ({ ...totalsOf(r), key: `r:${r.roleId}`, roleId: r.roleId, name: r.roleName, tasks: num(r.tasks), tokens: tokensOf(r), folded: 0 }))
    .sort((a, b) => b.tokens - a.tokens);
  if (bars.length <= max) return bars;
  const head = bars.slice(0, max - 1), rest = bars.slice(max - 1);
  const other = rest.reduce<RoleBar>((o, r) => ({
    ...o, turns: o.turns + r.turns, inputTokens: o.inputTokens + r.inputTokens, cacheReadTokens: o.cacheReadTokens + r.cacheReadTokens, cacheCreateTokens: o.cacheCreateTokens + r.cacheCreateTokens,
    outputTokens: o.outputTokens + r.outputTokens, costUsd: addCost(o.costUsd, r.costUsd), tasks: o.tasks + r.tasks, tokens: o.tokens + r.tokens, folded: o.folded + 1,
  }), { key: "other", roleId: "", name: "", turns: 0, inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 0, costUsd: null, tasks: 0, tokens: 0, folded: 0 });
  return [...head, other];
}

// ---- 每天 token：堆叠柱（下段输入含缓存、上段输出）的坐标 ----

/** 刻度取整：1 / 2 / 5 × 10^k 的步长（按 max/4 就近取），4–6 格，顶到刚好盖住 max */
export function niceTicks(max: number, target = 4): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / target, pow = 10 ** Math.floor(Math.log10(raw)), m = raw / pow;
  const step = (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * pow;
  const top = Math.ceil(max / step - 1e-9) * step, out: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) out.push(Math.round(v));
  return out;
}

export const BAR_MAX = 24, BAR_GAP = 2, BAR_RADIUS = 4, MIN_SLOT = 12;
export type Seg = { key: "input" | "output"; value: number; y: number; h: number; round: boolean };
export type DayCol = { day: string; index: number; x: number; w: number; cx: number; slotX: number; slotW: number; segs: Seg[]; total: number };
export type DayLayout = { width: number; height: number; baseY: number; top: number; left: number; plotW: number; plotH: number; ticks: { v: number; y: number }[]; cols: DayCol[]; labelEvery: number };
export type Box = { width: number; height: number; left?: number; right?: number; top?: number; bottom?: number };

/** 宽度不够（30 天 × 手机）时撑到 MIN_SLOT 一格的最小宽，外面横向滚；柱宽 ≤ 24px、占格子 60%，剩下是空气。
 *  有输出也有输入时两段之间留 2px 底色缝（从上段里扣，扣完至少 1px）；圆角只给最上面那段的顶（数据端），底边方的贴基线。
 *  值 > 0 的段至少 1px，免得「有用量但看不见」 */
export function dayLayout(days: UsageDay[], box: Box): DayLayout {
  const left = box.left ?? 44, right = box.right ?? 8, top = box.top ?? 8, bottom = box.bottom ?? 22;
  const n = Math.max(1, days.length), width = Math.max(box.width, left + right + n * MIN_SLOT), height = box.height;
  const plotW = width - left - right, plotH = Math.max(1, height - top - bottom), baseY = top + plotH;
  const max = Math.max(0, ...days.map((d) => tokensOf(d)));
  const ticks = niceTicks(max), topV = ticks[ticks.length - 1]!, scale = plotH / topV;
  const slotW = plotW / n, w = Math.max(2, Math.min(BAR_MAX, slotW * 0.6));
  const cols = days.map((d, i): DayCol => {
    const slotX = left + i * slotW, x = slotX + (slotW - w) / 2;
    const input = num(d.inputTokens), output = num(d.outputTokens);
    const inH = input > 0 ? Math.max(1, input * scale) : 0, outH = output > 0 ? Math.max(1, output * scale) : 0;
    const segs: Seg[] = [];
    if (inH) segs.push({ key: "input", value: input, y: baseY - inH, h: inH, round: !outH });
    if (outH) {
      const h = inH ? Math.max(1, outH - BAR_GAP) : outH, y = baseY - inH - outH;
      segs.push({ key: "output", value: output, y, h, round: true });
    }
    return { day: d.day, index: i, x, w, cx: x + w / 2, slotX, slotW, segs, total: input + output };
  });
  // x 轴日子标签：放不下就隔几天标一个（每个标签约 40px），最后一天总标
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 40))));
  return { width, height, baseY, top, left, plotW, plotH, ticks: ticks.map((v) => ({ v, y: baseY - v * scale })), cols, labelEvery };
}
/** 第 i 天要不要标日子：按 labelEvery 从最后一天往前数（今天总有标签） */
export const showDayLabel = (l: Pick<DayLayout, "labelEvery" | "cols">, i: number): boolean => (l.cols.length - 1 - i) % l.labelEvery === 0;

/** 一段柱子的 SVG path：round = 顶上两个角 4px 圆角（半径不超过半宽和段高），底边方的 */
export function barPath(x: number, y: number, w: number, h: number, round: boolean): string {
  const f = (v: number) => Math.round(v * 100) / 100;
  if (!round) return `M${f(x)},${f(y)}h${f(w)}v${f(h)}h${f(-w)}Z`;
  const r = Math.max(0, Math.min(BAR_RADIUS, w / 2, h));
  return `M${f(x)},${f(y + h)}V${f(y + r)}A${f(r)},${f(r)} 0 0 1 ${f(x + r)},${f(y)}H${f(x + w - r)}A${f(r)},${f(r)} 0 0 1 ${f(x + w)},${f(y + r)}V${f(y + h)}Z`;
}
