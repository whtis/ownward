// ⌘K 设置项索引：用 config.default.json 现场生成的 schema（同 daemon GET /api/settings/schema），每个可编辑字段一条，
// 输「评审」能选到「跳过的段」，选中去它住的那一节并定位。
import { expect, test } from "bun:test";
import { buildSettingsSchema } from "../../../src/config/schema.ts";
import { filterLocal, localItems } from "./model.ts";
import { settingItems } from "./settings-index.ts";

const schema = buildSettingsSchema(await Bun.file(new URL("../../../config.default.json", import.meta.url)).json()) as any;
const tr = (k: string) => k;

test("每个可编辑字段一条设置项，标签是人话、提示是「节 · 块」", () => {
  const items = settingItems(schema, tr);
  expect(items.length).toBeGreaterThanOrEqual(80);
  expect(new Set(items.map((x) => x.key)).size).toBe(items.length);
  expect(items.find((x) => x.key === "field:/dispatch/defaults/model")).toMatchObject({ group: "setting", label: "派发默认模型", hint: "模型 · 派发默认", target: { route: { tab: "settings", item: "models", field: "/dispatch/defaults/model" } } });
  expect(items.some((x) => x.key === "field:/release/observationSec")).toBe(false);   // internal 不出
  expect(settingItems(null, tr)).toEqual([]);
});

test("输「评审」直达「跳过的段」（选项名命中），英文译文也能搜", () => {
  const all = localItems({ sections: [], work: [], settings: settingItems(schema, tr, { 跳过的段: "Skipped stages" }) });
  const hit = filterLocal(all, "评审").find((x) => x.label === "跳过的段");
  expect(hit?.target).toEqual({ route: { tab: "settings", item: "pipeline", field: "/pipeline/coding/skip" } });
  expect(filterLocal(all, "skipped stages").map((x) => x.key)).toEqual(["field:/pipeline/coding/skip"]);
  expect(filterLocal(all, "/pipeline/coding/skip").map((x) => x.key)).toEqual(["field:/pipeline/coding/skip"]);
  expect(filterLocal(all, "pipeline").length).toBe(0);   // pointer 不以 / 开头时不参与匹配
});
