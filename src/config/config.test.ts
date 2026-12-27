import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ROOT } from "../util.ts";
import { applyConfigPatches, loadSettings, probeInstalledClis, validateSettingsPatches } from "./index.ts";
import { routeConfig } from "./routes.ts";

describe("V4 hot-reload config & CLI probe", () => {
  test("schema 覆盖全部默认字段；JSON Pointer 补丁与 merge 对象原子落盘并刷新 sourceDigest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-v4-cfg-"));
    try {
      const files = { defaultFile: join(ROOT, "config.default.json"), overrideFile: join(dir, "config.json") };
      const initial = loadSettings(files);
      expect(initial.schema.version).toBe(4);
      expect(initial.snapshot.effective.lang).toBe("auto");
      expect(initial.snapshot.effective.timezone).toBe("auto");

      const applied = applyConfigPatches({
        sourceDigest: initial.snapshot.sourceDigest,
        patches: [{ op: "set", path: "/lang", value: "en" }, { op: "set", path: "/activeEngine/provider", value: "agy" }],
      }, files);
      expect(applied.ok).toBe(true);
      expect(applied.applied).toBe(2);
      expect(applied.restartRequired).toBe(false);
      expect(applied.snapshot.effective.lang).toBe("en");
      expect((applied.snapshot.effective.activeEngine as any).provider).toBe("agy");
      expect(JSON.parse(readFileSync(files.overrideFile, "utf8"))).toEqual({
        lang: "en",
        activeEngine: { provider: "agy" },
      });

      const buddy = applyConfigPatches({ merge: { activeEngine: { provider: "codebuddy", effort: "minimal" } } }, files);
      expect(buddy.snapshot.effective.activeEngine).toMatchObject({ provider: "codebuddy", effort: "minimal" });

      // Stale digest 被拦截（409）
      const staleReq = new Request("http://localhost/api/config", {
        method: "POST",
        body: JSON.stringify({ sourceDigest: initial.snapshot.sourceDigest, patches: [{ op: "set", path: "/lang", value: "zh" }] }),
      });
      const staleRes = await routeConfig(staleReq, new URL(staleReq.url), files);
      expect(staleRes?.status).toBe(409);

      // 不带 sourceDigest 的 merge 快捷更新（供顶栏 ActiveEngine 切换器一键调用）
      const mergeReq = new Request("http://localhost/api/config", {
        method: "POST",
        body: JSON.stringify({ merge: { activeEngine: { provider: "claude", model: "opus", effort: "high" } } }),
      });
      const mergeRes = await routeConfig(mergeReq, new URL(mergeReq.url), files);
      expect(mergeRes?.status).toBe(200);
      const mergeBody = await mergeRes!.json() as any;
      expect(mergeBody.snapshot.effective.activeEngine).toEqual({ provider: "claude", model: "opus", effort: "high" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("问候语、压缩比例和飞书轮询间隔退出设置，原有本地配置和 overlay 保留旧键", () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-v4-retired-"));
    try {
      const base = { defaultFile: join(ROOT, "config.default.json"), overrideFile: join(dir, "config.json") };
      const { schema } = loadSettings(base);
      expect(schema.nodes.owner).toBeUndefined();
      for (const p of Object.values(schema.nodes.providers.children)) expect(p.children.version).toBeUndefined();
      expect(schema.nodes.engine.children.compactThreshold).toBeUndefined();
      expect(schema.nodes.connectors.children.lark.children.pollMin).toBeUndefined();

      const legacy = { owner: { greeting: "hi", name: "Legacy" }, providers: { codex: { version: "old" } }, engine: { compactThreshold: 2 }, connectors: { lark: { pollMin: -1 } } };
      const denied = validateSettingsPatches({ merge: legacy }, base);
      expect(denied.issues.map(({ path, code }) => [path, code])).toEqual([
        ["/owner", "UNKNOWN_SETTING"], ["/providers/codex/version", "UNKNOWN_SETTING"], ["/engine/compactThreshold", "UNKNOWN_SETTING"], ["/connectors/lark/pollMin", "UNKNOWN_SETTING"],
      ]);
      const group = validateSettingsPatches({ patches: [{ op: "set", path: "/assistant", value: { name: "Alice" } }] }, base);
      expect(group.issues[0]?.code).toBe("LEAF_REQUIRED");

      for (const overlayFile of [undefined, join(dir, "overlay.json")]) {
        const files = { ...base, overlayFile };
        const target = overlayFile ?? base.overrideFile;
        writeFileSync(target, JSON.stringify(legacy));
        const local = readFileSync(base.overrideFile, "utf8");
        const assistant = { name: overlayFile ? "Overlay" : "Local" }, engine = { compactAtTokens: 100000 }, github = { pollMin: 7 };
        const result = applyConfigPatches({ merge: { assistant, engine, connectors: { github } } }, files);
        expect(result.snapshot.effective).toMatchObject({ assistant, engine, connectors: { github } });
        expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({
          ...legacy, assistant, engine: { ...legacy.engine, ...engine }, connectors: { ...legacy.connectors, github },
        });
        if (overlayFile) expect(readFileSync(base.overrideFile, "utf8")).toBe(local);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("watchdog.maxTurnMinutes 默认 120、允许设 0 关闭、拒绝负数", () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-v4-wd-cfg-"));
    try {
      const files = { defaultFile: join(ROOT, "config.default.json"), overrideFile: join(dir, "config.json") };
      const initial = loadSettings(files);
      expect((initial.snapshot.effective.watchdog as any).maxTurnMinutes).toBe(120);
      expect(initial.schema.nodes.watchdog?.children?.maxTurnMinutes).toMatchObject({
        type: "number",
        tier: "advanced",
        default: 120,
        metadata: { editable: true, restart: "hot", risk: "low" },
      });

      const disabled = applyConfigPatches({
        patches: [{ op: "set", path: "/watchdog/maxTurnMinutes", value: 0 }],
      }, files);
      expect(disabled.ok).toBe(true);
      expect((disabled.snapshot.effective.watchdog as any).maxTurnMinutes).toBe(0);

      const bad = validateSettingsPatches({
        patches: [{ op: "set", path: "/watchdog/maxTurnMinutes", value: -1 }],
      }, files);
      expect(bad.valid).toBe(false);
      expect(bad.issues).toEqual([{ path: "/watchdog/maxTurnMinutes", code: "VALUE", message: "不能小于 0" }]);
      expect(() => applyConfigPatches({
        patches: [{ op: "set", path: "/watchdog/maxTurnMinutes", value: -1 }],
      }, files)).toThrow("配置校验失败");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("probeInstalledClis 自动识别 PATH 中可执行 CLI 并给出推荐引擎", () => {
    const binDir = mkdtempSync(join(tmpdir(), "ownward-v4-bins-"));
    try {
      if (process.platform === "win32") {
        writeFileSync(join(binDir, "agy.cmd"), "@echo off\r\nexit /b 0\r\n");
      } else {
        const fakeAgy = join(binDir, "agy");
        writeFileSync(fakeAgy, "#!/bin/sh\nexit 0\n");
        chmodSync(fakeAgy, 0o755);
      }
      const probe = probeInstalledClis({ force: true, config: {}, pathEnv: binDir, extraDirs: [] });
      expect(probe.agy.installed).toBe(true);
      expect(probe.claude.installed).toBe(false);
      expect(probe.codex.installed).toBe(false);
      expect(probe.installedProviders).toEqual(["agy"]);
      expect(probe.recommendedProvider).toBe("agy");

      // pi 属显式 opt-in：即使 PATH 中存在 pi，未开 providers.pi.enabled=true 时不进 installedProviders
      if (process.platform === "win32") {
        writeFileSync(join(binDir, "pi.cmd"), "@echo off\r\nexit /b 0\r\n");
      } else {
        const fakePi = join(binDir, "pi");
        writeFileSync(fakePi, "#!/bin/sh\nexit 0\n");
        chmodSync(fakePi, 0o755);
      }
      const probeOptOut = probeInstalledClis({ force: true, config: {}, pathEnv: binDir, extraDirs: [] });
      expect(probeOptOut.pi.installed).toBe(true);
      expect(probeOptOut.installedProviders).toEqual(["agy"]);
      const probeOptIn = probeInstalledClis({ force: true, config: { providers: { pi: { enabled: true } } }, pathEnv: binDir, extraDirs: [] });
      expect(probeOptIn.installedProviders).toEqual(["agy", "pi"]);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test("移除废弃 chat / skillAnalysisModel 仍兼容旧 config.json；校验 assistant.provider、llm.engine 与模型名", () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-v4-models-cfg-"));
    try {
      const files = { defaultFile: join(ROOT, "config.default.json"), overrideFile: join(dir, "config.json") };
      // 模拟老机器遗留了已退役的 chat 与 llm.skillAnalysisModel
      writeFileSync(files.overrideFile, JSON.stringify({
        chat: { providers: { claude: ["sonnet"], codex: ["default"] }, codexEffort: "low" },
        llm: { skillAnalysisModel: "haiku", claudeModel: "codex/gpt-6.1-sol" },
        assistant: { model: "codex/gpt-6.1-sol" },
      }, null, 2));

      const initial = loadSettings(files);
      expect(initial.schema.nodes.chat).toBeUndefined();
      expect(initial.schema.nodes.llm?.children?.skillAnalysisModel).toBeUndefined();
      expect(initial.schema.nodes.llm?.children?.agyModel?.default).toBe("");
      expect(initial.schema.nodes.llm?.children?.codebuddyModel?.default).toBe("");
      expect(initial.schema.nodes.assistant?.children?.provider?.default).toBe("");
      expect(initial.schema.nodes.assistant?.children?.model?.default).toBe("");

      // 兼容旧 config.json：修改其他字段不报错，支持带斜杠与方括号的网关模型名
      const ok = applyConfigPatches({
        patches: [
          { op: "set", path: "/assistant/provider", value: "claude" },
          { op: "set", path: "/assistant/model", value: "workbuddy/glm-5.4[1m]" },
          { op: "set", path: "/llm/engine", value: "agy" },
          { op: "set", path: "/llm/agyModel", value: "gemini-4-neon" },
          { op: "set", path: "/llm/roleMatchModel", value: "" },
        ],
      }, files);
      expect(ok.ok).toBe(true);
      expect((ok.snapshot.effective.assistant as any)).toMatchObject({ provider: "claude", model: "workbuddy/glm-5.4[1m]" });
      expect((ok.snapshot.effective.llm as any)).toMatchObject({ engine: "agy", agyModel: "gemini-4-neon", roleMatchModel: "" });

      // 拒绝 pi 作为主助手引擎（无 MCP 编排）
      const badAssistant = validateSettingsPatches({
        patches: [{ op: "set", path: "/assistant/provider", value: "pi" }],
      }, files);
      expect(badAssistant.valid).toBe(false);
      expect(badAssistant.issues.some((i) => i.path === "/assistant/provider")).toBe(true);

      // 拒绝退役的 codechat 作为后台引擎
      const badLlmEngine = validateSettingsPatches({
        patches: [{ op: "set", path: "/llm/engine", value: "codechat" }],
      }, files);
      expect(badLlmEngine.valid).toBe(false);
      expect(badLlmEngine.issues.some((i) => i.path === "/llm/engine")).toBe(true);

      // 拒绝非法模型名字符（前导 - 或含空白）
      const badModel = validateSettingsPatches({
        patches: [{ op: "set", path: "/llm/agyModel", value: "-bad model" }],
      }, files);
      expect(badModel.valid).toBe(false);
      expect(badModel.issues.some((i) => i.path === "/llm/agyModel")).toBe(true);

      // 主助手选 codex 时不允许 model="default"
      const badAssistantCodex = validateSettingsPatches({
        patches: [
          { op: "set", path: "/assistant/provider", value: "codex" },
          { op: "set", path: "/assistant/model", value: "default" },
        ],
      }, files);
      expect(badAssistantCodex.valid).toBe(false);
      expect(badAssistantCodex.issues.some((i) => i.path === "/assistant/model")).toBe(true);

      // 飞书多机器人配置：接受合法绑定，拒绝写入 appSecret 与重复目标
      const okBots = validateSettingsPatches({
        patches: [{
          op: "set",
          path: "/connectors/lark/bots",
          value: [{ id: "tisme", profile: "Tis.AI分身", target: { kind: "assistant" }, ownerOpenId: "ou_cea0a9fbebaa467f17d9ae52ecbb58c5", enabled: true }],
        }],
      }, files);
      expect(okBots.valid).toBe(true);

      const secretBots = validateSettingsPatches({
        patches: [{
          op: "set",
          path: "/connectors/lark/bots",
          value: [{ id: "tisme", profile: "Tis.AI分身", appSecret: "leak", target: { kind: "assistant" }, ownerOpenId: "ou_cea0a9fbebaa467f17d9ae52ecbb58c5", enabled: true }],
        }],
      }, files);
      expect(secretBots.valid).toBe(false);

      // 各引擎默认模型与思考深度配置项：schema 可编辑低风险、支持热保存、拦截非法模型/档位组合
      expect(initial.schema.nodes.providers?.children?.["claude-code"]?.children?.defaultModel).toMatchObject({
        type: "string", default: "", metadata: { editable: true, restart: "hot", risk: "low" },
      });
      expect(initial.schema.nodes.providers?.children?.codex?.children?.defaultEffort).toMatchObject({
        type: "string", default: "", metadata: { editable: true, restart: "hot", risk: "low" },
      });
      const okProvDefaults = applyConfigPatches({
        patches: [
          { op: "set", path: "/providers/claude-code/defaultModel", value: "opus" },
          { op: "set", path: "/providers/claude-code/defaultEffort", value: "xhigh" },
          { op: "set", path: "/providers/codex/defaultModel", value: "gpt-5.6-sol" },
          { op: "set", path: "/providers/codex/defaultEffort", value: "xhigh" },
          { op: "set", path: "/providers/agy/defaultModel", value: "gemini-4-neon" },
          { op: "set", path: "/providers/agy/defaultEffort", value: "xhigh" },
        ],
      }, files);
      expect(okProvDefaults.ok).toBe(true);
      expect((okProvDefaults.snapshot.effective.providers as any)["claude-code"]).toMatchObject({ defaultModel: "opus", defaultEffort: "xhigh" });
      expect((okProvDefaults.snapshot.effective.providers as any).codex).toMatchObject({ defaultModel: "gpt-5.6-sol", defaultEffort: "xhigh" });
      expect((okProvDefaults.snapshot.effective.providers as any).agy).toMatchObject({ defaultModel: "gemini-4-neon", defaultEffort: "xhigh" });

      const badCodexDefault = validateSettingsPatches({
        patches: [{ op: "set", path: "/providers/codex/defaultModel", value: "default" }],
      }, files);
      expect(badCodexDefault.valid).toBe(false);
      expect(badCodexDefault.issues.some((i) => i.path === "/providers/codex/defaultModel")).toBe(true);

      const badClaudeEff = validateSettingsPatches({
        patches: [{ op: "set", path: "/providers/claude-code/defaultEffort", value: "ultra" }],
      }, files);
      expect(badClaudeEff.valid).toBe(false);
      expect(badClaudeEff.issues.some((i) => i.path === "/providers/claude-code/defaultEffort")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("gitHygiene 默认每周五 17:00，校验 frequency / weekday / schedule 并兼容旧 weekdaysOnly 残留", () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-v4-gh-cfg-"));
    try {
      const files = { defaultFile: join(ROOT, "config.default.json"), overrideFile: join(dir, "config.json") };
      // 模拟旧本机配置残留 weekdaysOnly
      writeFileSync(files.overrideFile, JSON.stringify({ gitHygiene: { weekdaysOnly: true } }, null, 2));

      const initial = loadSettings(files);
      expect(initial.schema.nodes.gitHygiene?.children?.frequency?.default).toBe("weekly");
      expect(initial.schema.nodes.gitHygiene?.children?.weekday?.default).toBe("fri");
      expect(initial.schema.nodes.gitHygiene?.children?.schedule?.default).toBe("17:00");
      expect(initial.schema.nodes.gitHygiene?.children?.weekdaysOnly).toBeUndefined();

      const ok = applyConfigPatches({
        patches: [
          { op: "set", path: "/gitHygiene/frequency", value: "weekly" },
          { op: "set", path: "/gitHygiene/weekday", value: "fri" },
          { op: "set", path: "/gitHygiene/schedule", value: "17:00" },
        ],
      }, files);
      expect(ok.ok).toBe(true);
      expect((ok.snapshot.effective.gitHygiene as any)).toMatchObject({ frequency: "weekly", weekday: "fri", schedule: "17:00" });

      const badFreq = validateSettingsPatches({ patches: [{ op: "set", path: "/gitHygiene/frequency", value: "monthly" }] }, files);
      expect(badFreq.valid).toBe(false);
      expect(badFreq.issues[0]?.path).toBe("/gitHygiene/frequency");

      const badWeekday = validateSettingsPatches({ patches: [{ op: "set", path: "/gitHygiene/weekday", value: "friday" }] }, files);
      expect(badWeekday.valid).toBe(false);
      expect(badWeekday.issues[0]?.path).toBe("/gitHygiene/weekday");

      const badTime = validateSettingsPatches({ patches: [{ op: "set", path: "/gitHygiene/schedule", value: "25:00" }] }, files);
      expect(badTime.valid).toBe(false);
      expect(badTime.issues[0]?.path).toBe("/gitHygiene/schedule");

      const badDays = validateSettingsPatches({ patches: [{ op: "set", path: "/gitHygiene/staleBranchDays", value: 0 }] }, files);
      expect(badDays.valid).toBe(false);
      expect(badDays.issues[0]?.path).toBe("/gitHygiene/staleBranchDays");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("engine 上下文压缩双上限与分引擎覆盖：默认值与边界校验", () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-v4-compact-cfg-"));
    try {
      const files = { defaultFile: join(ROOT, "config.default.json"), overrideFile: join(dir, "config.json") };
      const initial = loadSettings(files);
      expect(initial.schema.nodes.engine?.children?.compactAtTokens?.default).toBe(180_000);
      expect(initial.schema.nodes.engine?.children?.compactWindowPercent?.default).toBe(70);
      expect(initial.schema.nodes.engine?.children?.compactByProvider?.children?.codex?.default).toBe(220_000);
      expect(initial.schema.nodes.engine?.children?.compactByProvider?.children?.claude?.default).toBe(0);

      const ok = applyConfigPatches({
        patches: [
          { op: "set", path: "/engine/compactAtTokens", value: 160_000 },
          { op: "set", path: "/engine/compactWindowPercent", value: 75 },
          { op: "set", path: "/engine/compactByProvider/codex", value: 240_000 },
          { op: "set", path: "/engine/compactByProvider/agy", value: 150_000 },
        ],
      }, files);
      expect(ok.ok).toBe(true);
      expect((ok.snapshot.effective.engine as any)).toMatchObject({
        autoCompact: true,
        compactAtTokens: 160_000,
        compactWindowPercent: 75,
        compactByProvider: { claude: 0, agy: 150_000, codex: 240_000, codebuddy: 0 },
      });

      for (const [path, value] of [
        ["/engine/compactAtTokens", -1],
        ["/engine/compactAtTokens", 12.5],
        ["/engine/compactWindowPercent", -5],
        ["/engine/compactWindowPercent", 96],
        ["/engine/compactWindowPercent", 70.5],
        ["/engine/compactByProvider/codex", -100],
        ["/engine/compactByProvider/claude", 1.5],
      ] as const) {
        const res = validateSettingsPatches({ patches: [{ op: "set", path, value }] }, files);
        expect(res.valid).toBe(false);
        expect(res.issues[0]?.path).toBe(path);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
