import { describe, expect, test } from "bun:test";
import { BUILTIN, type Caps } from "../new/catalog.ts";
import type { OnboardingCli, OnboardingPayload } from "../onboarding/OnboardingCard.tsx";
import { resolveWelcomeState } from "./welcome-model.ts";

function cli(id: OnboardingCli["id"], installed: boolean, enabled?: boolean): OnboardingCli {
  return {
    id,
    label: id,
    ...(enabled !== undefined ? { enabled } : {}),
    installed,
    bin: installed ? `/usr/local/bin/${id}` : null,
    canAutoInstall: id !== "agy",
    installCmd: id,
    loginCmd: id,
  };
}

function payload(clis: OnboardingCli[]): OnboardingPayload {
  return { ok: true, clis, existingRolesCount: 2, state: { completedAt: null, dismissedAt: null } };
}

describe("resolveWelcomeState", () => {
  test("正常就绪态按注册/启用状态动态展示全部已启用引擎，不再截断为旧三引擎", () => {
    const res = resolveWelcomeState({
      payload: payload([
        cli("agy", true, true),
        cli("claude", true, true),
        cli("codex", false, true),
        cli("codebuddy", true, false),
        cli("pi", true, true),
      ]),
      catalog: BUILTIN,
      breaker: null,
    });
    expect(res.readiness).toBe("ready");
    expect(res.titleKey).toBe("主助手已就绪");
    expect(res.pills.map((p) => ({ id: p.id, tone: p.tone }))).toEqual([
      { id: "agy", tone: "ok" },
      { id: "claude", tone: "ok" },
      { id: "codex", tone: "missing" },
      { id: "pi", tone: "ok" },
    ]);
  });

  test("五家引擎全部启用时全部展示，不受旧 3 项切片限制", () => {
    const res = resolveWelcomeState({
      payload: payload([
        cli("agy", true, true),
        cli("claude", true, true),
        cli("codex", true, true),
        cli("codebuddy", true, true),
        cli("pi", true, true),
      ]),
      catalog: BUILTIN,
    });
    expect(res.pills.map((p) => p.id)).toEqual(["agy", "claude", "codex", "codebuddy", "pi"]);
    expect(res.pills.every((p) => p.tone === "ok")).toBe(true);
  });

  test("后台 AI 已暂停时不误显已就绪，已安装引擎胶囊切换为暂停态", () => {
    const res = resolveWelcomeState({
      payload: payload([cli("agy", true, true), cli("claude", true, true), cli("codex", false, true)]),
      catalog: BUILTIN,
      breaker: { status: "paused", incidentId: "inc-1", reason: "登录认证失效", retryAt: null },
    });
    expect(res.readiness).toBe("paused");
    expect(res.titleKey).toBe("主助手 · 后台 AI 已暂停");
    expect(res.pills.map((p) => ({ id: p.id, tone: p.tone }))).toEqual([
      { id: "agy", tone: "paused" },
      { id: "claude", tone: "paused" },
      { id: "codex", tone: "missing" },
    ]);
  });

  test("后台 AI 短时不可用时展示暂时不可用状态", () => {
    const res = resolveWelcomeState({
      payload: payload([cli("claude", true, true)]),
      catalog: BUILTIN,
      breaker: { status: "open", incidentId: "inc-2", reason: "请求限流", retryAt: "2026-12-08T12:10:00Z" },
    });
    expect(res.readiness).toBe("unavailable");
    expect(res.titleKey).toBe("主助手 · 后台 AI 暂时不可用");
    expect(res.pills[0]?.tone).toBe("paused");
  });

  test("无可用引擎（已启用均未安装 / 全部引擎关闭）时不误显已就绪", () => {
    const noneInstalled = resolveWelcomeState({
      payload: payload([cli("claude", false, true), cli("codex", false, true), cli("pi", true, false)]),
      catalog: BUILTIN,
    });
    expect(noneInstalled.readiness).toBe("no-engine");
    expect(noneInstalled.allDisabled).toBe(false);
    expect(noneInstalled.titleKey).toBe("主助手 · 暂无可用引擎");
    expect(noneInstalled.pills.map((p) => p.id)).toEqual(["claude", "codex"]);

    const allDisabled = resolveWelcomeState({
      payload: payload([cli("claude", true, false), cli("codex", true, false)]),
      catalog: BUILTIN,
    });
    expect(allDisabled.readiness).toBe("no-engine");
    expect(allDisabled.allDisabled).toBe(true);
    expect(allDisabled.pills).toEqual([]);
  });

  test("旧 daemon 未下发 cli.enabled 时回退使用实时 catalog.enabled", () => {
    const liveCatalog: Caps = {
      ...BUILTIN,
      source: "cli-help",
      enabled: { claude: false, codex: true, codebuddy: true, agy: true, pi: false },
    };
    const res = resolveWelcomeState({
      payload: payload([cli("agy", true), cli("claude", true), cli("codex", true), cli("codebuddy", true), cli("pi", true)]),
      catalog: liveCatalog,
    });
    expect(res.readiness).toBe("ready");
    expect(res.pills.map((p) => p.id)).toEqual(["agy", "codex", "codebuddy"]);
  });

  test("探测尚未返回且未熔断时呈加载中中性标题，不提前宣称已就绪", () => {
    const res = resolveWelcomeState({ payload: null, catalog: BUILTIN });
    expect(res.readiness).toBe("loading");
    expect(res.titleKey).toBe("主助手 · 快速开始");
    expect(res.pills).toEqual([]);
  });
});
