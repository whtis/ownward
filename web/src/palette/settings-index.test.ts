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
  expect(items.length).toBeGreaterThanOrEqual(55);
  expect(new Set(items.map((x) => x.key)).size).toBe(items.length);
  expect(items.find((x) => x.key === "field:/dispatch/defaults/model")).toMatchObject({ group: "setting", label: "派发兜底模型", hint: "模型 · 派发兜底（未设活跃引擎时）", target: { route: { tab: "settings", item: "models", field: "/dispatch/defaults/model" } } });
  expect(items.some((x) => x.key === "field:/release/observationSec")).toBe(false);   // internal 不出
  expect(settingItems(null, tr)).toEqual([]);
});

test("输「卡住」直达「启用卡住巡检」，英文译文也能搜", () => {
  const all = localItems({ sections: [], work: [], settings: settingItems(schema, tr, { 启用卡住巡检: "Enable stuck monitor" }) });
  const hit = filterLocal(all, "卡住").find((x) => x.label === "启用卡住巡检");
  expect(hit?.target).toEqual({ route: { tab: "settings", item: "dispatch", field: "/watchdog/enabled" } });
  expect(filterLocal(all, "enable stuck").map((x) => x.key)).toEqual(["field:/watchdog/enabled"]);
  expect(filterLocal(all, "/watchdog/enabled").map((x) => x.key)).toEqual(["field:/watchdog/enabled"]);
  expect(filterLocal(all, "watchdog").length).toBe(0);   // pointer 不以 / 开头时不参与匹配
});

test("分叉和加速在 ⌘K 里可以按名称、旧名和路径定位", () => {
  const all = localItems({ sections: [], work: [], settings: settingItems(schema, tr) });
  for (const [leaf, queries] of [
    ["fork", ["分叉续聊", "会话分叉", "providers.codex.fork", "/providers/codex/fork"]],
    ["serviceTier", ["Fast", "加速", "providers.codex.serviceTier", "service_tier"]],
  ] as const) for (const query of queries) {
    expect(filterLocal(all, query).find(x => x.key === "field:/providers/codex/" + leaf)?.target).toEqual({
      route: { tab: "settings", item: "models", field: "/providers/codex/" + leaf },
    });
  }
});
