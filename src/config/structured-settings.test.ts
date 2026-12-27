import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { loadConfigFiles, ROOT } from "../util.ts";
import { applyConfigPatches, loadSettings, validateSettingsPatches, type SettingsFiles } from "./index.ts";
import { routeConfig } from "./routes.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(local: object = {}, overlay?: object) {
  const dir = mkdtempSync(join(tmpdir(), "ownward-controls-")); roots.push(dir);
  const files: SettingsFiles = { defaultFile: join(ROOT, "config.default.json"), overrideFile: join(dir, "config.json") };
  writeFileSync(files.overrideFile, JSON.stringify(local));
  if (overlay) {
    files.overlayFile = join(dir, "overlay.json");
    writeFileSync(files.overlayFile, JSON.stringify(overlay));
  }
  return files;
}
async function send(files: SettingsFiles, path: string, body: object) {
  const url = new URL(path, "http://localhost");
  const response = await routeConfig(new Request(url.href, { method: "POST", body: JSON.stringify(body) }), url, files);
  return { status: response!.status, data: await response!.json() as any };
}

test("新开关保持默认关闭，服务档位跟随 CLI，重启/重连/分叉/新会话的时机按实际读取区分", () => {
  const files = fixture();
  const { snapshot, schema } = loadSettings(files);
  expect(snapshot.effective).toMatchObject({
    providers: { codex: { serviceTier: "auto", fork: false }, codebuddy: { enabled: false }, agy: { idleTtlMs: 1200000, mcpServers: [] } },
    connectors: { github: { repositories: [] } }, llm: { fallbackEngine: "off" }, assistant: { consultTimeoutSec: 300 },
  });
  expect(schema.nodes.providers.children.agy.children.mcpServers.metadata).toMatchObject({ risk: "high", restart: "restart", sensitive: true });
  const c = applyConfigPatches({ merge: { providers: { codex: { serviceTier: "priority", fork: true } } } }, files);
  expect(c.effects.sort()).toEqual(["next-fork", "next-session"]);
  expect(c.restartRequired).toBe(false);
  const loaded = JSON.parse(readFileSync(files.overrideFile, "utf8"));
  expect(loaded).toEqual({ providers: { codex: { serviceTier: "priority", fork: true } } });
  const review = validateSettingsPatches({ merge: { providers: { codebuddy: { enabled: true } }, heartbeat: { intervalMin: 15 }, connectors: { github: { enabled: true } } } }, files);
  expect(review.restartRequired).toBe(true);
  expect(review.effects.sort()).toEqual(["reconnect", "restart"]);
  expect(review.risk.confirmations).toEqual(["high-risk-setting"]);
});

test("备用引擎、Codex 档位、引擎默认偏好、时长、范围、项目口径和枚举由服务端校验", () => {
  const files = fixture();
  const r = { project: "test-a", about: "A", scope: "private" };
  const good = applyConfigPatches({ merge: {
    llm: { fallbackEngine: "agy" }, providers: { codex: { serviceTier: "default" }, codebuddy: { defaultModel: "auto", defaultEffort: "minimal" }, agy: { idleTtlMs: 0 } },
    assistant: { consultTimeoutSec: 1 }, vault: { projectRoutes: [r] }, connectors: { github: { repositories: ["team/repo"] } },
  } }, files);
  expect(good.applied).toBe(8);
  for (const [path, value] of [
    ["/providers/codex/serviceTier", "fast"], ["/llm/fallbackEngine", "pi"],
    ["/llm/piBin", "a\0b"], ["/providers/codebuddy/defaultEffort", "unknown"],
    ["/providers/agy/idleTtlMs", -1], ["/assistant/consultTimeoutSec", 0],
    ["/connectors/lark/groupPolicy", "open"], ["/roles/memoryMode", "bad"], ["/assistant/mode", "other"],
    ["/vault/projectRoutes", [r, r]], ["/vault/projectRoutes", [{ ...r, scope: "unknown" }]],
    ["/vault/projectRoutes", [{ ...r, about: "" }]], ["/connectors/github/repositories", ["../repo"]],
    ["/connectors/github/repositories", ["team/repo", "TEAM/REPO"]], ["/connectors/github/repositories", Array.from({ length: 21 }, (_, i) => "a/b" + i)],
  ]) {
    const result = validateSettingsPatches({ patches: [{ op: "set", path, value }] }, files);
    expect(result.issues.map((i) => i.path)).toContain(path as string);
  }
  for (const patches of [[{ op: "remove", path: "/connectors/github/repositories" }], [{ op: "set", path: "/connectors/github/repositories", value: [] }]]) {
    expect(() => applyConfigPatches({ patches }, files)).toThrow("额外确认");
    expect(validateSettingsPatches({ patches }, files).risk.confirmations).toEqual(["github-all-repositories"]);
  }
});

test("overlay 恢复下一层，频率别名按层读取，旧 false 和其它不认识的设置不做隐式写回", () => {
  const local = { gitHygiene: { frequency: "daily" }, llm: { fallbackEngine: false }, providers: { codex: { fork: true } } };
  const overlay = { gitHygiene: { weekdaysOnly: true }, providers: { codex: { fork: false } }, extra: { unknown: 1 } };
  const files = fixture(local, overlay);
  const { snapshot } = loadSettings(files);
  expect(snapshot.writeLayer).toBe("overlay");
  expect(snapshot.provenance["/gitHygiene/frequency"]).toBe("overlay");
  expect(snapshot.provenance["/llm/fallbackEngine"]).toBe("override");
  expect(snapshot.effective).toMatchObject({ gitHygiene: { frequency: "weekdays" }, llm: { fallbackEngine: "off" } });
  expect(snapshot.inherited).toMatchObject({ gitHygiene: { frequency: "daily" }, providers: { codex: { fork: true } } });
  expect(loadConfigFiles(files.defaultFile, files.overrideFile, files.overlayFile).config.gitHygiene.frequency).toBe("weekdays");
  const result = applyConfigPatches({ patches: [{ op: "remove", path: "/gitHygiene/frequency" }, { op: "remove", path: "/providers/codex/fork" }] }, files);
  expect(result.snapshot.effective).toMatchObject({ gitHygiene: { frequency: "daily" }, providers: { codex: { fork: true } } });
  expect(JSON.parse(readFileSync(files.overrideFile, "utf8"))).toEqual(local);
  expect(JSON.parse(readFileSync(files.overlayFile!, "utf8"))).toEqual({ gitHygiene: {}, providers: { codex: {} }, extra: overlay.extra });
});

test("命令和 MCP 跨层保留、排序与替换，所有公开返回只含掩码，缺少确认时不能落盘", async () => {
  const program = ["bin", "hidden-first", "hidden-second", "hidden-first"];
  const server = { name: "test", command: "tool", args: ["hidden-arg"], env: { KEY: "hidden-value", TO_REMOVE: "hidden-remove" } };
  const local = { providers: { codebuddy: { command: program }, agy: { mcpServers: [server] } } };
  const files = fixture(local, {});
  const { snapshot } = loadSettings(files);
  expect(JSON.stringify(snapshot)).not.toContain("hidden-");
  const p = snapshot.effective.providers as any;
  const command = p.codebuddy.command;
  const mcp = p.agy.mcpServers[0];
  expect(command).toEqual(["bin", "••••••••#1", "••••••••#2", "••••••••#3"]);
  const patches = [
    { op: "set", path: "/providers/codebuddy/command", value: [command[0], command[2], command[1], command[3], "hidden-new"] },
    { op: "set", path: "/providers/agy/mcpServers", value: [{ ...mcp, env: [mcp.env[0], { name: "ADDED", value: "hidden-added" }] }] },
  ];
  const payload = { sourceDigest: snapshot.sourceDigest, patches };
  const validation = await send(files, "/api/settings/validate", payload);
  expect(validation.status).toBe(200);
  expect(JSON.stringify(validation)).not.toContain("hidden-");
  expect(validation.data.risk.confirmations).toEqual(["command-execution"]);
  const denied = await send(files, "/api/config", payload);
  expect(denied.status).toBe(422);
  expect(denied.data.error.code).toBe("CONFIRMATION_REQUIRED");
  expect(readFileSync(files.overlayFile!, "utf8")).toBe("{}");
  const saved = await send(files, "/api/config", { ...payload, confirmations: ["command-execution"] });
  expect(saved.status).toBe(200);
  expect(JSON.stringify(saved)).not.toContain("hidden-");
  expect(JSON.parse(readFileSync(files.overlayFile!, "utf8"))).toEqual({ providers: {
    codebuddy: { command: ["bin", program[2], program[1], program[3], "hidden-new"] },
    agy: { mcpServers: [{ ...server, env: [{ name: "KEY", value: "hidden-value" }, { name: "ADDED", value: "hidden-added" }] }] },
  } });
  expect((await send(files, "/api/config", payload)).status).toBe(409);
});

test("拒绝借用其它命令或服务的敏感值，拒绝保留字和无效引用", async () => {
  const server = { name: "tools", command: "bin", env: { ALWAYS: "hidden-value" }, args: ["hidden-arg"] };
  const files = fixture({ providers: { codex: { command: ["bin", "hidden-secret"] }, agy: { mcpServers: [server] } } });
  const { snapshot } = loadSettings(files);
  const p = snapshot.effective.providers as any;
  const m = p.agy.mcpServers[0];
  const arg = p.codex.command[1];
  const path = "/providers/codex/command", mcpPath = "/providers/agy/mcpServers";
  for (const [key, value] of [
    [path, [arg]], [path, ["other", arg]], [path, ["bin", "••••••••#0"]], [path, ["bin", "••••••••#9"]], [path, ["bin", ""]],
    [mcpPath, [{ ...m, name: "other" }]], [mcpPath, [{ ...m, command: "other" }]],
    [mcpPath, [{ ...m, env: [{ name: "CHANGED", value: m.env[0].value }] }]], [mcpPath, [m, m]],
    [mcpPath, [{ name: "ownward", command: "tool" }]], [mcpPath, [{ name: "bad", command: "tool", type: "http" }]],
  ]) {
    const result = await send(files, "/api/config/validate", { sourceDigest: snapshot.sourceDigest, patches: [{ op: "set", path: key, value }] });
    expect(result.status).toBe(422);
    expect(JSON.stringify(result)).not.toContain("hidden-");
  }
  expect(validateSettingsPatches({ patches: [{ op: "set", path, value: ["bin", arg] }] }, files).valid).toBe(false);
});

test("旧版值和异常 MCP 不阻碍无关设置，阻止覆盖隐藏条目", () => {
  const local = {
    assistant: { consultTimeoutSec: "180" }, llm: { fallbackEngine: null },
    providers: { agy: { mcpServers: [{ name: "demo", args: ["hidden-old"] }, { name: "demo", command: "bin" }] } },
  };
  const files = fixture(local);
  const { snapshot } = loadSettings(files);
  expect(JSON.stringify(snapshot)).not.toContain("hidden-old");
  expect((snapshot.effective.providers as any).agy.mcpServers).toEqual([null]);
  for (const sourceDigest of [undefined, snapshot.sourceDigest]) {
    const check = validateSettingsPatches({ sourceDigest, merge: { providers: { agy: { mcpServers: [] } } } }, files);
    expect(check.valid).toBe(false);
  }
  const record = applyConfigPatches({ merge: { providers: { codex: { fork: true } } } }, files);
  expect(record.applied).toBe(1);
  expect(JSON.parse(readFileSync(files.overrideFile, "utf8"))).toEqual({ ...local, providers: { ...local.providers, codex: { fork: true } } });
});

test("旧引擎的未知深度不影响分叉开关，但修改相关型号时仍需复核深度", () => {
  const files = fixture({
    activeEngine: { provider: "codex", model: "", effort: "obsolete" },
    providers: { agy: { defaultEffort: "obsolete" } },
  });
  expect(validateSettingsPatches({ merge: { providers: { codex: { fork: true } } } }, files).valid).toBe(true);
  const review = validateSettingsPatches({ merge: { providers: {
    codex: { defaultModel: "gpt-5.6-sol" }, agy: { defaultModel: "gemini-4-neon" },
  } } }, files);
  expect(review.issues.map((i) => i.path)).toEqual(["/activeEngine/effort", "/providers/agy/defaultEffort"]);
});
