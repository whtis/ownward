import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { WorkTask } from "./dispatch.ts";
import { handleRoleLarkIntake, sweepLarkRoleReplies, useLarkRoleChatForTest } from "./lark-role-chat.ts";
import { cfg } from "./util.ts";

let root = "";
let savedConnectors: unknown;
let savedPrerelease: unknown;
let sent: { kind: string; chatId: string; text?: string; md?: string; card?: any; replyTo?: string; profile?: string }[] = [];
let dispatched: { roleId: string; text: string }[] = [];
let followed: { taskId: string; text: string; mutationId: string }[] = [];
let mockTasks: WorkTask[] = [];
let nextTaskSeq = 1;

const OWNER = "ou_role_owner_123456";
const BOT = {
  id: "role-ops",
  profile: "运营Agent",
  appId: "cli_aa6b7f9be4b91d24",
  label: "运营Agent",
  target: { kind: "role" as const, roleId: "ops-lead" },
  ownerOpenId: OWNER,
  enabled: true,
};

function mkTask(id: string, over: Partial<WorkTask> = {}): WorkTask {
  return {
    id,
    project: "ops",
    projectDir: "/tmp/ops",
    cwd: "/tmp/ops",
    task: "原任务",
    mode: "claude-bg",
    engine: true,
    startedAt: "2026-12-15T10:00:00.000Z",
    status: "exited",
    roleId: "ops-lead",
    roleName: "运营负责人",
    ...over,
  };
}

function dm(text: string, over: Record<string, unknown> = {}) {
  return {
    _botId: BOT.id,
    _profile: BOT.profile,
    chat_type: "p2p",
    chat_id: "oc_role_dm",
    message_id: `om_${Math.random().toString(36).slice(2, 10)}`,
    message_type: "text",
    content: JSON.stringify({ text }),
    sender_open_id: OWNER,
    ...over,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ownward-lark-role-chat-"));
  savedConnectors = cfg.connectors;
  savedPrerelease = cfg.prerelease;
  cfg.prerelease = { enabled: false };
  cfg.connectors = { lark: { enabled: true, bots: [BOT] } };
  sent = [];
  dispatched = [];
  followed = [];
  mockTasks = [];
  nextTaskSeq = 1;
  useLarkRoleChatForTest({
    dataRoot: root,
    tasks: () => mockTasks,
    roleName: () => "运营负责人",
    isArchivedTask: () => false,
    dispatch: async (roleId, text) => {
      dispatched.push({ roleId, text });
      const id = `t-new-${nextTaskSeq++}`;
      mockTasks.push(mkTask(id, { task: text, status: "running", startedAt: new Date().toISOString() }));
      return { ok: true, msg: "ok", taskId: id };
    },
    follow: async (task, text, mutationId) => {
      followed.push({ taskId: task.id, text, mutationId });
      return { ok: true };
    },
    sendText: async (chatId, text, replyTo, profile) => { sent.push({ kind: "text", chatId, text, replyTo, profile }); return { ok: true, messageId: `om_bot_${sent.length}` }; },
    sendMarkdown: async (chatId, md, replyTo, profile) => { sent.push({ kind: "md", chatId, md, replyTo, profile }); return { ok: true, messageId: `om_bot_${sent.length}` }; },
    sendCard: async (chatId, card, replyTo, profile) => { sent.push({ kind: "card", chatId, card, replyTo, profile }); return { ok: true, messageId: `om_bot_${sent.length}` }; },
  });
});

afterEach(() => {
  useLarkRoleChatForTest(null);
  cfg.connectors = savedConnectors;
  cfg.prerelease = savedPrerelease;
  rmSync(root, { recursive: true, force: true });
});

describe("飞书角色机器人私聊（lark-role-chat）", () => {
  test("非本人私聊被严格拦截（不派发、不回话，也不外泄进未读）", async () => {
    expect(await handleRoleLarkIntake(dm("帮我改代码", { sender_open_id: "ou_stranger_999" }))).toBe(true);
    expect(dispatched).toEqual([]);
    expect(followed).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("无活跃任务时新派，有活跃任务时默认续聊，/new 强制新开，引用机器人消息精准续聊原任务", async () => {
    // 1. 首次消息：无任务 → 新派 t-new-1
    expect(await handleRoleLarkIntake(dm("整理本周投放数据", { message_id: "om_u1" }))).toBe(true);
    await Bun.sleep(10);
    expect(dispatched).toEqual([{ roleId: "ops-lead", text: "整理本周投放数据" }]);
    expect(sent[0]).toMatchObject({ kind: "card", chatId: "oc_role_dm", replyTo: "om_u1", profile: "运营Agent" });
    const cardMsg1 = "om_bot_1";

    // 2. 第二条消息：默认续聊 t-new-1
    expect(await handleRoleLarkIntake(dm("补一下转化率", { message_id: "om_u2" }))).toBe(true);
    expect(followed).toEqual([{ taskId: "t-new-1", text: "补一下转化率", mutationId: "lark-role:role-ops:om_u2" }]);

    // 3. /new 强制开新任务 t-new-2
    expect(await handleRoleLarkIntake(dm("/new 写下周排期", { message_id: "om_u3" }))).toBe(true);
    await Bun.sleep(10);
    expect(dispatched).toHaveLength(2);
    expect(dispatched[1]).toEqual({ roleId: "ops-lead", text: "写下周排期" });

    // 4. 引用第一张卡（om_bot_1）精准回到 t-new-1
    expect(await handleRoleLarkIntake(dm("再补个图", { message_id: "om_u4", parent_id: cardMsg1 }))).toBe(true);
    expect(followed.at(-1)?.taskId).toBe("t-new-1");
  });

  test("sweepLarkRoleReplies 按命令终态把角色结论以 markdown 发回角色私聊，且同一轮只回一次", async () => {
    await handleRoleLarkIntake(dm("生成运营周报", { message_id: "om_rep1" }));
    await Bun.sleep(10);
    const cmdDeps: any = {
      tasks: () => mockTasks,
      session: (t: WorkTask) => ({ id: `sess-${t.id}` }),
      queued: () => false,
      command: () => ({ commandId: "cmd-1", createdAt: "2026-12-15T10:00:00.000Z" }),
      terminal: () => ({ type: "completed", at: "2026-12-15T10:02:00.000Z" }),
      state: async () => ({ messages: [{ role: "assistant", text: "## 本周总结\n核心指标上涨 12%", ts: "2026-12-15T10:01:30.000Z" }] }),
    };

    const count1 = await sweepLarkRoleReplies(cmdDeps);
    expect(count1).toBe(1);
    const mdMsg = sent.find((s) => s.kind === "md");
    expect(mdMsg).toMatchObject({ chatId: "oc_role_dm", replyTo: "om_rep1", profile: "运营Agent" });
    expect(mdMsg?.md).toContain("核心指标上涨 12%");
    expect(mdMsg?.md).toContain("运营负责人");

    // 幂等：再次巡检不重发
    expect(await sweepLarkRoleReplies(cmdDeps)).toBe(0);
  });
});
