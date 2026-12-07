// 通用柱状图纯几何布局与数字格式化（无 DOM、无 i18n、零依赖）：
// 由设置页「用量统计」与插件中心「声明式看板（trend-bars / bar-list）」共同复用。
// 遵循 web/DESIGN.md：细柱 ≤ 24px、只在数据端 4px 圆角、相邻堆叠段留 2px 底色缝、单轴、刻度取整。

export const BAR_MAX = 24;
export const BAR_GAP = 2;
export const BAR_RADIUS = 4;
export const MIN_SLOT = 12;

const safeNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** token / 大数缩写：< 1000 原样整数；之后 k / M / B，1 位小数（999.96k 进位成 1.0M） */
export function fmtCompactNum(n: number): string {
  const v = Math.max(0, Math.round(safeNum(n)));
  if (v < 1000) return String(v);
  const units: [number, string][] = [[1e9, "B"], [1e6, "M"], [1e3, "k"]];
  for (let i = 0; i < units.length; i++) {
    const [base, u] = units[i]!;
    if (v < base) continue;
    const s = (v / base).toFixed(1);
    if (Number(s) >= 1000 && i > 0) return `${(v / units[i - 1]![0]).toFixed(1)}${units[i - 1]![1]}`;
    return `${s}${u}`;
  }
  return String(v);
}

/** 轴刻度：同 fmtCompactNum 但去掉 .0 */
export const fmtAxisNum = (n: number): string => fmtCompactNum(n).replace(/\.0(?=[kMB]$)/, "");

/** 千分位整数 */
export const fmtInteger = (n: number): string => Math.round(safeNum(n)).toLocaleString("en-US");

/** 日期短标：YYYY-MM-DD → MM-DD */
export const shortDayLabel = (day: string): string => (/^\d{4}-\d{2}-\d{2}$/.test(day) ? day.slice(5) : day);

/** 刻度取整：1 / 2 / 5 × 10^k 的步长，4–6 格，顶到刚好盖住 max */
export function niceTicks(max: number, target = 4): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const m = raw / pow;
  const step = (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * pow;
  const top = Math.ceil(max / step - 1e-9) * step;
  const out: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) out.push(Math.round(v));
  return out;
}

/** 一段柱子的 SVG path：round = 顶上两个角 4px 圆角（半径不超过半宽和段高），底边方的 */
export function barPath(x: number, y: number, w: number, h: number, round: boolean): string {
  const f = (v: number) => Math.round(v * 100) / 100;
  if (!round) return `M${f(x)},${f(y)}h${f(w)}v${f(h)}h${f(-w)}Z`;
  const r = Math.max(0, Math.min(BAR_RADIUS, w / 2, h));
  return `M${f(x)},${f(y + h)}V${f(y + r)}A${f(r)},${f(r)} 0 0 1 ${f(x + r)},${f(y)}H${f(x + w - r)}A${f(r)},${f(r)} 0 0 1 ${f(x + w)},${f(y + r)}V${f(y + h)}Z`;
}

export interface StackedBarInput {
  x: string;
  s1: number;
  s2?: number;
}

export interface StackedBarSeg {
  series: 1 | 2;
  value: number;
  y: number;
  h: number;
  round: boolean;
}

export interface StackedBarCol {
  xLabel: string;
  index: number;
  x: number;
  w: number;
  cx: number;
  slotX: number;
  slotW: number;
  segs: StackedBarSeg[];
  total: number;
}

export interface StackedBarLayout {
  width: number;
  height: number;
  baseY: number;
  top: number;
  left: number;
  plotW: number;
  plotH: number;
  ticks: { v: number; y: number }[];
  cols: StackedBarCol[];
  labelEvery: number;
}

export interface ChartBox {
  width: number;
  height: number;
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
}

export function stackedBarLayout(rows: readonly StackedBarInput[], box: ChartBox): StackedBarLayout {
  const left = box.left ?? 44;
  const right = box.right ?? 8;
  const top = box.top ?? 8;
  const bottom = box.bottom ?? 22;
  const n = Math.max(1, rows.length);
  const width = Math.max(box.width, left + right + n * MIN_SLOT);
  const height = box.height;
  const plotW = width - left - right;
  const plotH = Math.max(1, height - top - bottom);
  const baseY = top + plotH;
  const max = Math.max(0, ...rows.map((r) => Math.max(0, safeNum(r.s1)) + Math.max(0, safeNum(r.s2))));
  const ticks = niceTicks(max);
  const topV = ticks[ticks.length - 1]!;
  const scale = plotH / topV;
  const slotW = plotW / n;
  const w = Math.max(2, Math.min(BAR_MAX, slotW * 0.6));

  const cols = rows.map((r, i): StackedBarCol => {
    const slotX = left + i * slotW;
    const x = slotX + (slotW - w) / 2;
    const v1 = Math.max(0, safeNum(r.s1));
    const v2 = Math.max(0, safeNum(r.s2));
    const h1 = v1 > 0 ? Math.max(1, v1 * scale) : 0;
    const h2 = v2 > 0 ? Math.max(1, v2 * scale) : 0;
    const segs: StackedBarSeg[] = [];
    if (h1) segs.push({ series: 1, value: v1, y: baseY - h1, h: h1, round: !h2 });
    if (h2) {
      const h = h1 ? Math.max(1, h2 - BAR_GAP) : h2;
      const y = baseY - h1 - h2;
      segs.push({ series: 2, value: v2, y, h, round: true });
    }
    return { xLabel: r.x, index: i, x, w, cx: x + w / 2, slotX, slotW, segs, total: v1 + v2 };
  });

  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 44))));
  return {
    width,
    height,
    baseY,
    top,
    left,
    plotW,
    plotH,
    ticks: ticks.map((v) => ({ v, y: baseY - v * scale })),
    cols,
    labelEvery,
  };
}

export const showBarXLabel = (l: Pick<StackedBarLayout, "labelEvery" | "cols">, i: number): boolean =>
  (l.cols.length - 1 - i) % l.labelEvery === 0;
