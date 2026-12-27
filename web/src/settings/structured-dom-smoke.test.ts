// 用真实 schema 覆盖所有数组字段，包括没有任何本机配置时的空数组。
import { expect, test } from "bun:test";
import { buildSettingsSchema } from "../../../src/config/schema.ts";
import { btnByText, useDomHarness } from "../../test/dom-harness.ts";
import { flattenSchema } from "./control-model.ts";
import { BLOCKS, placeOf } from "./placement.ts";

const defaults = await Bun.file(new URL("../../../config.default.json", import.meta.url)).json();
const schema = buildSettingsSchema(defaults);
const effective = structuredClone(defaults);
effective.providers.codex.command = ["codex", "••••••••#1", "••••••••#2"];
effective.providers.agy.mcpServers = [{ name: "local", command: "mcp", args: ["••••••••#0"], env: [{ name: "DATA", value: "••••••••" }] }];
effective.connectors.github.repositories = ["org/project"];
effective.llm.fallbackEngine = false;
const { h, mount, inputValue, click, until } = useDomHarness({
  cleanupEach: true,
  url: "http://127.0.0.1:4517/?tab=settings&item=system",
  routes: {
    "/api/settings/schema": schema,
    "/api/settings/effective": { schemaVersion: schema.version, sourceDigest: "d", effective, inherited: defaults, override: {}, provenance: {} },
    "/api/settings/operations/current": { operation: null },
    "/api/settings/validate": { valid: true, issues: [] },
  },
});

async function controls() {
  const { ControlFields } = await import("./ControlFields.tsx");
  const { discardDraft, draft } = await import("./control-store.ts");
  discardDraft();
  const root = await mount(h(ControlFields, { filter: (f) => {
    const [s, b] = placeOf(f.pointer)!;
    return !BLOCKS[s]?.[b]?.custom;
  } }));
  const field = (p: string) => root.querySelector<HTMLElement>('[data-field="' + p + '"]')!;
  const changed = (p: string) => (draft.value.get(p) as {value: unknown})?.value;
  await until(() => field("/providers/codex/command"));
  return { root, field, changed };
}

test("schema 的每个通用数组都有编辑器，空项目归类表可直接填规则，无需输入 JSON", async () => {
  const { root, field, changed } = await controls();
  for (const f of flattenSchema(schema).filter((f) => f.metadata?.editable && f.type === "array")) {
    const [s, b] = placeOf(f.pointer)!;
    if (BLOCKS[s]?.[b]?.custom) continue;
    const row = field(f.pointer);
    expect(row.querySelector("input, select, .nx-set-editor button")).toBeTruthy();
    expect(row.querySelector("textarea, [role=alert]")).toBeNull();
  }
  const path = "/vault/projectRoutes", routes = field(path);
  await click(btnByText(routes, "添加归类规则"));
  const [slug, label, about] = routes.querySelectorAll("input");
  await inputValue(slug, "alpha");
  await inputValue(label, "Alpha");
  await inputValue(about, "Feature work");
  await inputValue(routes.querySelector("select"), "work");
  expect(changed(path)).toEqual([{ project: "alpha", label: "Alpha", about: "Feature work", scope: "work" }]);
  await click(btnByText(routes, "添加归类规则"));
  await inputValue(routes.querySelectorAll("input")[3], "alpha");
  expect(routes.querySelectorAll('[aria-invalid="true"]')).toHaveLength(2);
  await click(btnByText(routes, "删除规则 2"));
  await click(btnByText(routes, "删除规则 1"));
  expect(changed(path)).toBeUndefined();
  expect(root.querySelector("textarea")).toBeNull();
});

test("命令参数有序、可重复且保留空格，MCP 环境值支持保留、替换和删除", async () => {
  const { field, changed } = await controls();
  const path = "/providers/codex/command", cmd = field(path);
  expect(cmd.querySelector<HTMLInputElement>("input[type=password]")?.value).toBe("");
  await click(cmd.querySelector('[aria-label="下移参数 1"]'));
  expect(changed(path)).toEqual(["codex", "••••••••#2", "••••••••#1"]);
  for (let i = 0; i < 2; i++) {
    await click(btnByText(cmd, "添加参数"));
    await inputValue(cmd.querySelectorAll("input[type=password]")[i + 2], " a b ");
  }
  await click(cmd.querySelector('[aria-label="删除参数 2"]'));
  expect(changed(path)).toEqual(["codex", "••••••••#2", " a b ", " a b "]);
  const mcpPath = "/providers/agy/mcpServers", mcp = field(mcpPath);
  await click(btnByText(mcp, "添加环境变量"));
  await inputValue(mcp.querySelector('[aria-label="变量名 2"]'), "CACHE");
  const secret = mcp.querySelector<HTMLInputElement>('[aria-label="变量值 2"]')!;
  expect(secret.type).toBe("password");
  await inputValue(secret, "sample");
  expect(mcp.textContent).not.toContain("sample");
  expect(changed(mcpPath)).toEqual([{ name: "local", command: "mcp", args: ["••••••••#0"],
    env: [{ name: "DATA", value: "••••••••" }, { name: "CACHE", value: "sample" }] }]);
  await inputValue(mcp.querySelector('[aria-label="变量值 1"]'), "new");
  await click(mcp.querySelector('[aria-label="删除变量 2"]'));
  expect(changed(mcpPath)).toEqual([{ name: "local", command: "mcp", args: ["••••••••#0"], env: [{ name: "DATA", value: "new" }] }]);
  await click(mcp.querySelector('[aria-label="删除服务 1"]'));
  expect(changed(mcpPath)).toEqual([]);
  await click(btnByText(mcp, "添加 MCP 服务"));
  expect(changed(mcpPath)).toEqual([{ name: "", command: "", args: [], env: [] }]);
});

test("无法完整展示的旧 MCP 列表禁止增删，显示保留原配置的提示", async () => {
  const { field, changed } = await controls();
  const { snap } = await import("./control-store.ts");
  const saved = snap.value!, path = "/providers/agy/mcpServers";
  const incomplete = structuredClone(effective);
  incomplete.providers.agy.mcpServers = null;
  try {
    snap.value = { ...saved, effective: incomplete };
    await until(() => field(path).querySelector("[role=alert]"));
    expect(field(path).textContent).toContain("已保留原配置");
    expect(field(path).querySelector(".nx-set-editor :is(input, button)")).toBeNull();
    expect(changed(path)).toBeUndefined();
  } finally {
    snap.value = saved;
  }
});

test("仓库范围只能显式切换到全部，枚举和旧版 false 备用引擎以选项回显", async () => {
  const { field, changed } = await controls();
  const path = "/connectors/github/repositories", repo = field(path);
  expect(repo.querySelector<HTMLButtonElement>('[aria-label="删除仓库 1"]')!.disabled).toBe(true);
  await click(btnByText(repo, "添加仓库"));
  await inputValue(repo.querySelector('[aria-label="仓库 2"]'), "org/other");
  await inputValue(repo.querySelector("select"), "all");
  expect(changed(path)).toEqual([]);
  await inputValue(repo.querySelector("select"), "some");
  expect(changed(path)).toEqual(["org/project", "org/other"]);
  const fallback = field("/llm/fallbackEngine").querySelector("select")!;
  expect(fallback.value).toBe("off");
  expect(fallback.querySelector<HTMLOptionElement>('option[value="' + effective.llm.engine + '"]')?.disabled).toBe(true);
  for (const [pointer, choice] of [["/llm/fallbackEngine", "codex"], ["/connectors/lark/groupPolicy", "p2p"], ["/assistant/mode", "simple"], ["/roles/memoryMode", "full"]]) {
    await inputValue(field(pointer).querySelector("select"), choice);
    expect(changed(pointer)).toBe(choice);
  }
});

test("空闲回收换单位不改值，毫秒精度与 0 保留，主助手等待时间按秒写入", async () => {
  const { field, changed } = await controls();
  const path = "/providers/agy/idleTtlMs", ttl = field(path);
  const amount = ttl.querySelector("input")!;
  expect(amount.value).toBe("20");
  await inputValue(ttl.querySelector("select"), "1");
  expect(amount.value).toBe("1200000");
  expect(changed(path)).toBeUndefined();
  await inputValue(amount, "1551");
  expect(changed(path)).toBe(1551);
  await inputValue(amount, "0");
  expect(changed(path)).toBe(0);
  const wait = "/assistant/consultTimeoutSec";
  await inputValue(field(wait).querySelector("input"), "90");
  expect(changed(wait)).toBe(90);
});
