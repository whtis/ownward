// 新用户 Onboarding 前端 DOM 冒烟测试：
// 验证空库首屏自动展开引导卡、切换沉淀深度选项、一键安装 CLI 与提交导入请求。
import { beforeEach, expect, test } from "bun:test";
import { useDomHarness } from "../test/dom-harness.ts";

let ONBOARDING_OVERRIDE: Record<string, unknown> | null = null;
const { h, render, act, mount, click, until, calls } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=assistant",
  lang: "zh-CN",
  cleanupEach: true,
  routes: {
    "/api/onboarding/state": () => ONBOARDING_OVERRIDE ?? {
      ok: true,
      state: { completedAt: null, dismissedAt: null },
      activeEngine: { provider: "agy", model: "", effort: "" },
      clis: [
        { id: "agy", label: "Antigravity", enabled: true, installed: true, bin: "/usr/local/bin/agy", canAutoInstall: false, installCmd: "agy", loginCmd: "agy auth login" },
        { id: "claude", label: "Claude Code", enabled: true, installed: false, bin: null, canAutoInstall: true, installCmd: "npm i -g @anthropic-ai/claude-code", loginCmd: "claude" },
        { id: "codex", label: "Codex", enabled: true, installed: true, bin: "/usr/local/bin/codex", canAutoInstall: true, installCmd: "npm i -g @openai/codex", loginCmd: "codex login" },
        { id: "codebuddy", label: "CodeBuddy", enabled: false, installed: true, bin: "/usr/local/bin/codebuddy", canAutoInstall: true, installCmd: "npm i -g @tencent-ai/codebuddy-code", loginCmd: "codebuddy" },
        { id: "pi", label: "pi", enabled: true, installed: true, bin: "/usr/local/bin/pi", canAutoInstall: true, installCmd: "npm i -g @earendil-works/pi-coding-agent", loginCmd: "pi auth login" },
      ],
      projects: [
        { key: ":api-gateway", slug: "api-gateway", scope: "", label: "api-gateway", dir: "/Users/dev/workspace/api-gateway", sessionCount: 12, providers: ["agy", "codex"], lastActiveAt: Date.now(), sampleTitles: ["实现双令牌轮换"], existingRoleId: null, recommended: true },
        { key: ":web-portal", slug: "web-portal", scope: "", label: "web-portal", dir: "/Users/dev/workspace/web-portal", sessionCount: 4, providers: ["agy"], lastActiveAt: Date.now(), sampleTitles: ["修复表格分页"], existingRoleId: null, recommended: false },
      ],
      totalSessions: 16,
      existingRolesCount: 0,
      job: { id: "", status: "idle", depth: "distill", totalProjects: 0, doneProjects: 0, rolesCreated: 0, rolesExisting: 0, candidatesCreated: 0, logsWritten: 0, currentProject: "", message: "" },
    },
    "/api/onboarding/import": ({ body }: { body: any }) => ({
      ok: true,
      rolesCreated: body?.dirs?.length || 1,
      rolesExisting: 0,
      job: { id: "j1", status: "running", depth: body?.depth || "distill", totalProjects: 1, doneProjects: 1, rolesCreated: 1, rolesExisting: 0, candidatesCreated: 2, logsWritten: 1, currentProject: "", message: "已完成 1 个项目的记忆沉淀" },
    }),
  },
});

beforeEach(() => { calls.length = 0; ONBOARDING_OVERRIDE = null; });

test("全新空库首屏自动展开引导卡，支持切换沉淀深度并导入推荐项目", async () => {
  const { WelcomeCard } = await import("./assistant/WelcomeCard.tsx");
  const root = await mount(h(WelcomeCard, {}));
  const card = await until(() => root.querySelector<HTMLElement>(".nx-ob-card"));
  expect(card.textContent).toContain("Antigravity");
  expect(card.textContent).toContain("一键安装");
  expect(card.textContent).toContain("api-gateway");

  // 切换沉淀深度到「完整归档日志」并提交
  const fullBtn = root.querySelector('[data-depth="full"]') as HTMLElement;
  expect(fullBtn).not.toBeNull();
  await click(fullBtn, 15);

  const submitBtn = root.querySelector('[data-act="submit-onboarding-import"]') as HTMLElement;
  expect(submitBtn.textContent).toContain("导入选中的 1 个项目");
  await click(submitBtn, 20);
  const welcome = await until(() => root.querySelector<HTMLElement>(".nx-welcome-card"));

  const imp = calls.find((c) => c.path === "/api/onboarding/import");
  expect(imp?.body).toMatchObject({ requestId: expect.any(String), dirs: ["/Users/dev/workspace/api-gateway"], depth: "full" });

  expect(root.querySelector(".nx-ob-card")).toBeNull();
  expect(welcome.getAttribute("data-state")).toBe("ready");
  expect(welcome.textContent).toContain("主助手已就绪");
  expect(welcome.textContent).toContain("管理定时任务");
  expect(welcome.textContent).not.toContain("Topic × Master");
  expect(welcome.textContent).not.toContain("总管操盘手");
  expect([...welcome.querySelectorAll(".nx-welcome-cli")].map((el) => el.getAttribute("data-engine"))).toEqual(["agy", "claude", "codex", "pi"]);
  expect(calls.some((c) => c.path === "/api/onboarding/dismiss")).toBe(false);
  const { onboardingJob, receiveOnboardingJob } = await import("./onboarding/progress.ts");
  const { ImportProgress } = await import("./onboarding/ImportProgress.tsx");
  await act(() => render(h(ImportProgress, {}), root));
  expect(root.querySelector("progress")).not.toBeNull();
  await act(() => receiveOnboardingJob({ ...onboardingJob.value!, status: "done" }));
  expect(root.querySelector("progress")).toBeNull();
});

test("WelcomeCard 后台 AI 暂停与无可用引擎态不误显已就绪，并动态反映全部已启用引擎", async () => {
  const { WelcomeCard } = await import("./assistant/WelcomeCard.tsx");

  ONBOARDING_OVERRIDE = {
    ok: true,
    state: { completedAt: "2026-12-08T00:00:00Z", dismissedAt: null },
    existingRolesCount: 2,
    clis: [
      { id: "agy", label: "Antigravity", enabled: true, installed: true, bin: "/usr/local/bin/agy", canAutoInstall: false, installCmd: "agy", loginCmd: "agy auth login" },
      { id: "claude", label: "Claude Code", enabled: true, installed: true, bin: "/usr/local/bin/claude", canAutoInstall: true, installCmd: "claude", loginCmd: "claude" },
      { id: "codex", label: "Codex", enabled: true, installed: true, bin: "/usr/local/bin/codex", canAutoInstall: true, installCmd: "codex", loginCmd: "codex login" },
      { id: "codebuddy", label: "CodeBuddy", enabled: true, installed: true, bin: "/usr/local/bin/codebuddy", canAutoInstall: true, installCmd: "codebuddy", loginCmd: "codebuddy" },
      { id: "pi", label: "pi", enabled: true, installed: false, bin: null, canAutoInstall: true, installCmd: "pi", loginCmd: "pi auth login" },
    ],
    projects: [],
    totalSessions: 0,
  };

  // 1) 后台 AI 已暂停：不出现「已就绪」，胶囊不亮绿灯
  const root = await mount(h(WelcomeCard, {
    breaker: { status: "paused", incidentId: "inc-p1", reason: "登录认证失效", retryAt: null },
  }));
  const pausedCard = await until(() =>
    root.querySelector('.nx-welcome-card[data-state="paused"] .nx-welcome-cli')
      ? root.querySelector<HTMLElement>('.nx-welcome-card[data-state="paused"]')
      : null,
  );
  expect(pausedCard.textContent).toContain("主助手 · 后台 AI 已暂停");
  expect(pausedCard.textContent).not.toContain("已就绪");
  expect([...pausedCard.querySelectorAll(".nx-welcome-cli")].map((el) => el.getAttribute("data-engine"))).toEqual(["agy", "claude", "codex", "codebuddy", "pi"]);
  expect(pausedCard.querySelector('.nx-welcome-cli[data-ok="true"]')).toBeNull();
  expect(pausedCard.querySelectorAll('.nx-welcome-cli[data-paused="true"]').length).toBe(4);

  // 2) 无可用引擎（已启用均未安装）：提示暂无可用引擎并提供「前往引擎设置」
  render(null, root);
  ONBOARDING_OVERRIDE = {
    ok: true,
    state: { completedAt: "2026-12-08T00:00:00Z", dismissedAt: null },
    existingRolesCount: 2,
    clis: [
      { id: "agy", label: "Antigravity", enabled: false, installed: true, bin: "/usr/local/bin/agy", canAutoInstall: false, installCmd: "agy", loginCmd: "agy auth login" },
      { id: "claude", label: "Claude Code", enabled: true, installed: false, bin: null, canAutoInstall: true, installCmd: "claude", loginCmd: "claude" },
      { id: "codex", label: "Codex", enabled: true, installed: false, bin: null, canAutoInstall: true, installCmd: "codex", loginCmd: "codex login" },
    ],
    projects: [],
    totalSessions: 0,
  };
  await act(() => render(h(WelcomeCard, {}), root));
  const noEngine = await until(() => root.querySelector<HTMLElement>('.nx-welcome-card[data-state="no-engine"]'));
  expect(noEngine.textContent).toContain("主助手 · 暂无可用引擎");
  expect(noEngine.textContent).not.toContain("已就绪");
  expect(noEngine.querySelector('[data-act="open-engine-settings"]')).not.toBeNull();
  expect([...noEngine.querySelectorAll(".nx-welcome-cli")].map((el) => el.getAttribute("data-engine"))).toEqual(["claude", "codex"]);
});

test("SSE 重连时只收到另一批导入的完成帧，角色和已打开的旁观列表仍会刷新", async () => {
  const { onboardingJob, receiveOnboardingJob } = await import("./onboarding/progress.ts");
  const { ccSessions } = await import("./observe/store.ts");
  ccSessions.value = [];
  onboardingJob.value = null;
  receiveOnboardingJob({
    id: "missed-import", status: "done", depth: "roles-only", totalProjects: 1, doneProjects: 1,
    rolesCreated: 1, rolesExisting: 0, candidatesCreated: 0, logsWritten: 0, currentProject: "", message: "",
  });
  await until(() => calls.some((c) => c.path === "/api/roles") && calls.some((c) => c.path === "/api/cc/sessions"));
});
