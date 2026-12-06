// 统一交付动作卡（单任务 + 协作室）与 HUMAN_VIA 红线 4 守门测试。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Action } from "./actions.ts";
import { builtinChoiceHandlers, type ChoiceDeps } from "./choice-handlers.ts";
import type { WorkTask } from "./dispatch.ts";
import {
  DELIVER_OPTS_GIT,
  DELIVER_OPTS_STAGE,
  listDeliveryJobs,
  openDeliveryCard,
  runDeliveryAction,
  useDeliveryDepsForTest,
} from "./delivery-actions.ts";

describe("交付动作卡与一键发布执行器", () => {
  let root: string;
  let stageRepo: string;
  let gitRepo: string;
  let tasks: WorkTask[];
  let actions: Action[];
  let repoActs: { id: string; action: string; msg?: string }[];
  let stageSpawns: { branch: string; ship: boolean }[];
  let dirtyCount: number;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ownward-delivery-test-"));
    stageRepo = join(root, "internal");
    gitRepo = join(root, "ordinary");
    mkdirSync(join(stageRepo, ".git"), { recursive: true });
    mkdirSync(join(stageRepo, "scripts"), { recursive: true });
    writeFileSync(join(stageRepo, "scripts", "stage.sh"), "#!/bin/bash\nexit 0\n");
    mkdirSync(join(gitRepo, ".git"), { recursive: true });

    dirtyCount = 0;
    actions = [];
    repoActs = [];
    stageSpawns = [];
    tasks = [
      {
        id: "t-stage",
        project: "internal",
        projectDir: stageRepo,
        cwd: join(root, "wt-stage"),
        branch: "ownward/t-stage",
        task: "重构协作室",
        title: "重构协作室",
        mode: "claude-bg",
        startedAt: new Date().toISOString(),
        status: "exited",
        exitCode: 0,
      },
      {
        id: "t-git",
        project: "ordinary",
        projectDir: gitRepo,
        cwd: join(root, "wt-git"),
        branch: "ownward/t-git",
        task: "普通仓修复",
        title: "普通仓修复",
        mode: "claude-bg",
        startedAt: new Date().toISOString(),
        status: "exited",
        exitCode: 0,
      },
      {
        id: "t-main",
        project: "ordinary",
        projectDir: gitRepo,
        cwd: gitRepo,
        branch: "main",
        task: "主干任务",
        mode: "claude-bg",
        startedAt: new Date().toISOString(),
        status: "exited",
        exitCode: 0,
      },
    ];

    useDeliveryDepsForTest({
      dataRoot: root,
      task: (id) => tasks.find((t) => t.id === id),
      repoStatus: async (id) => {
        const t = tasks.find((x) => x.id === id)!;
        return {
          branch: t.branch || "main",
          dirty: dirtyCount,
          ahead: 1,
          behind: 0,
          statusShort: dirtyCount ? " M a.ts" : "",
          diffStat: "1 file changed, 10 insertions(+)",
          recentLog: "abc1234 feat",
          isWorktree: t.cwd !== t.projectDir,
          gitOk: true,
          upstream: false,
          pr: null,
        };
      },
      repoAct: async (id, action, msg) => {
        repoActs.push({ id, action, msg });
        return action === "pr" ? "https://github.com/org/repo/pull/42" : `已推送 ${id}`;
      },
      spawnStage: (input) => {
        stageSpawns.push({ branch: input.branch, ship: input.ship });
        input.onExit(0);
      },
      openAction: (a: any) => { actions.push(a); },
      recordNotice: () => null,
      log: () => {},
    });
  });

  afterEach(() => {
    useDeliveryDepsForTest(null);
    rmSync(root, { recursive: true, force: true });
  });

  test("按仓库能力自动生成选项：含 scripts/stage.sh 给预发布上线，普通仓给提 PR", async () => {
    const r1 = await openDeliveryCard("t-stage");
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1.options).toEqual([...DELIVER_OPTS_STAGE]);

    const r2 = await openDeliveryCard("t-git");
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.options).toEqual([...DELIVER_OPTS_GIT]);
  });

  test("红线 4：api / vertical 来源一律 403，拒绝触发交付执行与 choice-handler", async () => {
    for (const via of ["api", "vertical"] as const) {
      const r = await runDeliveryAction({ taskId: "t-stage", action: "stage-ship", via });
      expect(r.ok).toBe(false);
      if (!r.ok) expect((r as { ok: false; status?: number }).status).toBe(403);
    }
    expect(stageSpawns.length).toBe(0);

    const deps: ChoiceDeps = {
      task: (id) => tasks.find((t) => t.id === id),
      applyEvolve: async () => "ok",
      interrupt: async () => {},
      markSeen: async () => ({ marked: [] }),
      resendWake: async () => ({ ok: true, msg: "ok" }),
      restartDaemon: async () => "ok",
      recordNotice: () => {},
      log: () => {},
      clock: () => "12-05 02:00",
      resetBreaker: () => ({ ok: true, msg: "ok" }),
    };
    const deliveryHandler = builtinChoiceHandlers(deps).find((h) => h.name === "delivery")!;
    const card: Action = {
      id: "deliver:t-stage",
      kind: "decide",
      source: "delivery",
      title: "可交付放行",
      reason: "test",
      state: "open",
      createdAt: "",
      updatedAt: "",
      ref: { task_id: "t-stage" },
      options: [...DELIVER_OPTS_STAGE],
    };
    const denied = await deliveryHandler.handle(card, "预发布并上线", { via: "api", settle: () => {} });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect((denied as { ok: false; status?: number }).status).toBe(403);
    const allowed = await deliveryHandler.handle(card, "预发布并上线", { via: "web", settle: () => {} });
    expect(allowed.ok).toBe(true);
    expect(stageSpawns).toEqual([{ branch: "ownward/t-stage", ship: true }]);
  });

  test("受保护主干拒绝交付；脏工作区拦 stage-ship、但 pr 可自动提交并开 PR", async () => {
    const onMain = await runDeliveryAction({ taskId: "t-main", action: "pr", via: "web" });
    expect(onMain.ok).toBe(false);

    dirtyCount = 2;
    const dirtyStage = await runDeliveryAction({ taskId: "t-stage", action: "stage-ship", via: "web" });
    expect(dirtyStage.ok).toBe(false);

    const prRes = await runDeliveryAction({ taskId: "t-git", action: "pr", via: "lark" });
    expect(prRes.ok).toBe(true);
    expect(repoActs.map((x) => x.action)).toEqual(["commit", "pr"]);
    expect(listDeliveryJobs({ taskId: "t-git", dataRoot: root })[0]?.url).toBe("https://github.com/org/repo/pull/42");
  });
});
