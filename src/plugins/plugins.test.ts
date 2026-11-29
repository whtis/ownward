import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { agentToolNamesFor, findAgentTool, resetAgentToolsForTest } from "../agent-tool-registry.ts";
import { splitEnvelopes } from "../role-context.ts";
import { loadShifts } from "../shift/store.ts";
import { cfg } from "../util.ts";
import {
  handlePluginLarkIntake,
  isPluginLarkMessage,
  loadPlugins,
  pluginSkillContextForRole,
  resetPluginsForTest,
  routePlugins,
  setPluginRuntimeForTest,
  syncPluginShifts,
} from "./loader.ts";

describe("V4 文件约定轻量插件加载器", () => {
  const origLarkUser = cfg.notify?.larkUserId;

  afterEach(() => {
    if (cfg.notify) cfg.notify.larkUserId = origLarkUser;
    resetPluginsForTest();
    resetAgentToolsForTest();
  });

  test("扫描插件目录、注入角色 SKILL.md、同步 Shift 钩子并支持启停切换", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-plugins-"));
    const shiftRoot = mkdtempSync(join(tmpdir(), "ownward-plugin-shifts-"));
    try {
      const exampleDir = join(import.meta.dir, "../../examples/plugins/oncall-triage");
      const installedDir = join(root, "oncall-triage");
      mkdirSync(installedDir, { recursive: true });
      cpSync(exampleDir, installedDir, { recursive: true });

      // 另建一个带定时钩子的测试插件
      const cronPluginDir = join(root, "demo-hook");
      mkdirSync(cronPluginDir, { recursive: true });
      writeFileSync(join(cronPluginDir, "plugin.json"), JSON.stringify({
        name: "Demo Hook Plugin",
        version: "1.0.0",
        enabled: true,
        roles: ["owner-api-gateway"],
        shifts: [
          {
            id: "daily-check",
            name: "插件每日巡检",
            schedule: { kind: "cron", expr: "30 18 * * 1-5", tz: "Asia/Shanghai" },
            prompt: "执行每日巡检汇总",
            enabled: false,
          },
        ],
      }, null, 2));

      const plugins = await loadPlugins({ root, force: true });
      expect(plugins.map((p) => p.manifest.id)).toEqual(["demo-hook", "oncall-triage"]);
      expect(agentToolNamesFor("org-main")).toContain("oncall_triage_case");

      // 验证 SKILL.md 与 allowedCommands 注入且被 splitEnvelopes 无痕剥离
      const skillBlock = pluginSkillContextForRole("owner-api-gateway", { root });
      expect(skillBlock).toContain("<ownward-role-skill>");
      expect(skillBlock).toContain("线上工单初筛只读核查规范");
      expect(skillBlock).toContain("`ops-cli`, `kubectl`");
      expect(splitEnvelopes(skillBlock + "核查今日告警").rest).toBe("核查今日告警");
      expect(pluginSkillContextForRole("unrelated-role", { root })).toBe("");

      // 验证定时钩子幂等同步
      expect(await syncPluginShifts({ root, shiftRoot, plugins })).toBe(1);
      expect(await syncPluginShifts({ root, shiftRoot, plugins })).toBe(0);
      const shifts = loadShifts(shiftRoot);
      expect(shifts).toHaveLength(1);
      expect(shifts[0]!.id).toBe("shf-plg-demo-hook-daily-check");
      expect(shifts[0]!.enabled).toBe(false);

      // 验证 HTTP 列表、子路由与插件启停
      const listRes = await routePlugins(new Request("http://127.0.0.1/api/plugins"), new URL("http://127.0.0.1/api/plugins"), { root });
      const listJson: any = await listRes!.json();
      expect(listJson.ok).toBe(true);
      const triageView = listJson.plugins.find((x: any) => x.id === "oncall-triage");
      expect(triageView).toMatchObject({ id: "oncall-triage", state: "ready", hasSkill: true, allowedCommands: ["ops-cli", "kubectl"] });

      const subRes = await routePlugins(
        new Request("http://127.0.0.1/api/plugins/oncall-triage/health"),
        new URL("http://127.0.0.1/api/plugins/oncall-triage/health"),
        { root },
      );
      expect(await subRes!.json()).toMatchObject({ ok: true, plugin: "oncall-triage" });

      const toggleRes = await routePlugins(
        new Request("http://127.0.0.1/api/plugins/demo-hook/toggle", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        }),
        new URL("http://127.0.0.1/api/plugins/demo-hook/toggle"),
        { root },
      );
      const toggleJson: any = await toggleRes!.json();
      expect(toggleJson.plugins.find((x: any) => x.id === "demo-hook").state).toBe("disabled");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(shiftRoot, { recursive: true, force: true });
    }
  });

  test("oncall-triage 飞书「排查 / 纠正」指令路由角色只读派发并沉淀候选记忆", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-oncall-lark-"));
    try {
      cfg.notify = { ...(cfg.notify || {}), larkUserId: "ou_owner_test" };
      const exampleDir = join(import.meta.dir, "../../examples/plugins/oncall-triage");
      cpSync(exampleDir, join(root, "oncall-triage"), { recursive: true });

      const dispatched: any[] = [];
      const candidates: any[] = [];
      const sentCards: any[] = [];
      const sentTexts: string[] = [];

      setPluginRuntimeForTest({
        listRoles: async () => [
          { id: "owner-api-gateway", name: "API Gateway Owner", scope: "work", description: "网关路由与鉴权", primaryProject: "api-gateway", dirs: ["/tmp/api-gateway"] },
          { id: "owner-billing-service", name: "Billing Service Owner", scope: "work", description: "账单与支付对账", primaryProject: "billing-service", dirs: ["/tmp/billing-service"] },
        ],
        dispatchReadOnly: async (input) => {
          dispatched.push(input);
          return { taskId: "20261129-diag", taskUrl: "http://localhost:4517/?tab=work&item=20261129-diag&view=chat", roleName: "Billing Service Owner" };
        },
        recordRoleCandidate: async (input) => {
          candidates.push(input);
          return { ok: true, candidateId: "20261129-cand1" };
        },
        buildTaskCard: (input) => ({ mockCard: true, ...input }),
      });

      await loadPlugins({ root, force: true });

      const diagMsg = {
        chat_type: "p2p",
        chat_id: "oc_p2p_1",
        message_id: "om_diag_001",
        sender_open_id: "ou_owner_test",
        message_type: "text",
        content: JSON.stringify({ text: "排查：今日 14:20 账单回调为何未落盘入账？" }),
      };
      expect(isPluginLarkMessage(diagMsg, { root })).toBe(true);
      expect(await handlePluginLarkIntake(diagMsg, {
        root,
        sendCard: async (_c, card) => { sentCards.push(card); return { ok: true }; },
        sendText: async (_c, txt) => { sentTexts.push(txt); return { ok: true }; },
      })).toBe(true);

      expect(dispatched).toHaveLength(1);
      expect(dispatched[0].roleId).toBe("owner-billing-service");
      expect(sentCards).toHaveLength(1);
      expect(sentCards[0].taskId).toBe("20261129-diag");

      const corrMsg = {
        chat_type: "p2p",
        chat_id: "oc_p2p_1",
        message_id: "om_corr_002",
        sender_open_id: "ou_owner_test",
        message_type: "text",
        content: JSON.stringify({ text: "纠正：上游支付渠道 504 抖动触发幂等延迟入账，不计对账差错" }),
      };
      expect(await handlePluginLarkIntake(corrMsg, {
        root,
        sendText: async (_c, txt) => { sentTexts.push(txt); return { ok: true }; },
      })).toBe(true);

      expect(candidates).toHaveLength(1);
      expect(candidates[0].roleId).toBe("owner-billing-service");
      expect(sentTexts[0]).toContain("20261129-cand1");

      // MCP 工具同样支持 dispatch=true 实派
      const tool = findAgentTool("oncall_triage_case", "org-main")!;
      const mcpRes: any = await tool.handler({} as any, { symptom: "网关 502 限流核查", dispatch: true });
      expect(mcpRes.dispatched).toBe(true);
      expect(dispatched[1].roleId).toBe("owner-api-gateway");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
