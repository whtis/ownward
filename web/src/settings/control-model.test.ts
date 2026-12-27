import { describe, expect, test } from "bun:test";
import { addChips, confirmationLabel, diffValue, fieldsUnder, flattenSchema, footerState, groupFields, groupKeyOf, groupLabel, hasLabel, isChipField, leafLabel, splitChips, parseInput, patchesOf, pointerParts, SELECT_OPTIONS, shownValue, withRemove, withValue, type Draft } from "./control-model.ts";
import type { SettingsSchema, SettingsSnapshot } from "./types.ts";

const meta = (risk = "low") => ({ editable: true, sensitive: false, restart: "paired-release", risk }) as any;
const SCHEMA: SettingsSchema = {
  version: 2,
  nodes: {
    heartbeat: { type: "object", tier: "public", default: {}, children: { intervalMin: { type: "number", tier: "public", default: 30, metadata: meta() }, enabled: { type: "boolean", tier: "public", default: true, metadata: meta() } } },
    connectors: { type: "object", tier: "public", default: {}, children: { lark: { type: "object", tier: "public", default: {}, children: { enabled: { type: "boolean", tier: "public", default: false, metadata: meta() }, groupPolicy: { type: "string", tier: "public", default: "unmuted", metadata: meta() } } } } },
    verticals: { type: "object", tier: "internal", default: {}, children: { "a/b": { type: "object", tier: "internal", default: {}, children: { enabled: { type: "boolean", tier: "advanced", default: true, metadata: meta("high") } } } } },
  },
};
const SNAP: SettingsSnapshot = { schemaVersion: 2, sourceDigest: "d", effective: { heartbeat: { intervalMin: 30, enabled: true }, connectors: { lark: { enabled: false, groupPolicy: "unmuted" } }, verticals: { "a/b": { enabled: true } } }, override: {}, provenance: {} };

test("展平：只出叶子，键里的 / 按 ~1 转义并能还原", () => {
  const f = flattenSchema(SCHEMA);
  expect(f.map((x) => x.pointer)).toEqual(["/heartbeat/intervalMin", "/heartbeat/enabled", "/connectors/lark/enabled", "/connectors/lark/groupPolicy", "/verticals/a~1b/enabled"]);
  expect(pointerParts("/verticals/a~1b/enabled")).toEqual(["verticals", "a/b", "enabled"]);
  expect(flattenSchema(null)).toEqual([]);
});

test("按根筛：不可编辑的不出；分组 = >2 段取前两段", () => {
  const f = fieldsUnder(flattenSchema(SCHEMA), ["connectors"]);
  expect(f.map((x) => x.pointer)).toEqual(["/connectors/lark/enabled", "/connectors/lark/groupPolicy"]);
  expect(groupFields(fieldsUnder(flattenSchema(SCHEMA), ["heartbeat", "connectors"])).map(([k, xs]) => [k, xs.length])).toEqual([["heartbeat", 2], ["connectors/lark", 2]]);
  expect(groupKeyOf("/verticals/a~1b/enabled")).toBe("verticals/a/b");
  expect(leafLabel("/heartbeat/intervalMin")).toBe("心跳间隔（分钟）");
});

test("草稿：改了记 set、改回原值自动撤掉；沿用默认 = remove，显示默认值", () => {
  let d: Draft = new Map();
  d = withValue(d, "/heartbeat/intervalMin", 15, SNAP);
  expect(patchesOf(d)).toEqual([{ op: "set", path: "/heartbeat/intervalMin", value: 15 }]);
  expect(shownValue({ pointer: "/heartbeat/intervalMin", default: 30 }, d, SNAP)).toBe(15);
  d = withValue(d, "/heartbeat/intervalMin", 30, SNAP);
  expect(d.size).toBe(0);
  d = withRemove(d, "/connectors/lark/groupPolicy");
  expect(patchesOf(d)).toEqual([{ op: "remove", path: "/connectors/lark/groupPolicy" }]);
  expect(shownValue({ pointer: "/connectors/lark/groupPolicy", default: "all" }, d, SNAP)).toBe("all");
  const snap = { ...SNAP, inherited: { connectors: { lark: { groupPolicy: "p2p" } } } };
  expect(shownValue({ pointer: "/connectors/lark/groupPolicy", default: "all" }, d, snap)).toBe("p2p");
});

test("异常 MCP 结构的 null 标记在当前层和恢复预览都保留，仅缺少值时回退空列表", () => {
  const field = { pointer: "/providers/agy/mcpServers", default: [] };
  const layer = { providers: { agy: { mcpServers: null } } };
  const empty: Draft = new Map(), removing = withRemove(empty, field.pointer);
  expect(shownValue(field, empty, { ...SNAP, effective: layer })).toBeNull();
  expect(shownValue(field, removing, { ...SNAP, inherited: layer })).toBeNull();
  expect(shownValue(field, empty, SNAP)).toEqual([]);
  expect(shownValue(field, removing, SNAP)).toEqual([]);
});

test("标量输入框拒绝无效数字，保留文本原值", () => {
  expect(parseInput("number", "12")).toEqual({ ok: true, value: 12 });
  expect(parseInput("number", "")).toEqual({ ok: false, error: "请输入数字" });
  expect(parseInput("number", "NaN").ok).toBe(false);
  expect(parseInput("string", " [a,b] ")).toEqual({ ok: true, value: " [a,b] " });
});

test("能不能点「审阅并应用」", () => {
  expect(footerState(0, null, null, false).canReview).toBe(false);
  expect(footerState(1, { valid: false, issues: [], state: "validating" }, null, false).text).toContain("正在校验");
  expect(footerState(1, { valid: true, issues: [], normalizedPatches: [{ op: "set", path: "/x", value: 1 }] }, null, false)).toEqual({ canReview: true, tone: "ask", text: "1 项待应用 · 审阅后保存" });
  expect(footerState(1, { valid: true, issues: [], stale: true }, null, false).canReview).toBe(false);
  expect(footerState(1, { valid: false, issues: [{ path: "/x", message: "坏" }] }, null, false).text).toBe("1 项需要处理");
  expect(footerState(1, { valid: true, issues: [] }, { id: "o", phase: "installing", createdAt: "", updatedAt: "" }, false).canReview).toBe(false);
  expect(footerState(1, { valid: true, issues: [] }, null, true).text).toContain("冻结");
});

describe("W8-B3：人话标签与芯片编辑器", () => {
  // config.default.json 每个叶子（对象往下走，数组 / 标量算叶子）都要有人话名；新加字段忘了补表，这里列出来
  test("config.default.json 的每个叶子都有人话标签", async () => {
    const conf = await Bun.file(new URL("../../../config.default.json", import.meta.url)).json();
    const leaves: string[] = [];
    const walk = (v: unknown, p: string) => {
      if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length) for (const [k, c] of Object.entries(v)) walk(c, `${p}/${k.replaceAll("~", "~0").replaceAll("/", "~1")}`);
      else leaves.push(p);
    };
    walk(conf, "");
    expect(leaves.length).toBeGreaterThan(50);
    expect(leaves.filter((p) => !hasLabel(p))).toEqual([]);
  });
  test("同一个末段在不同位置给不同的名字", () => {
    expect(leafLabel("/llm/claudeModel")).toBe("后台 Claude 模型");
    expect(leafLabel("/llm/agyModel")).toBe("后台 Antigravity 模型");
    expect(leafLabel("/assistant/provider")).toBe("主助手引擎");
    expect(leafLabel("/assistant/model")).toBe("主助手模型");
    expect(leafLabel("/dispatch/defaults/model")).toBe("派发默认模型");
    expect(leafLabel("/approval/precheck/timeoutSec")).toBe("审批预审超时（秒）");
    expect(leafLabel("/share/defaultVisibility")).toBe("分享链接默认访问方式（凭码 / 免登 / 私密）");
    expect(leafLabel("/gitHygiene/frequency")).toBe("Git 清理提醒频率");
    expect(leafLabel("/gitHygiene/weekday")).toBe("Git 清理提醒星期（每周触发）");
    expect(SELECT_OPTIONS.engine.map(([k]) => k)).toEqual(["claude", "codex", "agy", "codebuddy"]);
    expect(SELECT_OPTIONS.frequency.map(([k]) => k)).toEqual(["weekly", "weekdays", "daily"]);
    expect(SELECT_OPTIONS.weekday.map(([k]) => k)).toEqual(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
    expect(SELECT_OPTIONS.defaultVisibility).toEqual([
      ["passcode", "凭码访问（/share/code/…）"],
      ["link", "持链免登（/share/link/…）"],
      ["private", "私密 · 仅本人（/share/private/…）"],
    ]);
    expect(groupLabel("assistant/lark")).toBe("飞书私聊转给主助手");
    expect(groupLabel("providers")).toBe("Provider");
  });
  test("芯片输入：只按换行拆，不按逗号拆（glob 的花括号、带逗号的值是一项）；追加不去重", () => {
    expect(splitChips(" a\r\n\n b ")).toEqual(["a", "b"]);
    expect(splitChips("**/*.{pem,key}")).toEqual(["**/*.{pem,key}"]);
    expect(splitChips("a, b，c")).toEqual(["a, b，c"]);
    expect(addChips(["codex", "-c", "a=1"], ["-c"])).toEqual(["codex", "-c", "a=1", "-c"]);
  });
  test("芯片编辑器只给纯字符串数组；对象数组（哪怕默认是空数组）与 argv（…/command）使用专门编辑器", () => {
    const f = (pointer: string, def: unknown) => ({ pointer, type: "array" as const, default: def });
    expect(isChipField(f("/notify/larkSkipSources", ["lark"]), ["lark", "github"])).toBe(true);
    expect(isChipField(f("/gitHygiene/includeRoots", []), [])).toBe(true);
    expect(isChipField(f("/vault/workRemoteExclude", ["**/.env"]), ["**/*.{pem,key}"])).toBe(true);
    expect(isChipField(f("/providers/codex/command", ["codex"]), ["codex"])).toBe(false);
    expect(isChipField(f("/providers/claude-code/command", ["claude"]), ["claude", "--verbose"])).toBe(false);
    expect(isChipField(f("/connectors/lark/eventKeys", []), [])).toBe(false);
    for (const path of ["/vault/projectRoutes", "/providers/agy/mcpServers", "/connectors/github/repositories"]) {
      expect(isChipField(f(path, []), [])).toBe(false);
    }
    expect(isChipField(f("/x/mixed", []), [{ a: 1 }])).toBe(false);
    expect(isChipField({ pointer: "/x", type: "string", default: "" }, "a")).toBe(false);
  });
});

describe("配置审阅 diffValue 与高风险确认文案", () => {
  const id = (s: string) => s;
  test("空串 / null / undefined 标为空，布尔值转中文状态，字符串与数组保留可读形态", () => {
    expect(diffValue("", id)).toEqual({ text: "（空）", empty: true });
    expect(diffValue(undefined, id)).toEqual({ text: "（空）", empty: true });
    expect(diffValue(null, id)).toEqual({ text: "（空）", empty: true });
    expect(diffValue([], id)).toEqual({ text: "[]", empty: true });
    expect(diffValue(true, id)).toEqual({ text: "已开启" });
    expect(diffValue(false, id)).toEqual({ text: "已关闭" });
    expect(diffValue("high", id)).toEqual({ text: "high" });
    expect(diffValue(["a", "b"], id)).toEqual({ text: '["a","b"]' });
  });
  test("已知高风险确认码映射为明确中文说明，未知码原样保留", () => {
    expect(confirmationLabel("dashboard-origin-change", id)).toContain("监听范围或端口");
    expect(confirmationLabel("command-execution", id)).toContain("外部命令");
    expect(confirmationLabel("full-access", id)).toContain("完整访问");
    expect(confirmationLabel("custom-code", id)).toBe("custom-code");
  });
});
