import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realTrainExecOps } from "../release-train.ts";
import { candidateCurrent, releaseStatus, startPreview, startPromote, type Candidate, type ReleaseTarget } from "./release.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const stage = join(import.meta.dir, "../../scripts/stage.sh");
const skipWin = process.platform === "win32";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "workflow-release-")));
  dirs.push(root);
  const repoDir = join(root, "prod"), worktreeDir = join(root, "feat"), dev = join(root, "dev");
  const job = (id: string) => join(root, "workflows", "release", id);
  const passed = join(dev, "data", "staging", "passed.json");
  const branch = "ownward/feat";
  const env = { ...process.env, OWNWARD_STAGE_PROD_ROOT: repoDir, OWNWARD_STAGE_DEV_ROOT: dev, OWNWARD_BUN: process.execPath,
    GIT_AUTHOR_NAME:"Test", GIT_AUTHOR_EMAIL:"test@example.com", GIT_COMMITTER_NAME:"Test", GIT_COMMITTER_EMAIL:"test@example.com" };
  const run = (args: string[], fail = false) => {
    const r = Bun.spawnSync(args, { cwd: root, env });
    expect(r.exitCode === 0, r.stderr.toString() + r.stdout.toString()).toBe(!fail);
    return (r.stdout.toString() + r.stderr.toString()).trim();
  };
  const git = (cwd: string, ...args: string[]) => run(["git", "-C", cwd, ...args]);
  mkdirSync(join(repoDir, "scripts"), { recursive: true });
  // 真实子进程测试只允许进入失败的 verify.sh，其他测试把 verify 和 install 替换成记录调用的桩。
  writeFileSync(join(repoDir, "verify.sh"), "#!/bin/bash\nexit 3\n", { mode: 0o755 });
  writeFileSync(join(repoDir, "scripts/stage.sh"), "# workflow_promote() {");
  writeFileSync(join(repoDir, "scripts/pre-push"), "exit 0");
  for (const name of ["scripts/stage-smoke.ts", "scripts/stage-config.ts"]) writeFileSync(join(repoDir, name), "exit 1");
  writeFileSync(join(repoDir, "install.sh"), '[ "$MOCK_INSTALL" = 1 ] || exit 1\necho test-upgrade; exit 0\n');
  const runner = join(repoDir, "src", "runner");
  mkdirSync(runner, { recursive: true });
  writeFileSync(join(runner, "build-identity.ts"), "process.exit(1);");
  writeFileSync(join(runner, "health.ts"), 'console.log(JSON.stringify({ activeRuns: [] }));');
  git(repoDir, "init", "-b", "master");
  git(repoDir, "config", "commit.gpgsign", "false");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "base");
  const masterBase = git(repoDir, "rev-parse", "HEAD");
  git(repoDir, "worktree", "add", "-b", branch, worktreeDir);
  const change = (cwd: string) => {
    git(cwd, "commit", "--allow-empty", "-m", "change " + cwd);
    return git(cwd, "rev-parse", "HEAD");
  };
  const target: ReleaseTarget = { repoDir, branch, worktreeDir, devSha: change(worktreeDir) };
  const candidate: Candidate = { masterBase, commit: target.devSha, at: new Date().toISOString(), ref: "workflow:p1",
    buildIdentity: "a".repeat(64), runnerBuildIdentity: "b".repeat(64), url: "http://127.0.0.1:4519" };
  const invoke = (body: string, fail = false) => run(["/bin/bash", "-c", `
    source "$1" || exit 1
    verify_dev_locked() { printf '%s' "$FAKE" > "$STATE/passed.json"; }
    compute_build_identity() { echo "$BUILD"; }
    compute_runner_build_identity() { echo "$RUNNER"; }
    schedule_deferred_install() { echo scheduled > "$3"; }
    SELF_ROOT="$PROD"
    FAKE="$2"; BUILD="$3"; RUNNER="$4"; WT="$5"; BRANCH="$6"; SHA="$7"; JOB="$8"; BASE="$9"
    ${body}
  `, "fixture", stage, JSON.stringify({ ...candidate, with:"", skipVerify:false }), candidate.buildIdentity, candidate.runnerBuildIdentity,
      target.worktreeDir, target.branch, target.devSha, job("p1"), masterBase,
      target.previousPreview?.branch ?? "", target.previousPreview?.devSha ?? ""], fail);
  const preview = (fail = false) => {
    mkdirSync(job("p1"), { recursive:true });
    return invoke('workflow_preview "$WT" "$BRANCH" "$SHA" "$JOB" workflow:p1 "${10}" "${11}"', fail);
  };
  const promote = (fail = false) => invoke('workflow_promote "$WT" "$BRANCH" "$SHA" "$JOB" "$FAKE" "$BASE" "$BUILD" "$RUNNER"', fail);
  return { root, repoDir, dev, git, change, invoke, target, candidate, preview, promote, passed, job, run };
}

test.skipIf(skipWin)("只预览验收的完整提交，旧审批、跳过验证和漂移的基线均不放行", () => {
  const f = fixture();
  f.preview();
  expect(f.git(f.repoDir, "rev-parse", "master")).toBe(f.candidate.masterBase);
  expect(f.git(f.dev, "rev-parse", "HEAD")).toBe(f.target.devSha);
  expect(candidateCurrent(f.target, f.candidate)).toBe(true);
  expect(f.invoke("acquire_stage_lock check 0; promote_locked", true)).toContain("审批卡");
  expect(f.invoke('sync_dev_branch master 0', true)).toContain("不能合车");
  const receipt = JSON.parse(readFileSync(f.passed, "utf8"));
  for (const changes of [{ skipVerify: true }, { ref: "workflow:other" }, { commit: f.candidate.masterBase }]) {
    writeFileSync(f.passed, JSON.stringify({ ...receipt, ...changes }));
    expect(candidateCurrent(f.target, f.candidate)).toBe(false);
    expect(f.promote(true)).toContain("过期");
    expect(() => startPromote(f.root, "stop", f.target, f.candidate)).toThrow();
  }
  writeFileSync(f.passed, JSON.stringify(receipt));
  f.change(f.repoDir);
  expect(candidateCurrent(f.target, f.candidate)).toBe(false);
  expect(f.promote(true)).toContain("基线已变化");
});

test.skipIf(skipWin)("模拟放行只快进至该预览，安装回执到达前不宣布已上线", () => {
  const f = fixture();
  f.preview();
  expect(f.promote()).toContain("等待生产生效");
  expect(f.git(f.repoDir, "rev-parse", "master")).toBe(f.candidate.commit);
  expect(readFileSync(join(f.job("p1"), "install.log"), "utf8")).toContain("scheduled");

  // 在临时仓库内运行生成的升级脚本。source 保留桩，所有 launchctl 动作仅在 shell 内模拟。
  const job = f.job("mock-rollout");
  mkdirSync(job, { recursive: true });
  writeFileSync(join(job, "request.json"), JSON.stringify({ target: f.target, candidate: f.candidate, startedAt: Date.now() }));
  const deferred = (dir: string, fail = false) => f.run(["/bin/bash", "-c", `
    source "$1" || exit 1
    export MOCK_INSTALL=1
    launchctl() { echo "state = running"; }
    launchd_stage() { return 0; }
    schedule_deferred_install "" 1 "$2" "$3"
    source "$STATE/deferred-promote.sh"
  `, "fixture", stage, join(dir, "install.log"), f.candidate.commit], fail);
  deferred(job);
  expect(releaseStatus(f.root, "mock-rollout").status).toBe("deployed");

  f.change(f.repoDir);
  const stale = f.job("stale-rollout");
  mkdirSync(stale, { recursive: true });
  writeFileSync(join(stale, "request.json"), JSON.stringify({ target: f.target, candidate: f.candidate, startedAt: Date.now() }));
  deferred(stale, true);
  expect(readFileSync(join(stale, "install.log"), "utf8")).not.toContain("test-upgrade");
  expect(releaseStatus(f.root, "stale-rollout").status).toBe("unknown");
});

test.skipIf(skipWin)("同分支新提交允许重新预览，其他未发布预览不会被覆盖", () => {
  const f = fixture();
  f.preview();
  const next = f.change(f.target.worktreeDir);
  expect(f.promote(true)).toContain("已变化");
  f.target.devSha = next;
  f.candidate.commit = next;
  f.preview();
  expect(f.git(f.dev, "rev-parse", "HEAD")).toBe(next);
  writeFileSync(join(f.target.worktreeDir, "dirty"), "dirty");
  expect(f.promote(true)).toContain("不干净");
  rmSync(join(f.target.worktreeDir, "dirty"));
  const other = f.change(f.dev);
  expect(f.preview(true)).toContain("其他未发布");
  expect(f.git(f.dev, "rev-parse", "HEAD")).toBe(other);
});

test.skipIf(skipWin)("暂缓不持有发布锁，显式 --reset 能独立验证其他分支并使旧审批失效", () => {
  const f = fixture();
  const wt = join(f.root, "other");
  f.git(f.repoDir, "worktree", "add", "-b", "normal", wt);
  const other = f.change(wt);
  f.preview();
  expect(existsSync(join(f.dev, "data", "staging", ".stage.lock"))).toBeFalse();
  f.invoke("acquire_stage_lock check 1; sync_dev_branch normal 1; ! workflow_owns_preview");
  expect(f.git(f.dev, "rev-parse", "HEAD")).toBe(other);
  expect(candidateCurrent(f.target, f.candidate)).toBeFalse();
  expect(f.promote(true)).toContain("过期");
});

test.skipIf(skipWin)("返工从新基线换分支时只能替换本需求登记过的上一版预览", () => {
  const f = fixture();
  f.preview();
  const { branch, devSha } = f.target;
  f.change(f.repoDir);
  const dir = join(f.root, "retry");
  f.git(f.repoDir, "worktree", "add", "-b", "ownward/retry", dir);
  Object.assign(f.target, { branch: "ownward/retry", worktreeDir: dir, devSha: f.change(dir) });
  for (const prior of [undefined, { branch: "", devSha }, { branch: "other", devSha }, { branch, devSha: f.target.devSha }]) {
    f.target.previousPreview = prior;
    expect(f.preview(true)).toContain("处理原预览");
    expect(f.git(f.dev, "rev-parse", "HEAD")).toBe(devSha);
  }
  f.target.previousPreview = { branch, devSha };
  f.candidate.commit = f.target.devSha;
  f.candidate.masterBase = f.git(f.repoDir, "rev-parse", "HEAD");
  f.preview();
  expect(candidateCurrent(f.target, f.candidate)).toBeTrue();
});

test("移交安装保持等待，只有安装回执与批准提交一致才报告生产已生效", () => {
  const f = fixture(), job = f.job("release");
  mkdirSync(job, { recursive: true });
  const request = { target: f.target, candidate:f.candidate, startedAt:Date.now() };
  writeFileSync(join(job,"request.json"), JSON.stringify(request));
  writeFileSync(join(job,"exit"), "0");
  const state = () => releaseStatus(f.root, "release").status;
  expect(state()).toBe("unknown");
  const log = join(job, "install.log");
  writeFileSync(log, "scheduled");
  expect(state()).toBe("running");
  writeFileSync(log, "INSTALL_COMMIT " + f.candidate.commit + "\nINSTALL_EXIT 0\n");
  expect(state()).toBe("unknown");
  writeFileSync(log + ".result", "1\n");
  expect(state()).toBe("failed");
  writeFileSync(log + ".result", `0 ${f.candidate.masterBase} ${f.candidate.commit}\n`);
  expect(state()).toBe("unknown");
  writeFileSync(log + ".result", `0 ${f.candidate.commit} ${f.candidate.masterBase}\n`);
  expect(state()).toBe("unknown");
  writeFileSync(log + ".result", `0 ${f.candidate.commit} ${f.candidate.commit}\n`);
  expect(state()).toBe("deployed");
});

test.skipIf(process.platform !== "darwin")("独立验证进程按执行号持久收口并防重，verify 失败不触发安装", async () => {
  const f = fixture();
  startPreview(f.root, "once", f.target);
  expect(() => startPreview(f.root, "once", f.target)).toThrow();
  const exit = join(f.job("once"), "exit");
  for (let i = 0; i < 200 && !existsSync(exit); i++) await Bun.sleep(15);
  const status = releaseStatus(f.root, "once");
  expect(status.status, status.msg).toBe("failed");
  expect(status.msg).toContain("verify.sh 没过");
  expect(status.stale).toBeFalse();
  expect(f.git(f.repoDir, "rev-parse", "master")).toBe(f.candidate.masterBase);
  expect(existsSync(f.passed)).toBeFalse();
  f.change(f.repoDir);
  startPreview(f.root, "drift", f.target);
  for (let i = 0; i < 200 && !existsSync(join(f.job("drift"), "exit")); i++) await Bun.sleep(15);
  const drift = releaseStatus(f.root, "drift");
  expect(drift.status, drift.msg).toBe("failed");
  expect(drift.stale).toBeTrue();
});

test.skipIf(skipWin)("普通合车不能清掉待放行的预览，已入主干后允许继续", () => {
  const f = fixture();
  f.preview();
  expect(() => realTrainExecOps.resetDevToMaster(f.repoDir, f.dev)).toThrow("工作流正在使用预发布");
  expect(f.git(f.dev, "rev-parse", "HEAD")).toBe(f.target.devSha);
  f.promote();
  expect(realTrainExecOps.resetDevToMaster(f.repoDir, f.dev)).toBe(f.target.devSha);
});

test.skipIf(skipWin)("在普通合并历史中的工作流提交即使没有预览标记也必须单独放行", () => {
  const f = fixture();
  f.invoke("acquire_stage_lock check 0; sync_dev_branch master 1");
  f.git(f.dev, "commit", "--allow-empty", "-m", "feat: change", "-m", "Ownward-Workflow: " + crypto.randomUUID());
  f.change(f.dev);
  expect(f.invoke("acquire_stage_lock check 0; promote_locked", true)).toContain("未放行的工作流提交");
  expect(f.git(f.repoDir, "rev-parse", "master")).toBe(f.candidate.masterBase);
});
