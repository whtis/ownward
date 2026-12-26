// 只算版面，预量高度和最终绘制共用同一套字体、列宽和折行规则。
import { inline, wrap, type Alignment, type Line, type Run, type TableBlock } from "./text.ts";

export const CELL_PAD = 6, CELL_LH = 18;
const ROW_PAD = 5;
type Measure = (s: string, style: string) => number;
type Cell = { align: Alignment; lines: Line[] };
type Row = { cells: Cell[]; lineCount: number; height: number };
export type Panel = { widths: number[]; rows: Row[] };

function prepareCell(s: string, header: boolean) {
  const runs = inline(s, true);
  const plain = runs.map((r) => r.text).join("");
  const numeric = !header && /\d/.test(plain) && /^[\s\d.,+%％()（）/:$¥€−-]+(?:pp)?$/i.test(plain);
  for (const r of runs) {
    if (r.style === "code" || r.style === "boldCode") continue;
    r.text = r.text.replace(/<br\s*\/?>/gi, "\n");
    if (header) r.style = "bold";
    else if (numeric) r.style = r.style === "bold" ? "boldNumber" : "number";
  }
  // 窄列里把括注（字段名、百分比等）整体移至下一行。同一列统一换行，便于纵向比较。
  const compact = /.[（(][^（）()]+[）)]$/.test(plain) ? runs.map((r) =>
    r.style === "code" || r.style === "boldCode" ? r : { ...r, text: r.text.replace(/[（(]/, "\n$&") }) : runs;
  return { runs, compact, numeric };
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

// 短列按内容留足，长列平分剩余空间，避免单条超长备注挤垮其它列。
function fitWidths(wanted: number[], width: number) {
  const extra = Math.max(0, width - sum(wanted)) / wanted.length;
  const widths = wanted.map((w) => w + extra);
  let remaining = width;
  const ascending = widths.map((_, i) => i).sort((a, b) => widths[a] - widths[b]);
  ascending.forEach((i, n) => {
    widths[i] = Math.min(widths[i], remaining / (widths.length - n));
    remaining -= widths[i];
  });
  return widths;
}

export function layoutTable(table: TableBlock, width: number, budget: number, measure: Measure) {
  const panels: Panel[] = [];
  const count = table.rows.reduce((n, row) => Math.max(n, row.length), 0);
  // 长图没有横向滚动。预留行名，每组均分其余列，后续组重复首列。
  const capacity = Math.max(1, Math.floor((width - 90) / 78));
  const groups = Math.max(1, Math.ceil((count - 1) / capacity));
  if (groups > budget) return { panels, used: 0, omitted: table.rows.length };
  const rows = table.rows.slice(0, budget).map((row, i) => row.map((s) => prepareCell(s, i === 0)));
  const natural = (runs: Run[]) => wrap(measure, runs, Infinity, true).reduce((max, l) => Math.max(max, l.w), 0);
  const columns = Array.from({ length: count }, (_, i) => {
    const cells = rows.map((row) => row[i] ?? prepareCell("", false));
    const desired = (key: "runs" | "compact") => Math.ceil(Math.max(...cells.map((c) => natural(c[key])))) + 2 * CELL_PAD;
    const numeric = cells.filter((c) => c.numeric).length > (cells.length - 1) / 2;
    const align = table.align[i] ?? (numeric ? "right" : "left");
    return { cells, align, full: desired("runs"), compact: desired("compact") };
  });

  let start = 1;
  for (let g = 0; g < groups; g++) {
    const end = start + Math.floor((count - start) / (groups - g));
    const cols = [columns[0], ...columns.slice(start, end)];
    start = end;
    const narrow = sum(cols.map((c) => c.full)) > width;
    const widths = fitWidths(cols.map((c) => narrow ? c.compact : c.full), width);
    const panelRows = rows.map((_, i) => {
      const cells = cols.map((col, j) => {
        const cell = col.cells[i], runs = widths[j] < col.full ? cell.compact : cell.runs;
        const room = widths[j] - 2 * CELL_PAD;
        let lines = wrap(measure, runs, room, true);
        // 编号和行名排不下时，优先把编号单独放在一行。
        if (!j && lines.length > 1 && runs[0]?.style === "code" && /^\s+\S/.test(runs[1]?.text ?? "")) {
          lines = wrap(measure, [runs[0], { text: "\n", style: "body" }, ...runs.slice(1)], room, true);
        }
        return { align: col.align, lines };
      });
      const lineCount = Math.max(...cells.map((c) => c.lines.length));
      return { cells, lineCount, height: lineCount * CELL_LH + 2 * ROW_PAD };
    });
    panels.push({ widths, rows: panelRows });
  }

  // 分享图有单条消息行数上限。只在完整行之间省略，分组时各组保留相同的记录。
  let used = 0, shown = 0;
  for (; shown < rows.length; shown++) {
    const cost = sum(panels.map((p) => p.rows[shown].lineCount));
    if (used + cost > budget) break;
    used += cost;
  }
  for (const panel of panels) panel.rows.length = shown;
  return { panels: shown ? panels : [], used, omitted: table.rows.length - shown };
}
