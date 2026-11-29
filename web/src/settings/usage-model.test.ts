import { describe, expect, test } from "bun:test";
import {
  BAR_GAP, MIN_SLOT, barPath, costPartial, coverageNote, dayLayout, fmtAxis, fmtCost, fmtCount, fmtTokens, foldRoles, tokenSplit, isEmptyStats, niceTicks, normalizeStats, showDayLabel, shortDay, tokensOf,
  type UsageDay, type UsageRole, type UsageStats,
} from "./usage-model.ts";

const Z = { turns: 0, inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 0, costUsd: null };
const day = (d: string, input: number, output: number, o: Partial<UsageDay> = {}): UsageDay => ({ day: d, ...Z, inputTokens: input, outputTokens: output, tasks: 0, sessions: 0, ...o });
const role = (id: string, input: number, output: number, o: Partial<UsageRole> = {}): UsageRole => ({ roleId: id, roleName: id.toUpperCase(), ...Z, inputTokens: input, outputTokens: output, tasks: 1, ...o });

describe("格式化", () => {
  test("token：< 1000 原样；k / M / B 一位小数；进位不出 1000.0k", () => {
    const table: [number, string][] = [[0, "0"], [873, "873"], [999, "999"], [1000, "1.0k"], [1234, "1.2k"], [12_345, "12.3k"], [999_949, "999.9k"], [999_960, "1.0M"],
      [1_500_000, "1.5M"], [987_654_321, "987.7M"], [999_960_000, "1.0B"], [3_200_000_000, "3.2B"], [-5, "0"], [Number.NaN, "0"]];
    for (const [n, s] of table) expect([n, fmtTokens(n)]).toEqual([n, s]);
    expect(fmtAxis(20_000)).toBe("20k");
    expect(fmtAxis(25_000)).toBe("25k");
    expect(fmtAxis(1_500_000)).toBe("1.5M");
    expect(fmtAxis(0)).toBe("0");
  });
  test("费用两位小数带 $，null =「—」；计数千分位；日子 MM-DD", () => {
    expect(fmtCost(0)).toBe("$0.00");
    expect(fmtCost(12.345)).toBe("$12.35");
    expect(fmtCost(null)).toBe("—");
    expect(fmtCount(1284)).toBe("1,284");
    expect(shortDay("2026-11-06")).toBe("11-06");
    expect(shortDay("bad")).toBe("bad");
    expect(tokensOf({ inputTokens: 10, outputTokens: 5 })).toBe(15);
  });
});

describe("token 合计牌的拆分 tokenSplit", () => {
  const ALL = { turns: 10, turnsWithModel: 10 };
  test("直接输入 = 输入 − 缓存读 − 缓存写（不为负），缓存读写并一段；老记录拆分全 0 回 null（退回「输入 · 输出」）", () => {
    expect(tokenSplit({ inputTokens: 14_500_000, cacheReadTokens: 14_000_000, cacheCreateTokens: 300_000, outputTokens: 90_000 }, ALL)).toEqual({ direct: 200_000, cache: 14_300_000, output: 90_000 });
    expect(tokenSplit({ inputTokens: 100, cacheReadTokens: 80, cacheCreateTokens: 40, outputTokens: 5 }, ALL)).toEqual({ direct: 0, cache: 120, output: 5 });   // 数对不上也不出负数
    expect(tokenSplit({ inputTokens: 1000, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 5 }, ALL)).toBeNull();
  });
  test("新老记录混着（turnsWithModel < turns）：老记录的输入含缓存但没拆，一减直接输入会被撑大 → 不拆，回 null", () => {
    // 新记录 1450 万输入里 1440 万是缓存；老记录 2000 万输入（同样几乎全是缓存）没拆分——硬拆会说「直接输入 2010 万」
    const mixed = { inputTokens: 34_500_000, cacheReadTokens: 14_400_000, cacheCreateTokens: 0, outputTokens: 300_000 };
    expect(tokenSplit(mixed, { turns: 120, turnsWithModel: 90 })).toBeNull();
    expect(tokenSplit(mixed, { turns: 120, turnsWithModel: 120 })).toEqual({ direct: 20_100_000, cache: 14_400_000, output: 300_000 });
    expect(tokenSplit(mixed, { turns: 0, turnsWithModel: 0 })).not.toBeNull();   // 没有轮次统计时不拦（拆分本身有数）
  });
});

describe("回包校验 normalizeStats", () => {
  test("没有 totals / byDay 骨架的不当统计；缺数组按空、缺数字按 0、费用缺了是 null", () => {
    expect(normalizeStats(null)).toBeNull();
    expect(normalizeStats({ ok: true })).toBeNull();
    expect(normalizeStats({ totals: {}, byDay: "x" })).toBeNull();
    const s = normalizeStats({ days: 7, from: "2026-10-31", to: "2026-11-06", generatedAt: "2026-11-06T10:00:00Z", totals: { turns: 3 }, byDay: [{ day: "2026-11-06", inputTokens: 5 }] })!;
    expect(s.totals).toEqual({ ...Z, turns: 3, sessions: 0, tasks: 0, consults: 0, dispatches: 0 });
    expect(s.byDay[0]).toEqual({ day: "2026-11-06", ...Z, inputTokens: 5, tasks: 0, sessions: 0 });
    expect([s.byRole, s.byModel, s.byKind, s.topSessions]).toEqual([[], [], [], []]);
    expect(s.coverage).toEqual({ turns: 0, turnsWithModel: 0, turnsWithCost: 0, firstDetailedAt: null });
  });
  test("全 0 才算「这 N 天没有用量」", () => {
    const s = normalizeStats({ days: 7, totals: {}, byDay: [] })!;
    expect(isEmptyStats(s)).toBe(true);
    expect(isEmptyStats({ ...s, totals: { ...s.totals, consults: 1 } })).toBe(false);
    expect(isEmptyStats({ ...s, totals: { ...s.totals, outputTokens: 1 } })).toBe(false);
  });
});

describe("覆盖率提示", () => {
  const cov = (turns: number, withModel: number, withCost: number, first: string | null = null): UsageStats["coverage"] => ({ turns, turnsWithModel: withModel, turnsWithCost: withCost, firstDetailedAt: first });
  test("有轮次没带模型明细才提示；带上 firstDetailedAt", () => {
    expect(coverageNote(cov(0, 0, 0))).toBeNull();
    expect(coverageNote(cov(10, 10, 10))).toBeNull();
    expect(coverageNote(cov(10, 4, 4, "2026-11-05T08:00:00Z"))).toEqual({ oldTurns: 6, turns: 10, since: "2026-11-05T08:00:00Z" });
    expect(coverageNote(cov(10, 0, 0))).toEqual({ oldTurns: 10, turns: 10, since: null });
  });
  test("费用只覆盖部分轮次（Codex 不报费用 / 老记录）时 tile 要写「只含 x/y 轮」", () => {
    expect(costPartial(cov(10, 10, 10))).toBe(false);
    expect(costPartial(cov(10, 10, 7))).toBe(true);
    expect(costPartial(cov(0, 0, 0))).toBe(false);
  });
});

describe("按角色折「其他」", () => {
  test("≤ 8 条照列，按 token 降序（不信服务端顺序）", () => {
    const bars = foldRoles([role("a", 10, 0), role("b", 50, 10), role("", 30, 0, { roleName: "" })]);
    expect(bars.map((b) => [b.key, b.tokens])).toEqual([["r:b", 60], ["r:", 30], ["r:a", 10]]);
    expect(bars.every((b) => b.folded === 0)).toBe(true);
  });
  test("超过 8 条：前 7 条照列，其余并成一条「其他」（总条数 8，合计不丢）；费用全 null 仍是 null，有一个就加", () => {
    const rows = Array.from({ length: 11 }, (_, i) => role(`r${i}`, 1000 - i * 10, 0, { turns: 1, tasks: 2, costUsd: i === 9 ? 0.5 : null }));
    const bars = foldRoles(rows);
    expect(bars.length).toBe(8);
    expect(bars.slice(0, 7).map((b) => b.roleId)).toEqual(["r0", "r1", "r2", "r3", "r4", "r5", "r6"]);
    const other = bars[7]!;
    expect([other.key, other.folded, other.tokens, other.turns, other.tasks, other.costUsd]).toEqual(["other", 4, 930 + 920 + 910 + 900, 4, 8, 0.5]);
    expect(bars.reduce((s, b) => s + b.tokens, 0)).toBe(rows.reduce((s, r) => s + tokensOf(r), 0));
    expect(foldRoles(rows.map((r) => ({ ...r, costUsd: null })))[7]!.costUsd).toBeNull();
    expect(foldRoles([])).toEqual([]);
  });
});

describe("每天 token 堆叠坐标", () => {
  test("刻度 1/2/5 取整、顶盖住最大值；全 0 时给 [0, 1] 不除零", () => {
    expect(niceTicks(0)).toEqual([0, 1]);
    expect(niceTicks(87)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(niceTicks(4_200_000)).toEqual([0, 1_000_000, 2_000_000, 3_000_000, 4_000_000, 5_000_000]);
    expect(niceTicks(100)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(niceTicks(30_000)).toEqual([0, 10_000, 20_000, 30_000]);
  });
  test("下段输入贴基线、上段输出在上、中间 2px 底色缝；圆角只给顶段；柱 ≤ 24px 居中在格子里", () => {
    const l = dayLayout([day("2026-11-05", 600, 200), day("2026-11-06", 0, 0), day("2026-11-07", 1000, 0)], { width: 400, height: 200, left: 40, right: 0, top: 0, bottom: 20 });
    expect([l.plotW, l.plotH, l.baseY]).toEqual([360, 180, 180]);
    expect(l.ticks.map((t) => t.v)).toEqual([0, 200, 400, 600, 800, 1000]);
    const [a, b, c] = l.cols;
    expect(a!.w).toBe(24);                                 // 格子 120，60% = 72 → 封顶 24
    expect(a!.x).toBeCloseTo(40 + (120 - 24) / 2);
    const [inA, outA] = a!.segs;
    expect([inA!.key, inA!.round, inA!.y, inA!.h]).toEqual(["input", false, 180 - 108, 108]);
    expect([outA!.key, outA!.round]).toEqual(["output", true]);
    expect(outA!.y).toBeCloseTo(180 - 108 - 36);
    expect(outA!.h).toBeCloseTo(36 - BAR_GAP);               // 缝从上段里扣
    expect(outA!.y + outA!.h + BAR_GAP).toBeCloseTo(inA!.y); // 两段之间正好 2px
    expect(b!.segs).toEqual([]);                             // 0 的那天什么也不画
    expect(c!.segs.map((s) => [s.key, s.round, s.h])).toEqual([["input", true, 180]]); // 只有输入：它自己就是数据端
  });
  test("很小但不为 0 的段至少 1px；30 天放不下时撑到每格 MIN_SLOT、外面横滚；日子标签隔天标、今天总有", () => {
    const tiny = dayLayout([day("d1", 1_000_000, 1)], { width: 300, height: 200 });
    expect(tiny.cols[0]!.segs.find((s) => s.key === "output")!.h).toBe(1);
    const days = Array.from({ length: 30 }, (_, i) => day(`2026-10-${String(i + 1).padStart(2, "0")}`, 100, 10));
    const l = dayLayout(days, { width: 200, height: 200, left: 44, right: 8 });
    expect(l.width).toBe(44 + 8 + 30 * MIN_SLOT);
    expect(l.cols[0]!.w).toBeLessThanOrEqual(24);
    expect(showDayLabel(l, 29)).toBe(true);
    const shown = l.cols.filter((c) => showDayLabel(l, c.index)).length;
    expect(shown).toBeLessThan(30);
    expect(shown).toBeGreaterThan(1);
    const wide = dayLayout(days.slice(0, 7), { width: 800, height: 200 });
    expect(wide.cols.every((c) => showDayLabel(wide, c.index))).toBe(true);
  });
  test("barPath：方段四角直角；圆角段只在顶上两角、半径不超过 4 / 半宽 / 段高", () => {
    expect(barPath(0, 10, 20, 30, false)).toBe("M0,10h20v30h-20Z");
    expect(barPath(0, 10, 20, 30, true)).toBe("M0,40V14A4,4 0 0 1 4,10H16A4,4 0 0 1 20,14V40Z");
    expect(barPath(0, 10, 4, 30, true)).toContain("A2,2");   // 窄柱：半宽 2
    expect(barPath(0, 10, 20, 1, true)).toContain("A1,1");   // 矮段：段高 1
  });
});
