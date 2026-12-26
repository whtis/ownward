import { expect, test } from "bun:test";
import { blocks, type Line, type TableBlock } from "./text.ts";
import { CELL_PAD, CELL_LH, layoutTable } from "./table.ts";

const measure = (s: string) => Array.from(s).reduce((w, ch) => w + (ch.charCodeAt(0) < 128 ? 6.5 : 12), 0);
const table = (md: string) => blocks(md)[0] as TableBlock;
const cellText = (cell: { lines: Line[] }) => cell.lines.flatMap((l) => l.segs.map((s) => s.text)).join("");
const wide = table([
  "| 指标 | 分类 | 排除数量（`ignored_count`） | 原始比例（`gross`） | 调整后比例（`net`） | 比例变化 |",
  "| --- | --- | --- | --- | --- | --- |",
  "| **总计** | **甲** | **10** | `90 / 110`（**81.82%**） | `90 / 100`（**90.00%**） | **+8.18 pp** |",
  "| `A-1` 一段需要换行的中文指标名 | 甲 | 1 | `3 / 4`（75.00%） | `3 / 3`（**100.00%**） | +25.00 pp |",
  "| `A-2` 第二项 | 乙 | 9 | `87 / 106`（82.08%） | `87 / 97`（**89.69%**） | 备注含 2 条特殊记录 |",
].join("\n"));

test("分享表格识别对齐、字面竖线和独立的相邻表格，段落与围栏不并进表中", () => {
  const md = "类别 | 代号 | 数量\n:-- | :--: | --:\n甲\\|乙 | `a|b` | 3\n\n| A | B |\n| - | - |\n| 1 | 2 |";
  const list = blocks(md + "\n> 备注 A | B\n~~~~md\n~~~\n" + md + "\n~~~~");
  expect(list.map((b) => b.type)).toEqual(["table", "table", "quote", "code"]);
  expect(list[0]).toEqual({ type: "table", rows: [["类别", "代号", "数量"], ["甲|乙", "`a|b`", "3"]], align: ["left", "center", "right"] });
  expect(list[3]).toEqual({ type: "code", lang: "md", lines: ["~~~", ...md.split("\n")] });
});

test("提问原文只单独排版表格，保留其它内容和围栏中的示例", () => {
  const raw = "请看 **原文**\n\n```md\n| 字面 | 表格 |\n```";
  const md = "| 指标 | 值 |\n| --- | --- |\n| A | **1** |";
  expect(blocks(raw + "\n" + md + "\n> 说明 | 引文", true)).toEqual([
    { type: "p", text: raw }, table(md), { type: "p", text: "> 说明 | 引文" },
  ]);
  const example = "- ~~~md\n" + md + "\n  ~~~";
  expect(blocks(example, true)).toEqual([{ type: "p", text: example }]);
  expect(blocks(example)).toEqual([{ type: "code", lang: "md", lines: md.split("\n") }]);
});

test("六列宽表按纸宽分组，首列重复、数据齐全、行内样式与数值对齐保留", () => {
  for (const width of [668, 342]) {
    const { panels, omitted } = layoutTable(wide, width, 80, measure);
    expect(omitted).toBe(0);
    expect(panels.map((p) => p.widths.length)).toEqual(width === 668 ? [6] : [3, 4]);
    for (const { widths, rows } of panels) {
      expect(widths.reduce((s, w) => s + w, 0)).toBeCloseTo(width);
      expect(rows.length).toBe(wide.rows.length);
      expect(rows.map((r) => cellText(r.cells[0]).replace(/ /g, ""))).toEqual(["指标", "总计", "A-1一段需要换行的中文指标名", "A-2第二项"]);
      for (const row of rows) row.cells.forEach((cell, j) => {
        expect(row.height).toBeGreaterThan(cell.lines.length * CELL_LH);
        for (const line of cell.lines) expect(line.w).toBeLessThanOrEqual(widths[j] - 2 * CELL_PAD);
        expect(cellText(cell)).not.toMatch(/[`|]|\*\*/);
      });
    }
    const rows = panels.at(-1)!.rows;
    expect(rows[0].cells[0].lines[0].segs[0].style).toBe("bold");
    expect(rows[1].cells[0].lines[0].segs[0].style).toBe("bold");
    expect(rows[1].cells.at(-1)!.align).toBe("right");
    expect(cellText(rows[3].cells.at(-1)!)).toBe("备注含 2 条特殊记录");
    const rate = rows[2].cells.at(-2)!;
    expect(rate.align).toBe("right");
    expect(cellText(rate)).toBe("3 / 3（100.00%）");
    expect(rate.lines.flatMap((l) => l.segs.map((s) => s.style))).toEqual(["code", "number", "boldNumber", "number"]);
  }
});

test("不等长的行补空格，超长标识符逐字换行，按指定对齐且保留算式与嵌套代码", () => {
  const id = "long_id".repeat(18);
  const source = table("|甲|乙|丙|\n|:--|:--:|--:|\n|1|**`net_*`**<br>2 * 3 * 4|`" + id + "`|\n|2|");
  const [{ widths, rows }] = layoutTable(source, 342, 80, measure).panels;
  const cells = rows[1].cells;
  expect(cells.map((c) => c.align)).toEqual(["left", "center", "right"]);
  expect(cells[1].lines[0].segs[0].style).toBe("boldCode");
  expect(cellText(cells[1])).toBe("net_*2 * 3 * 4");
  expect(cellText(cells[2])).toBe(id);
  for (const line of cells[2].lines) expect(line.w).toBeLessThanOrEqual(widths[2] - 2 * CELL_PAD);
  expect(rows[2].cells.map(cellText)).toEqual(["2", "", ""]);
});

test("超过分享行数上限时只省略整行，所有分组都停在同一条记录", () => {
  const result = layoutTable(wide, 342, 8, measure);
  const [first, second] = result.panels;
  expect(result.used).toBeLessThanOrEqual(8);
  expect(result.omitted).toBeGreaterThan(0);
  expect(first.rows.length).toBe(second.rows.length);
  expect(first.rows.length + result.omitted).toBe(wide.rows.length);
});
