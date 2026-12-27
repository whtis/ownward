// 设置页分节与归节表（2026-11-09 按「我想改什么」重排）。schema 用 config.default.json 现场生成（和 daemon 的 GET /api/settings/schema 同一个函数）。
// 防再犯：① 有可编辑字段却没有任何一节渲染（2026-11-09 pipeline / assistant 等七个根界面上找不到）→ 每个字段都要归到一个已登记的块；
// ② 归节表里留着指向已删字段的前缀；③ 常用组第一屏混进高风险项；④ 旧书签的节 id 落空。
import { describe, expect, test } from "bun:test";
import { buildSettingsSchema } from "../../../src/config/schema.ts";
import { fieldLabel, flattenSchema, leafLabel } from "./control-model.ts";
import { BLOCKS, PLACEMENT, placeOf } from "./placement.ts";
import { OLD_SECTION_IDS, SETTINGS_GROUPS, SETTINGS_SECTIONS, sectionOf } from "./sections.ts";
import { fieldTexts, searchSettings } from "./search-model.ts";

const schema = buildSettingsSchema(await Bun.file(new URL("../../../config.default.json", import.meta.url)).json()) as any;
const fields = flattenSchema(schema);
const editable = fields.filter((f) => f.metadata?.editable);
const ids = SETTINGS_SECTIONS.map((s) => s.id);

test("导航：五组 12 节，id 不重复，每节都在某一组里，组的顺序就是导航顺序", () => {
  expect(SETTINGS_GROUPS.map((g) => g.id)).toEqual(["common", "work", "outside", "system", "status"]);
  expect(ids).toEqual(["general", "notify", "approvals", "models", "assistant", "dispatch", "labs", "connectors", "vault", "skills", "system", "status"]);
  expect(new Set(ids).size).toBe(ids.length);
  // 同组的节在表里挨着：窄屏横条不显示组头，顺序靠表本身
  const order = SETTINGS_SECTIONS.map((s) => SETTINGS_GROUPS.findIndex((g) => g.id === s.group));
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

test("截图清单（scripts/web-shots.ts）跟着新节走", async () => {
  const { SETTINGS } = await import("../../../scripts/web-shots.ts");
  expect(SETTINGS).toEqual(ids);
});

test("schema 里每个可编辑（非 internal）字段恰好归到一个节的一个已登记的块", () => {
  expect(editable.length).toBeGreaterThan(50);
  expect(editable.filter((f) => !placeOf(f.pointer)).map((f) => f.pointer)).toEqual([]);
  expect(editable.map((f) => [f.pointer, placeOf(f.pointer)!]).filter(([, [s, b]]) => !BLOCKS[s as never]?.[b as string]).map(([p]) => p)).toEqual([]);
});

test("归节表不过期：每个前缀都还管着至少一个可编辑字段，指的节都存在；最长前缀优先、按段比", () => {
  expect(Object.keys(PLACEMENT).filter((k) => !editable.some((f) => f.pointer === k || f.pointer.startsWith(`${k}/`)))).toEqual([]);
  expect(Object.values(PLACEMENT).filter(([s]) => !ids.includes(s))).toEqual([]);
  expect(placeOf("/assistant/provider")).toEqual(["models", "assistant"]);
  expect(placeOf("/assistant/model")).toEqual(["models", "assistant"]);
  expect(placeOf("/assistant/mode")).toEqual(["assistant", "main"]);
  expect(placeOf("/assistant/name")).toEqual(["general", "basic"]);
  expect(placeOf("/llm/claudeBin")).toEqual(["system", "bins"]);
  expect(placeOf("/llm/claudeModel")).toEqual(["models", "llm"]);
  expect(placeOf("/llm/agyModel")).toEqual(["models", "llm"]);
  expect(placeOf("/llm/codebuddyModel")).toEqual(["models", "llm"]);
  expect(placeOf("/dispatch/defaults/model")).toEqual(["models", "dispatch"]);
  expect(placeOf("/dispatch/defaults/dir")).toEqual(["dispatch", "defaults"]);
  expect(placeOf("/dispatch/worktreeRoot")).toEqual(["dispatch", "more"]);
  expect(placeOf("/approval/precheck/engine")).toEqual(["models", "precheck"]);
  expect(placeOf("/activeEngine/provider")).toEqual(["models", "active"]);
  expect(placeOf("/heartbeat/enabled")).toEqual(["assistant", "rhythm"]);
  expect(placeOf("/triage/intervalMin")).toEqual(["assistant", "triage"]);
  expect(placeOf("/assistantX/y")).toBeNull();
});

test("一个设置只住一处：选模型 / 引擎 / 深度的字段全在「模型」节；功能节的只读模型行指的都是「模型」节里的字段", () => {
  const modelish = editable.filter((f) => /(^|\/)(model|\w+Model|effort|engine)$/.test(f.pointer) || /^\/(?:dispatch\/defaults|activeEngine|assistant)\/provider$/.test(f.pointer));
  expect(modelish.length).toBeGreaterThanOrEqual(12);
  expect(modelish.filter((f) => placeOf(f.pointer)![0] !== "models").map((f) => f.pointer)).toEqual([]);
  const refs = Object.values(BLOCKS).flatMap((bs) => Object.values(bs!).flatMap((m) => m.models || []));
  expect(refs.length).toBeGreaterThanOrEqual(4);
  expect(refs.filter((p) => placeOf(p)?.[0] !== "models" || !editable.some((f) => f.pointer === p))).toEqual([]);
});

test("自定义渲染的块显式登记：审批策略、语言、实验室由分节自己画", () => {
  expect(placeOf("/approval/highRisk")).toEqual(["approvals", "policy"]);
  expect(BLOCKS.approvals?.policy?.custom).toBe(true);
  expect(placeOf("/lang")).toEqual(["general", "lang"]);
  expect(BLOCKS.general?.lang?.custom).toBe(true);
  expect(placeOf("/labs/rooms")).toEqual(["labs", "experiments"]);
  expect(BLOCKS.labs?.experiments?.custom).toBe(true);
});

test("常用组第一屏没有高风险项；每节第一屏最多三块", () => {
  const common = new Set<string>(SETTINGS_SECTIONS.filter((s) => s.group === "common").map((s) => s.id));
  const risky = editable.filter((f) => f.metadata?.risk === "high" || f.metadata?.risk === "critical").filter((f) => {
    const [s, b] = placeOf(f.pointer)!;
    return common.has(s) && !BLOCKS[s]?.[b]?.adv;
  });
  expect(risky.map((f) => f.pointer)).toEqual([]);
  expect(Object.entries(BLOCKS).filter(([, bs]) => Object.values(bs!).filter((m) => !m.adv).length > 3).map(([s]) => s)).toEqual([]);
});

test("旧地址不失效：旧节 id 转新节（run / usage 均落到系统状态），其余同名不变，认不得回默认节「通用」", () => {
  expect(OLD_SECTION_IDS).toEqual({ run: "status", usage: "status", engines: "models", ui: "general", worktrees: "dispatch" });
  for (const [o, n] of Object.entries(OLD_SECTION_IDS)) expect(sectionOf(o)).toBe(n);
  for (const same of ["assistant", "dispatch", "approvals", "connectors", "skills", "status"]) expect(sectionOf(same)).toBe(same as never);
  expect(sectionOf("nope")).toBe("general");
  expect(sectionOf(null)).toBe("general");
});

test("标签自己说得清：可编辑字段的人话标签两两不重复", () => {
  const seen = new Map<string, string[]>();
  for (const f of editable) seen.set(leafLabel(f.pointer), [...(seen.get(leafLabel(f.pointer)) || []), f.pointer]);
  expect([...seen].filter(([, ps]) => ps.length > 1)).toEqual([]);
  // 扩展开关按 id 现拼，装几个扩展都不重名；显示时走带占位的词条
  expect(leafLabel("/verticals/dev/enabled")).toBe("启用扩展 dev");
  expect(fieldLabel("/verticals/a~1b/enabled", (k, ...a) => (k === "启用扩展 {0}" ? `Enable extension ${a[0]}` : k))).toBe("Enable extension a/b");
  expect(fieldLabel("/heartbeat/enabled", (k) => k)).toBe("启用心跳");
});

describe("搜索", () => {
  const id = (s: string) => s;
  test("中文标签命中：「卡住」找出卡住巡检字段并归到派发；「模型」找出派发默认模型并归到模型", () => {
    const g = searchSettings(fields, "卡住", id);
    const d = g.find((x) => x.id === "dispatch")!;
    expect(d.pointers.has("/watchdog/enabled")).toBe(true);
    expect(d.pointers.has("/watchdog/stuckMinutes")).toBe(true);
    const m = searchSettings(fields, "派发", id);
    expect(m.find((x) => x.id === "models")?.pointers.has("/dispatch/defaults/model")).toBe(true);
    expect(m.map((x) => x.id).indexOf("models")).toBeLessThan(m.map((x) => x.id).indexOf("dispatch"));   // 按新节顺序分组
  });
  test("pointer、分组名、块名、英文译文也算；几个词要都命中", () => {
    expect(searchSettings(fields, "autoCompact", id).find((x) => x.id === "dispatch")?.pointers.has("/engine/autoCompact")).toBe(true);
    expect(searchSettings(fields, "会话引擎 压缩", id).flatMap((g) => [...g.pointers])).toContain("/engine/autoCompact");
    expect(searchSettings(fields, "watchdog stuck", id).flatMap((g) => [...g.pointers])).toEqual(["/watchdog/stuckMinutes"]);
    expect(searchSettings(fields, "active engine", id, { 当前活跃引擎: "Active engine" }).flatMap((g) => [...g.pointers])).toContain("/activeEngine/provider");
    expect(searchSettings(fields, "zzzznottranslated", id)).toEqual([]);
  });
  test("custom 块的字段不就地出，给定位链接；空查询不搜；搜不到返回空", () => {
    const a = searchSettings(fields, "高危命令", id);
    expect(a.find((x) => x.id === "approvals")).toMatchObject({ jumps: ["/approval/highRisk"] });
    expect(a.find((x) => x.id === "approvals")?.pointers.size).toBe(0);
    const labHit = searchSettings(fields, "协作室", id);
    expect(labHit.find((x) => x.id === "labs")).toMatchObject({ jumps: ["/labs/rooms"] });
    expect(searchSettings(fields, "审批", id).find((x) => x.id === "models")?.pointers.has("/approval/precheck/engine")).toBe(true);
    expect(searchSettings(fields, "  ", id)).toEqual([]);
    expect(searchSettings(fields, "zzzz不存在", id)).toEqual([]);
  });
});

test("扩展开关按拼出来的标签也搜得到：中文「启用扩展 dev」、英文词典里的「Enable extension dev」", () => {
  const texts = fieldTexts({ pointer: "/verticals/dev/enabled" }, (k) => k, { "启用扩展 {0}": "Enable extension {0}" }).filter(Boolean).join("\n");
  expect(texts).toContain("启用扩展 dev");
  expect(texts).toContain("Enable extension dev");
});

test("设置搜索中分别按中文、英文和点分路径定位 Codex 分叉或加速", () => {
  for (const [leaf, terms] of [
    ["fork", ["会话分叉", "fork", "providers.codex.fork"]],
    ["serviceTier", ["GPT 加速", "Fast", "providers.codex.serviceTier"]],
  ] as const) for (const term of terms) {
    const models = searchSettings(fields, term, k => k).find(section => section.id === "models");
    expect(models?.pointers.has("/providers/codex/" + leaf)).toBe(true);
  }
});
