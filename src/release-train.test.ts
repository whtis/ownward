import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  MAX_TRAIN_RECOVERY_ATTEMPTS,
  enqueueReleaseItem,
  listReleaseQueue,
  realTrainExecOps,
  runReleaseTrainForRepo,
  supportsBatchTrain,
  trainLabelForRepo,
  type TrainExecOps,
} from "./release-train.ts";
import {
  MAX_CONFLICT_RESOLVE_ATTEMPTS,
  listDeliveryJobs,
  reconcileDeliveryJobs,
  runDeliveryAction,
  useDeliveryDepsForTest,
} from "./delivery-actions.ts";
import { buildDeliveryReceipt, inspectDeliveryLog } from "./session-receipts.ts";
import type { WorkTask } from "./dispatch.ts";

const roots: string[] = [];
afterEach(() => {
  useDeliveryDepsForTest(null);
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, cmd: string): void {
  const res = Bun.spawnSync(["bash", "-c", cmd], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(`git failed (${cmd}): ${Buffer.from(res.stderr).toString("utf8")}`);
  }
}

function makeTestRepo() {
  const root = mkdtempSync(join(tmpdir(), "ownward-train-test-"));
  roots.push(root);
  const prod = join(root, "prod");
  const dev = join(root, "dev");
  const dataRoot = join(root, "data");
  mkdirSync(prod, { recursive: true });
  mkdirSync(join(dataRoot, "logs"), { recursive: true });
  mkdirSync(join(dataRoot, "rooms", "delivery-results"), { recursive: true });

  git(prod, "git init -b master && echo base > base.txt && git add base.txt && git commit -m 'init'");
  const stageScriptPath = join(prod, "scripts", "stage.sh");
  mkdirSync(join(prod, "scripts"), { recursive: true });
  writeFileSync(stageScriptPath, "#!/bin/bash\n# verify-dev promote-dev\nexit 0\n", { mode: 0o755 });
  git(prod, "git add scripts/stage.sh && git commit -m 'add stage.sh'");

  const mkItem = (id: string, branch: string, action: "stage" | "stage-ship" = "stage-ship") => {
    const logPath = join(dataRoot, "logs", `${id}.log`);
    const resultPath = join(dataRoot, "rooms", "delivery-results", `${id}.json`);
    return enqueueReleaseItem({
      jobId: id,
      taskId: `task-${id}`,
      action,
      branch,
      projectDir: prod,
      repoRoot: prod,
      stageScriptPath,
      logPath,
      resultPath,
    }, dataRoot);
  };

  return { root, prod, dev, dataRoot, stageScriptPath, mkItem };
}

function readResult(path: string): {
  jobId: string;
  exitCode: number;
  endedAt: string;
  conflict?: { branch: string; masterSha: string; files: string[]; repoRoot: string };
} {
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("Batch Merge Train（持久化合车队列、冲突隔离与二分容错）", () => {
  test("3 个并行无冲突分支一次合车：只跑 1 次 verify-dev 与 1 次 promote-dev，全部合并进 master", async () => {
    const env = makeTestRepo();
    git(env.prod, "git checkout -b feat/a master && echo a > a.txt && git add a.txt && git commit -m 'feat a'");
    git(env.prod, "git checkout -b feat/b master && echo b > b.txt && git add b.txt && git commit -m 'feat b'");
    git(env.prod, "git checkout -b feat/c master && echo c > c.txt && git add c.txt && git commit -m 'feat c'");
    git(env.prod, "git checkout master");

    const q1 = env.mkItem("dlv-a", "feat/a");
    const q2 = env.mkItem("dlv-b", "feat/b");
    const q3 = env.mkItem("dlv-c", "feat/c");
    expect([q1.position, q2.position, q3.position]).toEqual([1, 2, 3]);

    let verifyCalls = 0;
    let promoteCalls = 0;
    const ops: TrainExecOps = {
      ...realTrainExecOps,
      async verifyCurrentDev({ onLine }) {
        verifyCalls++;
        onLine("== 2/6 验证门（verify.sh）");
        onLine("   ✅ verify.sh 六步全绿");
        return { ok: true, exitCode: 0 };
      },
      async promoteCurrentDev({ prodDir, devDir, onLine }) {
        promoteCalls++;
        const sha = Bun.spawnSync(["git", "-C", devDir, "rev-parse", "HEAD"]).stdout.toString().trim();
        git(prodDir, `git merge --ff-only ${sha}`);
        onLine("== 1/3 合入生产 master 并 push");
        onLine(`   ✅ master @ ${sha.slice(0, 8)} batch merge`);
        onLine("   ✅ 已推送 origin/master");
        onLine(`   ✅ 生产已发布：${sha.slice(0, 8)} batch merge`);
        return { ok: true, exitCode: 0 };
      },
    };

    const res = await runReleaseTrainForRepo({ repoRoot: env.prod, devDir: env.dev, dataRoot: env.dataRoot, ops });
    expect(res.ranBatches).toBe(1);
    expect(verifyCalls).toBe(1);
    expect(promoteCalls).toBe(1);
    expect(res.succeeded).toEqual(["dlv-a", "dlv-b", "dlv-c"]);
    expect(res.failed).toEqual([]);

    expect(existsSync(join(env.prod, "a.txt"))).toBe(true);
    expect(existsSync(join(env.prod, "b.txt"))).toBe(true);
    expect(existsSync(join(env.prod, "c.txt"))).toBe(true);
    for (const q of [q1, q2, q3]) {
      expect(readResult(q.item.resultPath).exitCode).toBe(0);
      const parsed = inspectDeliveryLog(q.item.logPath, { action: "stage-ship", status: "succeeded" });
      expect(parsed.deployed).toBe(true);
      expect(parsed.pushed).toBe(true);
      expect(parsed.targetBranch).toBe("master");
    }
  });

  test("冲突隔离：1 个分支与 master 冲突、1 个分支与同班前序分支冲突，其余分支照常合车上线且冲突分支报告具体冲突文件", async () => {
    const env = makeTestRepo();
    // 先在 master 上改 shared.txt 与 conflict.txt
    writeFileSync(join(env.prod, "conflict.txt"), "master-v1\n");
    writeFileSync(join(env.prod, "shared.txt"), "base-line\n");
    git(env.prod, "git add conflict.txt shared.txt && git commit -m 'base files'");

    // feat/direct-conflict 基于旧提交改 conflict.txt
    git(env.prod, "git checkout -b feat/direct-conflict HEAD && echo branch-v1 > conflict.txt && git add conflict.txt && git commit -m 'branch conflict'");
    git(env.prod, "git checkout master && echo master-v2 > conflict.txt && git add conflict.txt && git commit -m 'master advance'");

    // feat/good-1 改 shared.txt；feat/sibling-conflict 也改 shared.txt；feat/good-2 改 independent.txt
    git(env.prod, "git checkout -b feat/good-1 master && echo good1 > shared.txt && git add shared.txt && git commit -m 'good 1'");
    git(env.prod, "git checkout -b feat/sibling-conflict master && echo sibling > shared.txt && git add shared.txt && git commit -m 'sibling conflict'");
    git(env.prod, "git checkout -b feat/good-2 master && echo ok > independent.txt && git add independent.txt && git commit -m 'good 2'");
    git(env.prod, "git checkout master");

    const qDirect = env.mkItem("dlv-direct", "feat/direct-conflict");
    env.mkItem("dlv-good1", "feat/good-1");
    const qSibling = env.mkItem("dlv-sibling", "feat/sibling-conflict");
    env.mkItem("dlv-good2", "feat/good-2");

    let verifyCalls = 0;
    const ops: TrainExecOps = {
      ...realTrainExecOps,
      async verifyCurrentDev() {
        verifyCalls++;
        return { ok: true, exitCode: 0 };
      },
      async promoteCurrentDev({ prodDir, devDir }) {
        const sha = Bun.spawnSync(["git", "-C", devDir, "rev-parse", "HEAD"]).stdout.toString().trim();
        git(prodDir, `git merge --ff-only ${sha}`);
        return { ok: true, exitCode: 0 };
      },
    };

    const res = await runReleaseTrainForRepo({ repoRoot: env.prod, devDir: env.dev, dataRoot: env.dataRoot, ops });
    // good-1 + good-2 合在同一班车只验证一次，direct-conflict 和 sibling-conflict 各自隔离失败
    expect(verifyCalls).toBe(1);
    expect(res.succeeded).toEqual(["dlv-good1", "dlv-good2"]);
    expect(res.failed).toEqual(["dlv-direct", "dlv-sibling"]);

    expect(readResult(qDirect.item.resultPath).exitCode).toBe(1);
    expect(readFileSync(qDirect.item.logPath, "utf8")).toContain("conflict.txt");
    expect(readResult(qSibling.item.resultPath).exitCode).toBe(1);
    expect(readFileSync(qSibling.item.logPath, "utf8")).toContain("shared.txt");
    expect(readFileSync(join(env.prod, "shared.txt"), "utf8").trim()).toBe("good1");
    expect(existsSync(join(env.prod, "independent.txt"))).toBe(true);
  });

  test("语义验证失败自动二分（bisect）：坏分支被精准踢出，好分支及此前仅与坏分支冲突的分支全部照常上线", async () => {
    const env = makeTestRepo();
    writeFileSync(join(env.prod, "overlap.txt"), "base\n");
    git(env.prod, "git add overlap.txt && git commit -m 'base overlap'");

    git(env.prod, "git checkout -b feat/good1 master && echo g1 > good1.txt && git add good1.txt && git commit -m 'good1'");
    git(env.prod, "git checkout -b feat/broken master && echo bad > broken.flag && echo from-broken > overlap.txt && git add broken.flag overlap.txt && git commit -m 'broken'");
    git(env.prod, "git checkout -b feat/good2 master && echo g2 > good2.txt && git add good2.txt && git commit -m 'good2'");
    git(env.prod, "git checkout -b feat/rescued master && echo from-rescued > overlap.txt && git add overlap.txt && git commit -m 'rescued'");
    git(env.prod, "git checkout master");

    const qG1 = env.mkItem("dlv-g1", "feat/good1");
    const qBroken = env.mkItem("dlv-broken", "feat/broken");
    const qG2 = env.mkItem("dlv-g2", "feat/good2");
    const qRescued = env.mkItem("dlv-rescued", "feat/rescued");

    const ops: TrainExecOps = {
      ...realTrainExecOps,
      async verifyCurrentDev({ devDir, onLine }) {
        if (existsSync(join(devDir, "broken.flag"))) {
          onLine("   ❌ verify.sh 没过（broken.flag 导致测试失败）");
          return { ok: false, exitCode: 1 };
        }
        return { ok: true, exitCode: 0 };
      },
      async promoteCurrentDev({ prodDir, devDir }) {
        const sha = Bun.spawnSync(["git", "-C", devDir, "rev-parse", "HEAD"]).stdout.toString().trim();
        git(prodDir, `git merge --ff-only ${sha}`);
        return { ok: true, exitCode: 0 };
      },
    };

    const res = await runReleaseTrainForRepo({ repoRoot: env.prod, devDir: env.dev, dataRoot: env.dataRoot, ops });
    expect(res.succeeded.sort()).toEqual(["dlv-g1", "dlv-g2", "dlv-rescued"]);
    expect(res.failed).toEqual(["dlv-broken"]);

    expect(existsSync(join(env.prod, "good1.txt"))).toBe(true);
    expect(existsSync(join(env.prod, "good2.txt"))).toBe(true);
    expect(existsSync(join(env.prod, "broken.flag"))).toBe(false);
    expect(readFileSync(join(env.prod, "overlap.txt"), "utf8").trim()).toBe("from-rescued");
    expect(readResult(qBroken.item.resultPath).exitCode).toBe(1);
    expect(readResult(qG1.item.resultPath).exitCode).toBe(0);
    expect(readResult(qG2.item.resultPath).exitCode).toBe(0);
    expect(readResult(qRescued.item.resultPath).exitCode).toBe(0);
  });

  test("第一班验证期间新入队的 2 个分支自动编入第二班车批量上线，preview 任务绝不被顺带合入 master", async () => {
    const env = makeTestRepo();
    git(env.prod, "git checkout -b feat/p1 master && echo p1 > p1.txt && git add p1.txt && git commit -m 'p1'");
    git(env.prod, "git checkout -b feat/s1 master && echo s1 > s1.txt && git add s1.txt && git commit -m 's1'");
    git(env.prod, "git checkout -b feat/s2 master && echo s2 > s2.txt && git add s2.txt && git commit -m 's2'");
    git(env.prod, "git checkout -b feat/s3 master && echo s3 > s3.txt && git add s3.txt && git commit -m 's3'");
    git(env.prod, "git checkout master");

    const qPreview = env.mkItem("dlv-preview", "feat/p1", "stage");
    const qS1 = env.mkItem("dlv-s1", "feat/s1", "stage-ship");

    let verifyBatches: string[] = [];
    let previewCalls = 0;
    let queuedLater = false;
    const ops: TrainExecOps = {
      ...realTrainExecOps,
      async runPreviewStage({ branch, onLine }) {
        previewCalls++;
        onLine(`   预览地址：http://127.0.0.1:4519 （分支 ${branch}）`);
        return { ok: true, exitCode: 0 };
      },
      async verifyCurrentDev({ refLabel }) {
        verifyBatches.push(refLabel);
        if (!queuedLater) {
          queuedLater = true;
          // 模拟第 1 班发车期间用户又点了 2 个上线卡
          env.mkItem("dlv-s2", "feat/s2", "stage-ship");
          env.mkItem("dlv-s3", "feat/s3", "stage-ship");
        }
        return { ok: true, exitCode: 0 };
      },
      async promoteCurrentDev({ prodDir, devDir }) {
        const sha = Bun.spawnSync(["git", "-C", devDir, "rev-parse", "HEAD"]).stdout.toString().trim();
        git(prodDir, `git merge --ff-only ${sha}`);
        return { ok: true, exitCode: 0 };
      },
    };

    const res = await runReleaseTrainForRepo({ repoRoot: env.prod, devDir: env.dev, dataRoot: env.dataRoot, ops });
    expect(previewCalls).toBe(1);
    expect(verifyBatches).toEqual(["feat/s1", "train(2):feat/s2,feat/s3"]);
    expect(res.succeeded).toEqual(["dlv-preview", "dlv-s1", "dlv-s2", "dlv-s3"]);
    expect(existsSync(join(env.prod, "p1.txt"))).toBe(false);
    expect(existsSync(join(env.prod, "s1.txt"))).toBe(true);
    expect(existsSync(join(env.prod, "s2.txt"))).toBe(true);
    expect(existsSync(join(env.prod, "s3.txt"))).toBe(true);
    expect(readResult(qPreview.item.resultPath).exitCode).toBe(0);
    expect(readResult(qS1.item.resultPath).exitCode).toBe(0);
  });

  test("runDeliveryAction 并发连点 3 张卡入同一个合车队列，单任务收口不误杀共享列车，worker 异常退出可自动恢复且有界收口", async () => {
    const env = makeTestRepo();
    expect(supportsBatchTrain(env.stageScriptPath)).toBe(true);
    const tasks: WorkTask[] = ["t1", "t2", "t3"].map((id) => ({
      id,
      project: "ownward",
      projectDir: env.prod,
      cwd: env.prod,
      branch: `feat/${id}`,
      task: `task ${id}`,
      mode: "agy-bg",
      status: "done",
      startedAt: new Date().toISOString(),
    }));

    const spawnedTrains: string[] = [];
    const cleanedLabels: string[] = [];
    let trainState: "running" | "exited" = "running";

    useDeliveryDepsForTest({
      dataRoot: env.dataRoot,
      detachMode: "launchd",
      task: (id) => tasks.find((x) => x.id === id),
      capability: () => ({ isGit: true, hasStageShip: true, stageScriptPath: env.stageScriptPath }),
      repoStatus: async (id) => ({
        branch: `feat/${id}`,
        dirty: 0,
        ahead: 1,
        behind: 0,
        statusShort: "",
        diffStat: "1 file changed",
        recentLog: "abcdef12 feat",
        isWorktree: true,
        gitOk: true,
        upstream: false,
        pr: null,
      }),
      inspectLaunchdJob: () => (trainState === "running" ? { state: "running" } : { state: "exited", exitCode: 1 }),
      cleanupLaunchdJob: (label) => { cleanedLabels.push(label); },
      spawnTrainWorker: ({ trainLabel }) => {
        spawnedTrains.push(trainLabel);
        return { ok: true };
      },
      recordNotice: () => ({ id: "n", taskId: "", kind: "released", source: "web", text: "", createdAt: "" }) as any,
      notifyFailure: () => {},
      notifyWorkChanged: () => {},
      log: () => {},
    });

    const r1 = await runDeliveryAction({ taskId: "t1", action: "stage-ship", via: "mobile" });
    const r2 = await runDeliveryAction({ taskId: "t2", action: "stage-ship", via: "mobile" });
    const r3 = await runDeliveryAction({ taskId: "t3", action: "stage-ship", via: "mobile" });
    expect(r1.ok && r2.ok && r3.ok).toBe(true);
    if (!r1.ok || !r2.ok || !r3.ok) throw new Error("unexpected");

    const expectedTrain = trainLabelForRepo(env.prod);
    expect(r1.job.trainLabel).toBe(expectedTrain);
    expect(r2.job.trainLabel).toBe(expectedTrain);
    expect(r3.job.trainLabel).toBe(expectedTrain);
    expect(r1.job.launchdLabel).toBeUndefined();
    expect(r2.job.summary).toContain("第 2 位");
    expect(r3.job.summary).toContain("第 3 位");
    expect(listReleaseQueue({ repoRoot: env.prod, dataRoot: env.dataRoot, activeOnly: true })).toHaveLength(3);

    // 校验 receipt 投影排队位次
    const rec2 = buildDeliveryReceipt(r2.job, { liveInspect: true });
    expect(rec2.status).toBe("running");
    expect(rec2.phase).toContain("第 2 位");

    // 模拟 t1 先因冲突失败落盘结果文件：收口 t1 时绝对不得卸载共享列车 label！
    writeFileSync(r1.job.resultPath!, JSON.stringify({ jobId: r1.job.id, exitCode: 1, endedAt: new Date().toISOString() }));
    expect(reconcileDeliveryJobs(env.dataRoot)).toBe(1);
    expect(cleanedLabels).toEqual([]);
    expect(listDeliveryJobs({ taskId: "t1", dataRoot: env.dataRoot })[0]?.status).toBe("failed");
    expect(listDeliveryJobs({ taskId: "t2", dataRoot: env.dataRoot })[0]?.status).toBe("running");

    // 模拟 train worker 异常退出：前 MAX_TRAIN_RECOVERY_ATTEMPTS 次自动重拉起，超限后按失败收口（绝不永久卡死）
    trainState = "exited";
    const beforeSpawns = spawnedTrains.length;
    for (let i = 0; i < MAX_TRAIN_RECOVERY_ATTEMPTS; i++) {
      expect(reconcileDeliveryJobs(env.dataRoot, { startup: true })).toBe(0);
    }
    expect(spawnedTrains.length).toBe(beforeSpawns + MAX_TRAIN_RECOVERY_ATTEMPTS);
    expect(reconcileDeliveryJobs(env.dataRoot, { startup: true })).toBe(2);
    expect(listDeliveryJobs({ taskId: "t2", dataRoot: env.dataRoot })[0]?.status).toBe("failed");
    expect(listDeliveryJobs({ taskId: "t3", dataRoot: env.dataRoot })[0]?.status).toBe("failed");
  });
});

describe("stage.sh 解耦升级、可重入锁与 install.sh 按需跳过 Runner/macOS", () => {
  const repoRoot = join(import.meta.dir, "..");
  const stageSh = join(repoRoot, "scripts", "stage.sh");

  test("acquire_stage_lock 支持父合车器 OWNWARD_STAGE_LOCK_OWNER_PID 可重入且退出时不误删父锁", () => {
    const env = makeTestRepo();
    const lockDir = join(env.dev, "data", "staging", ".stage.lock");
    const init = Bun.spawnSync(["bash", "-c", `. "${stageSh}" && ensure_dev`], {
      cwd: env.prod,
      env: { ...process.env, OWNWARD_STAGE_PROD_ROOT: env.prod, OWNWARD_STAGE_DEV_ROOT: env.dev },
    });
    expect(init.exitCode).toBe(0);

    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, action: "train:ship:3" }));

    // 携带正确父 PID：可重入并退 0，退出后父锁完好无损
    const reentrant = Bun.spawnSync(["bash", "-c", `. "${stageSh}" && acquire_stage_lock "verify-dev" 1`], {
      cwd: env.prod,
      env: {
        ...process.env,
        OWNWARD_STAGE_PROD_ROOT: env.prod,
        OWNWARD_STAGE_DEV_ROOT: env.dev,
        OWNWARD_STAGE_LOCK_OWNER_PID: String(process.pid),
      },
    });
    expect(reentrant.exitCode, reentrant.stderr.toString()).toBe(0);
    expect(existsSync(join(lockDir, "owner.json"))).toBe(true);

    // 不带父 PID：依旧被阻塞返回 75
    const blocked = Bun.spawnSync(["bash", "-c", `. "${stageSh}" && acquire_stage_lock "up:other" 1`], {
      cwd: env.prod,
      env: { ...process.env, OWNWARD_STAGE_PROD_ROOT: env.prod, OWNWARD_STAGE_DEV_ROOT: env.dev },
    });
    expect(blocked.exitCode).toBe(75);
  });

  test("schedule_deferred_install 单例合并不 bootout 运行中任务，且 reconciler 成功后一次性回写全部并车日志 INSTALL_EXIT 0", () => {
    const env = makeTestRepo();
    writeFileSync(join(env.prod, "c1.txt"), "1\n");
    git(env.prod, "git add c1.txt && git commit -m 'c1'");
    const c1 = Bun.spawnSync(["git", "-C", env.prod, "rev-parse", "HEAD"]).stdout.toString().trim();
    writeFileSync(join(env.prod, "c2.txt"), "2\n");
    git(env.prod, "git add c2.txt && git commit -m 'c2'");
    const c2 = Bun.spawnSync(["git", "-C", env.prod, "rev-parse", "HEAD"]).stdout.toString().trim();

    // 在 temp prod 中放置最小化 mock install.sh & src/runner/health.ts & build-identity.ts
    writeFileSync(join(env.prod, "install.sh"), "#!/bin/bash\necho 'mock install ok'\nexit 0\n", { mode: 0o755 });
    mkdirSync(join(env.prod, "src", "runner"), { recursive: true });
    writeFileSync(join(env.prod, "src", "runner", "build-identity.ts"), `console.log("${"a".repeat(64)}");\n`);
    writeFileSync(join(env.prod, "src", "runner", "health.ts"), `console.log(JSON.stringify({ ok: true, pid: 1, draining: false, activeRuns: [], buildIdentity: "${"a".repeat(64)}" }));\n`);

    const mockBin = join(env.root, "mock-bin");
    mkdirSync(mockBin, { recursive: true });
    const launchLog = join(env.root, "launchctl.log");
    // mock launchctl：首次未运行（print 非 0），bootstrap 后标记为 running
    const runningFlag = join(env.root, "promote-running");
    writeFileSync(
      join(mockBin, "launchctl"),
      `#!/bin/bash
echo "$*" >> "${launchLog}"
if [ "$1" = "print" ]; then
  if [ -f "${runningFlag}" ]; then echo "state = running"; echo "pid = 99999"; exit 0; fi
  exit 113
fi
if [ "$1" = "bootstrap" ]; then touch "${runningFlag}"; exit 0; fi
exit 0
`,
      { mode: 0o755 },
    );

    const log1 = join(env.dev, "data", "staging", "install-1.log");
    const log2 = join(env.dev, "data", "staging", "install-2.log");
    const run1 = Bun.spawnSync(["bash", "-c", `
      export PATH="${mockBin}:$PATH"
      OWNWARD_STAGE_PROD_ROOT="${env.prod}" OWNWARD_STAGE_DEV_ROOT="${env.dev}" source "${stageSh}"
      mkdir -p "$STATE"
      schedule_deferred_install "" 1 "${log1}" "${c1}"
      schedule_deferred_install "" 1 "${log2}" "${c2}"
    `], { cwd: env.prod });
    expect(run1.exitCode, run1.stderr.toString()).toBe(0);

    // 第二次调用发现生效器已在运行，不得第二次 bootout 或 bootstrap
    const calls = readFileSync(launchLog, "utf8").trim().split("\n");
    expect(calls.filter((l) => l.startsWith("bootstrap "))).toHaveLength(1);
    expect(calls.filter((l) => l.startsWith("bootout "))).toHaveLength(1);

    const rollout = JSON.parse(readFileSync(join(env.dev, "data", "staging", "rollout.json"), "utf8"));
    expect(rollout.desiredCommit).toBe(c2);
    expect(rollout.pendingLogs.map((x: any) => x.log)).toEqual([log1, log2]);

    // 实际运行生成的 deferred-promote.sh（mock launchctl + mock install.sh）：
    // 应免等空闲直接跑完，且 log1 与 log2 都写上 INSTALL_EXIT 0！
    // 延迟脚本会重新设置 PATH，须用 shell 函数拦住最后一次 bootout，避免碰到本机 launchd。
    const execReconciler = Bun.spawnSync(["bash", "-c", 'launchctl() { "$MOCK_LAUNCHCTL" "$@"; }; source "$1"',
      "_", join(env.dev, "data", "staging", "deferred-promote.sh")], {
      cwd: env.prod,
      env: { ...process.env, MOCK_LAUNCHCTL: join(mockBin, "launchctl") },
    });
    expect(execReconciler.exitCode, execReconciler.stderr.toString()).toBe(0);
    expect(readFileSync(launchLog, "utf8").split("\n").filter(l => l.startsWith("bootout "))).toHaveLength(2);
    expect(readFileSync(log1, "utf8")).toContain("INSTALL_EXIT 0");
    expect(readFileSync(log2, "utf8")).toContain("INSTALL_EXIT 0");

    // 校验 session-receipts.ts 对 log1（被并车生效的旧提交）能准确判成 deployed=true
    const fakeJobLog = join(env.root, "job1.log");
    writeFileSync(fakeJobLog, `== 1/3 合入生产 master 并 push\n   ✅ master @ ${c1.slice(0, 8)} c1\n   ✅ 已推送 origin/master\n   ✅ 已移交独立 launchd 任务 ai.ownward.staging.promote\n   · 升级日志：${log1}\n`);
    const inspected = inspectDeliveryLog(fakeJobLog, { action: "stage-ship", status: "succeeded" });
    expect(inspected.deferredState).toBe("succeeded");
    expect(inspected.deployed).toBe(true);
    expect(inspected.waitingIdle).toBeUndefined();
  });

  test("install.sh 当 Runner 指纹未变且健康时跳过 install-runner.sh（即使有活跃 run），且 macOS 源码未变时跳过重编", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-top-install-"));
    roots.push(root);
    const home = join(root, "home");
    const bin = join(root, "bin");
    const dataRoot = join(root, "data");
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    mkdirSync(join(home, "Applications", "Ownward.app"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(root, "launchd"), { recursive: true });
    mkdirSync(join(root, "src", "runner"), { recursive: true });
    mkdirSync(join(root, "scripts"), { recursive: true });
    mkdirSync(join(root, "clients", "macos"), { recursive: true });
    mkdirSync(dataRoot, { recursive: true });

    writeFileSync(join(root, "install.sh"), readFileSync(join(repoRoot, "install.sh")));
    chmodSync(join(root, "install.sh"), 0o755);
    writeFileSync(join(root, "launchd", "lib-msg.sh"), readFileSync(join(repoRoot, "launchd", "lib-msg.sh")));
    writeFileSync(join(root, "config.json"), JSON.stringify({ owner: { name: "Test" }, vault: { root: join(root, "vault") } }));
    writeFileSync(join(root, "prompts-stub"), "");
    mkdirSync(join(root, "prompts"), { recursive: true });
    writeFileSync(join(root, "prompts", "owner.md"), "# owner\n");
    writeFileSync(join(root, "scripts", "config-bootstrap.ts"), "process.exit(0);\n");
    writeFileSync(join(root, "src", "util.ts"), "export const cfg = { dashboard: { port: 4517 }, providers: {} };\n");

    const runnerHash = "1".repeat(64);
    const daemonHash = "2".repeat(64);
    const macosHash = "3".repeat(64);
    writeFileSync(join(dataRoot, "macos-app.build-identity"), `${macosHash}\n`);

    const runnerInstallMarker = join(root, "runner-installed");
    const daemonInstallMarker = join(root, "daemon-installed");
    const macosBuildMarker = join(root, "macos-built");
    writeFileSync(join(root, "launchd", "install-runner.sh"), `#!/bin/bash\ntouch "${runnerInstallMarker}"\n`, { mode: 0o755 });
    writeFileSync(join(root, "launchd", "install.sh"), `#!/bin/bash\necho "$OWNWARD_BUILD_IDENTITY:$OWNWARD_RUNNER_BUILD_IDENTITY" > "${daemonInstallMarker}"\n`, { mode: 0o755 });
    writeFileSync(join(root, "clients", "macos", "build.sh"), `#!/bin/bash\ntouch "${macosBuildMarker}"\n`, { mode: 0o755 });

    // 写入与当前目录/数据根匹配的现有 Runner plist
    const realRoot = Bun.spawnSync(["bash", "-c", `cd "${root}" && pwd -P`]).stdout.toString().trim();
    const realData = join(realRoot, "data");
    const runnerPlist = join(home, "Library", "LaunchAgents", "ai.ownward.v4.runner.plist");
    writeFileSync(runnerPlist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>ai.ownward.v4.runner</string>
  <key>WorkingDirectory</key><string>${realRoot}</string>
  <key>EnvironmentVariables</key><dict>
    <key>OWNWARD_SOURCE_ROOT</key><string>${realRoot}</string>
    <key>OWNWARD_DATA_ROOT</key><string>${realData}</string>
    <key>OWNWARD_CONFIG_ROOT</key><string>${realRoot}</string>
    <key>OWNWARD_RUNNER_BUILD_IDENTITY</key><string>${runnerHash}</string>
  </dict>
</dict></plist>`);

    // mock bun：拦截 build-identity.ts / health.ts / bun install / build:web
    writeFileSync(join(bin, "bun"), `#!/bin/bash
if [ "$1" = "install" ] || [ "$1" = "run" ]; then exit 0; fi
if [ "$1" = "scripts/config-bootstrap.ts" ]; then exit 0; fi
if [ "$1" = "src/runner/build-identity.ts" ]; then
  if [ "$2" = "--daemon" ]; then echo "${daemonHash}"; exit 0; fi
  if [ "$2" = "--macos" ]; then echo "${macosHash}"; exit 0; fi
  echo "${runnerHash}"; exit 0
fi
if [ "$1" = "src/runner/health.ts" ]; then
  if [ "\${MOCK_RUNNER_CHANGED:-0}" = 1 ]; then exit 1; fi
  # 模拟线上正有 2 个活跃长任务在跑，但构建指纹一致！
  echo '{"ok":true,"pid":4321,"draining":false,"activeRuns":["run-1","run-2"],"buildIdentity":"${runnerHash}"}'
  exit 0
fi
exec "${process.execPath}" "$@"
`, { mode: 0o755 });

    // 1) Runner 未变化 + macOS 未变化：即使有 2 个活跃 run，install-runner.sh 与 macos/build.sh 都应被跳过！
    const baseEnv: Record<string, string> = {
      ...process.env as Record<string, string>,
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      OWNWARD_BUN: join(bin, "bun"),
      OWNWARD_DATA_ROOT: realData,
      OWNWARD_CONFIG_ROOT: realRoot,
      OWNWARD_LANG: "zh",
    };
    delete baseEnv.SSH_CONNECTION;
    delete baseEnv.SSH_TTY;
    delete baseEnv.OWNWARD_V4_OVERLAY;
    delete baseEnv.OWNWARD_CONFIG_OVERLAY;
    delete baseEnv.OWNWARD_BUILD_IDENTITY;
    delete baseEnv.OWNWARD_RUNNER_BUILD_IDENTITY;

    const rSkip = Bun.spawnSync(["bash", "install.sh"], { cwd: realRoot, env: baseEnv, stdout: "pipe", stderr: "pipe" });
    const outSkip = Buffer.from(rSkip.stdout).toString("utf8") + Buffer.from(rSkip.stderr).toString("utf8");
    expect(rSkip.exitCode, outSkip).toBe(0);
    expect(existsSync(runnerInstallMarker)).toBe(false);
    expect(existsSync(macosBuildMarker)).toBe(false);
    expect(readFileSync(daemonInstallMarker, "utf8").trim()).toBe(`${daemonHash}:${runnerHash}`);
    expect(outSkip).toContain("跳过 Runner 重启");

    // 2) Runner 指纹变化（health --expected-build 失败）：必须调用 install-runner.sh！
    const rUpgrade = Bun.spawnSync(["bash", "install.sh"], {
      cwd: realRoot,
      env: { ...baseEnv, MOCK_RUNNER_CHANGED: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const outUp = Buffer.from(rUpgrade.stdout).toString("utf8") + Buffer.from(rUpgrade.stderr).toString("utf8");
    expect(rUpgrade.exitCode, outUp).toBe(0);
    expect(existsSync(runnerInstallMarker)).toBe(true);
  });

  test("第一层自动合流：多分支并行在 web/public/i18n-en.js 末尾追加不同词条时自动无损合并进同一班车，同名键冲突仍写入结构化 conflict 交由第二层", async () => {
    const env = makeTestRepo();
    mkdirSync(join(env.prod, "web", "public"), { recursive: true });
    writeFileSync(
      join(env.prod, "web", "public", "i18n-en.js"),
      `"use strict";\nwindow.I18N_EN = {\n/* ── ① 前端 ── */\n"首页":"Home",\n"设置":"Settings",\n};\n`,
    );
    git(env.prod, "git add web/public/i18n-en.js && git commit -m 'add i18n'");

    // 分支 1：末尾追加 远程
    git(env.prod, "git checkout -b feat/i18n-remote master");
    writeFileSync(
      join(env.prod, "web", "public", "i18n-en.js"),
      `"use strict";\nwindow.I18N_EN = {\n/* ── ① 前端 ── */\n"首页":"Home",\n"设置":"Settings",\n"远程":"Remote",\n};\n`,
    );
    git(env.prod, "git add web/public/i18n-en.js && git commit -m 'add remote i18n'");

    // 分支 2：同样基于旧 master 末尾追加 资料库（传统 git merge 必然冲突！）
    git(env.prod, "git checkout -b feat/i18n-library master");
    writeFileSync(
      join(env.prod, "web", "public", "i18n-en.js"),
      `"use strict";\nwindow.I18N_EN = {\n/* ── ① 前端 ── */\n"首页":"Home",\n"设置":"Settings",\n"资料库":"Library",\n};\n`,
    );
    git(env.prod, "git add web/public/i18n-en.js && git commit -m 'add library i18n'");

    // 分支 3：与最新 master 改同一个键 "设置" 为不同译文（真语义冲突，严禁瞎猜）
    git(env.prod, "git checkout -b feat/i18n-samekey master");
    writeFileSync(
      join(env.prod, "web", "public", "i18n-en.js"),
      `"use strict";\nwindow.I18N_EN = {\n/* ── ① 前端 ── */\n"首页":"Home",\n"设置":"Config",\n};\n`,
    );
    git(env.prod, "git add web/public/i18n-en.js && git commit -m 'rename settings conflict'");

    // master 也改了 "设置" 为 Preferences，并末尾追加 "主干"
    git(env.prod, "git checkout master");
    writeFileSync(
      join(env.prod, "web", "public", "i18n-en.js"),
      `"use strict";\nwindow.I18N_EN = {\n/* ── ① 前端 ── */\n"首页":"Home",\n"设置":"Preferences",\n"主干":"Main",\n};\n`,
    );
    git(env.prod, "git add web/public/i18n-en.js && git commit -m 'master i18n advance'");

    const q1 = env.mkItem("dlv-i18n-1", "feat/i18n-remote");
    env.mkItem("dlv-i18n-2", "feat/i18n-library");
    const q3 = env.mkItem("dlv-i18n-3", "feat/i18n-samekey");

    let verifyCalls = 0;
    const ops: TrainExecOps = {
      ...realTrainExecOps,
      async verifyCurrentDev() {
        verifyCalls++;
        return { ok: true, exitCode: 0 };
      },
      async promoteCurrentDev({ prodDir, devDir }) {
        const sha = Bun.spawnSync(["git", "-C", devDir, "rev-parse", "HEAD"]).stdout.toString().trim();
        git(prodDir, `git merge --ff-only ${sha}`);
        return { ok: true, exitCode: 0 };
      },
    };

    const res = await runReleaseTrainForRepo({ repoRoot: env.prod, devDir: env.dev, dataRoot: env.dataRoot, ops });
    expect(verifyCalls).toBe(1);
    expect(res.succeeded).toEqual(["dlv-i18n-1", "dlv-i18n-2"]);
    expect(res.failed).toEqual(["dlv-i18n-3"]);

    // 1 与 2 均无损合入 master 且两个新词条都在
    const win: { I18N_EN?: Record<string, string> } = {};
    new Function("window", readFileSync(join(env.prod, "web", "public", "i18n-en.js"), "utf8"))(win);
    expect(win.I18N_EN).toEqual({
      "首页": "Home",
      "设置": "Preferences",
      "主干": "Main",
      "远程": "Remote",
      "资料库": "Library",
    });
    expect(readFileSync(q1.item.logPath, "utf8")).toContain("已无损自动解决结构化冲突");

    // 3 保留了结构化 conflict 元数据供第二层自动解决
    const r3 = readResult(q3.item.resultPath);
    expect(r3.exitCode).toBe(1);
    expect(r3.conflict).toMatchObject({
      branch: "feat/i18n-samekey",
      files: ["web/public/i18n-en.js"],
    });
  });

  test("第二层自动解冲突闭环：代码冲突自动交回原任务会话 merge master、保持 running 回执、完成后自动重入发布列车上线且有界防死循环", async () => {
    const env = makeTestRepo();
    writeFileSync(join(env.prod, "src-file.ts"), "export const v = 'base';\n");
    git(env.prod, "git add src-file.ts && git commit -m 'base ts'");

    // 用独立 worktree 模拟真实任务目录
    const taskWt = join(env.root, "wt-task-c");
    git(env.prod, `git worktree add -b feat/code-conflict "${taskWt}" master`);
    writeFileSync(join(taskWt, "src-file.ts"), "export const v = 'branch';\n");
    git(taskWt, "git add src-file.ts && git commit -m 'branch change'");

    // master 前进并制造真实代码冲突
    writeFileSync(join(env.prod, "src-file.ts"), "export const v = 'master';\n");
    git(env.prod, "git add src-file.ts && git commit -m 'master change'");

    const task: WorkTask = {
      id: "t-conflict",
      roleId: "owner-internal",
      project: "internal",
      projectDir: taskWt,
      cwd: taskWt,
      branch: "feat/code-conflict",
      mode: "claude-bg",
      task: "代码冲突自动解",
      status: "done",
      startedAt: new Date().toISOString(),
    };

    const sentPrompts: Array<{ taskId: string; prompt: string; mutationId: string }> = [];
    let turnState: "running" | "completed" | "failed" = "running";
    let trainSpawnCount = 0;

    useDeliveryDepsForTest({
      dataRoot: env.dataRoot,
      detachMode: "launchd",
      task: (id) => (id === task.id ? task : undefined),
      repoStatus: async () => ({
        gitOk: true,
        branch: "feat/code-conflict",
        dirty: 0,
        recentLog: "1111111 branch change",
      } as any),
      capability: () => ({ isGit: true, hasStageShip: true, stageScriptPath: env.stageScriptPath }),
      inspectLaunchdJob: () => ({ state: "exited", exitCode: 0 }),
      cleanupLaunchdJob: () => {},
      spawnTrainWorker: () => { trainSpawnCount++; return { ok: true }; },
      sendConflictResolveTurn: async ({ taskId, prompt, mutationId }) => {
        sentPrompts.push({ taskId, prompt, mutationId });
        return { ok: true, commandId: `cmd-resolve-${sentPrompts.length}` };
      },
      inspectConflictTurn: (_taskId, commandId) => ({ state: turnState, commandId }),
      openAction: (() => ({})) as any,
      recordNotice: (() => {}) as any,
      notifyFailure: () => {},
      notifyWorkChanged: () => {},
      log: () => {},
    });

    const ops: TrainExecOps = {
      ...realTrainExecOps,
      async verifyCurrentDev() { return { ok: true, exitCode: 0 }; },
      async promoteCurrentDev({ prodDir, devDir }) {
        const sha = Bun.spawnSync(["git", "-C", devDir, "rev-parse", "HEAD"]).stdout.toString().trim();
        git(prodDir, `git merge --ff-only ${sha}`);
        return { ok: true, exitCode: 0 };
      },
    };

    // 1) 用户点击「预发布并上线」，入队并跑第一班发布列车 → 命中 src-file.ts 代码冲突并写出 conflict 元数据
    const started = await runDeliveryAction({ taskId: task.id, action: "stage-ship", via: "web" });
    expect(started.ok).toBe(true);
    expect(trainSpawnCount).toBe(1);
    const jobId = started.ok ? started.job.id : "";

    const r1 = await runReleaseTrainForRepo({ repoRoot: env.prod, devDir: env.dev, dataRoot: env.dataRoot, ops });
    expect(r1.failed).toEqual([jobId]);

    // liveInspect 在巡检接管前也应保持 running 态（不先闪红失败）
    const jobBeforeReconcile = listDeliveryJobs({ dataRoot: env.dataRoot }).find((j) => j.id === jobId)!;
    const liveReceipt = buildDeliveryReceipt(jobBeforeReconcile, { liveInspect: true });
    expect(liveReceipt.status).toBe("running");
    expect(liveReceipt.phase).toContain("冲突");

    // 2) reconcileDeliveryJobs 检测到 conflict → 自动转交原任务会话（第 1/2 次），job 保持 running 且回执显示自动解决阶段
    expect(reconcileDeliveryJobs(env.dataRoot)).toBe(0);
    await Bun.sleep(20);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]!.prompt).toContain("src-file.ts");
    expect(sentPrompts[0]!.prompt).toContain("git merge --no-edit master");
    const resolvingJob = listDeliveryJobs({ dataRoot: env.dataRoot }).find((j) => j.id === jobId)!;
    expect(resolvingJob.status).toBe("running");
    expect(resolvingJob.conflictResolveAttempts).toBe(1);
    expect(resolvingJob.conflictResolve?.commandId).toBe("cmd-resolve-1");
    const resolvingReceipt = buildDeliveryReceipt(resolvingJob, { liveInspect: true });
    expect(resolvingReceipt.status).toBe("running");
    expect(resolvingReceipt.phase).toContain("冲突自动解决中（第 1/2 次");

    // 3) 模拟原任务 Agent 在 worktree 里完成 merge master 解决冲突并提交，随后 turn 变为 completed
    Bun.spawnSync(["git", "-C", taskWt, "merge", "--no-edit", "master"], { stdout: "ignore", stderr: "ignore" });
    writeFileSync(join(taskWt, "src-file.ts"), "export const v = 'master+branch';\n");
    git(taskWt, "git add src-file.ts && git commit -m 'resolve conflict with master'");
    turnState = "completed";

    // 4) reconcileDeliveryJobs 校验通过 → 清除 conflictResolve、自动重新入队并拉起发布列车
    expect(reconcileDeliveryJobs(env.dataRoot)).toBe(0);
    expect(trainSpawnCount).toBe(2);
    const requeuedJob = listDeliveryJobs({ dataRoot: env.dataRoot }).find((j) => j.id === jobId)!;
    expect(requeuedJob.status).toBe("running");
    expect(requeuedJob.conflictResolve).toBeUndefined();
    expect(listReleaseQueue({ repoRoot: env.prod, dataRoot: env.dataRoot, activeOnly: true }).map((x) => x.jobId)).toEqual([jobId]);

    // 5) 发布列车第二班合流验证并上线 master 成功！
    const r2 = await runReleaseTrainForRepo({ repoRoot: env.prod, devDir: env.dev, dataRoot: env.dataRoot, ops });
    expect(r2.succeeded).toEqual([jobId]);
    expect(reconcileDeliveryJobs(env.dataRoot)).toBe(1);
    const doneJob = listDeliveryJobs({ dataRoot: env.dataRoot }).find((j) => j.id === jobId)!;
    expect(doneJob.status).toBe("succeeded");
    expect(readFileSync(join(env.prod, "src-file.ts"), "utf8").trim()).toBe("export const v = 'master+branch';");
    expect(buildDeliveryReceipt(doneJob).status).toBe("shipped");
  });

  test("第二层安全护栏：工作区脏时拒绝自动解决；达到最大次数上限或 Agent 未真正合入 master 时安全收口为失败", async () => {
    const env = makeTestRepo();
    writeFileSync(join(env.prod, "guard.ts"), "export const g = 0;\n");
    git(env.prod, "git add guard.ts && git commit -m 'base guard'");

    const wtDirty = join(env.root, "wt-dirty");
    git(env.prod, `git worktree add -b feat/dirty-guard "${wtDirty}" master`);
    writeFileSync(join(wtDirty, "guard.ts"), "export const g = 1;\n");
    git(wtDirty, "git add guard.ts && git commit -m 'branch guard'");

    const wtNoMerge = join(env.root, "wt-nomerge");
    git(env.prod, `git worktree add -b feat/nomerge-guard "${wtNoMerge}" master`);
    writeFileSync(join(wtNoMerge, "guard.ts"), "export const g = 2;\n");
    git(wtNoMerge, "git add guard.ts && git commit -m 'branch nomerge'");

    writeFileSync(join(env.prod, "guard.ts"), "export const g = 99;\n");
    git(env.prod, "git add guard.ts && git commit -m 'master guard'");

    const tasks = new Map<string, WorkTask>([
      ["t-dirty", { id: "t-dirty", roleId: "r", project: "p", projectDir: wtDirty, cwd: wtDirty, branch: "feat/dirty-guard", mode: "claude-bg", task: "dirty", status: "done", startedAt: new Date().toISOString() }],
      ["t-nomerge", { id: "t-nomerge", roleId: "r", project: "p", projectDir: wtNoMerge, cwd: wtNoMerge, branch: "feat/nomerge-guard", mode: "claude-bg", task: "nomerge", status: "done", startedAt: new Date().toISOString() }],
    ]);

    let sentCount = 0;
    let turnState: "running" | "completed" = "running";
    useDeliveryDepsForTest({
      dataRoot: env.dataRoot,
      detachMode: "launchd",
      task: (id) => tasks.get(id),
      repoStatus: async (id) => ({ gitOk: true, branch: tasks.get(id)!.branch!, dirty: 0, recentLog: "aaaaaaa commit" } as any),
      capability: () => ({ isGit: true, hasStageShip: true, stageScriptPath: env.stageScriptPath }),
      inspectLaunchdJob: () => ({ state: "exited", exitCode: 0 }),
      cleanupLaunchdJob: () => {},
      spawnTrainWorker: () => ({ ok: true }),
      sendConflictResolveTurn: async () => { sentCount++; return { ok: true, commandId: `cmd-${sentCount}` }; },
      inspectConflictTurn: (_id, cmd) => ({ state: turnState, commandId: cmd }),
      openAction: (() => ({})) as any,
      recordNotice: (() => {}) as any,
      notifyFailure: () => {},
      notifyWorkChanged: () => {},
      log: () => {},
    });

    const ops: TrainExecOps = {
      ...realTrainExecOps,
      async verifyCurrentDev() { return { ok: true, exitCode: 0 }; },
      async promoteCurrentDev() { return { ok: true, exitCode: 0 }; },
    };

    // Case A：工作区存在未提交改动时，绝不自动唤醒 Agent，直接安全收口失败
    const d1 = await runDeliveryAction({ taskId: "t-dirty", action: "stage-ship", via: "web" });
    expect(d1.ok).toBe(true);
    await runReleaseTrainForRepo({ repoRoot: env.prod, devDir: env.dev, dataRoot: env.dataRoot, ops });
    writeFileSync(join(wtDirty, "uncommitted.txt"), "wip\n");
    expect(reconcileDeliveryJobs(env.dataRoot)).toBe(1);
    expect(sentCount).toBe(0);
    const failedDirty = listDeliveryJobs({ dataRoot: env.dataRoot }).find((j) => j.taskId === "t-dirty")!;
    expect(failedDirty.status).toBe("failed");
    expect(readFileSync(failedDirty.logPath!, "utf8")).toContain("未提交改动");

    // Case B：Agent 完成了轮次但没有真正合入 masterSha → 校验拦截，安全失败而非瞎重排死循环
    const d2 = await runDeliveryAction({ taskId: "t-nomerge", action: "stage-ship", via: "web" });
    expect(d2.ok).toBe(true);
    await runReleaseTrainForRepo({ repoRoot: env.prod, devDir: env.dev, dataRoot: env.dataRoot, ops });
    expect(reconcileDeliveryJobs(env.dataRoot)).toBe(0);
    await Bun.sleep(20);
    expect(sentCount).toBe(1);
    expect(MAX_CONFLICT_RESOLVE_ATTEMPTS).toBe(2);
    turnState = "completed";
    expect(reconcileDeliveryJobs(env.dataRoot)).toBe(1);
    const failedNoMerge = listDeliveryJobs({ dataRoot: env.dataRoot }).find((j) => j.taskId === "t-nomerge")!;
    expect(failedNoMerge.status).toBe("failed");
    expect(failedNoMerge.summary).toContain("尚未合入最新 master");

    // Case C：连续 2 次冲突自动解决后第 3 次仍冲突 → 触达 MAX_CONFLICT_RESOLVE_ATTEMPTS 上限，不再第 3 次唤醒 Agent，安全收口失败
    const wtCap = join(env.root, "wt-cap");
    git(env.prod, `git worktree add -b feat/cap-guard "${wtCap}" master`);
    writeFileSync(join(wtCap, "guard.ts"), "export const g = 10;\n");
    git(wtCap, "git add guard.ts && git commit -m 'cap branch'");
    tasks.set("t-cap", { id: "t-cap", roleId: "r", project: "p", projectDir: wtCap, cwd: wtCap, branch: "feat/cap-guard", mode: "claude-bg", task: "cap", status: "done", startedAt: new Date().toISOString() });
    const d3 = await runDeliveryAction({ taskId: "t-cap", action: "stage-ship", via: "web" });
    expect(d3.ok).toBe(true);
    const capJobId = d3.ok ? d3.job.id : "";
    const sentBeforeCap = sentCount;

    for (let round = 1; round <= MAX_CONFLICT_RESOLVE_ATTEMPTS; round++) {
      writeFileSync(join(env.prod, "guard.ts"), `export const g = ${100 + round};\n`);
      git(env.prod, `git add guard.ts && git commit -m 'master advance ${round}'`);
      await runReleaseTrainForRepo({ repoRoot: env.prod, devDir: env.dev, dataRoot: env.dataRoot, ops });
      turnState = "running";
      expect(reconcileDeliveryJobs(env.dataRoot)).toBe(0);
      await Bun.sleep(20);
      expect(sentCount).toBe(sentBeforeCap + round);
      Bun.spawnSync(["git", "-C", wtCap, "merge", "--no-edit", "master"], { stdout: "ignore", stderr: "ignore" });
      writeFileSync(join(wtCap, "guard.ts"), `export const g = ${200 + round};\n`);
      git(wtCap, `git add guard.ts && git commit -m 'resolve round ${round}'`);
      turnState = "completed";
      expect(reconcileDeliveryJobs(env.dataRoot)).toBe(0);
    }

    // 第 3 次冲突：应直接安全失败，不再触发第 3 次唤醒
    writeFileSync(join(env.prod, "guard.ts"), "export const g = 999;\n");
    git(env.prod, "git add guard.ts && git commit -m 'master advance 3'");
    await runReleaseTrainForRepo({ repoRoot: env.prod, devDir: env.dev, dataRoot: env.dataRoot, ops });
    expect(reconcileDeliveryJobs(env.dataRoot)).toBe(1);
    expect(sentCount).toBe(sentBeforeCap + MAX_CONFLICT_RESOLVE_ATTEMPTS);
    const failedCap = listDeliveryJobs({ dataRoot: env.dataRoot }).find((j) => j.id === capJobId)!;
    expect(failedCap.status).toBe("failed");
    expect(failedCap.conflictResolveAttempts).toBe(MAX_CONFLICT_RESOLVE_ATTEMPTS);
  });
});
