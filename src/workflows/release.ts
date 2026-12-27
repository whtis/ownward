// 一次放行只对应一份验收过的预览。独立执行号只可领取一次，重启后按回执续查。
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "../fs-durable.ts";

export interface ReleaseTarget {
  repoDir: string;
  worktreeDir: string;
  branch: string;
  devSha: string;
  previousPreview?: { branch: string; devSha: string };
}
export interface Candidate {
  commit: string;
  masterBase: string;
  ref: string;
  buildIdentity: string;
  runnerBuildIdentity: string;
  at: string;
  url: string;
}
export interface ReleaseStatus {
  status: "running" | "failed" | "unknown" | "deployed" | "previewed";
  msg: string;
  candidate?: Candidate;
  stale?: boolean;
}

const stageScript = join(import.meta.dir, "../../scripts/stage.sh");
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digest = /^[a-f0-9]{64}$/;
const previewUrl = "http://127.0.0.1:4519";
const stateDir = (root: string) => join(dirname(realpathSync(root)), "dev", "data", "staging");

export function supportsWorkflowRelease(repoDir: string): boolean {
  try {
    // 只支持有完整 Ownward 门禁的主检出。实际编排脚本从运行中的 daemon 源码树加载。
    return process.platform === "darwin" && statSync(join(repoDir, ".git")).isDirectory()
      && ["verify.sh", "install.sh", "scripts/stage-smoke.ts", "scripts/stage-config.ts"].every(f => statSync(join(repoDir, f)).isFile())
      && readFileSync(join(repoDir, "scripts/stage.sh"), "utf8").includes("workflow_promote() {");
  } catch { return false; }
}

function jobDir(root: string, id: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,150}$/.test(id)) throw new Error("工作流发布执行号无效");
  return resolve(root, "workflows", "release", id);
}

function readCandidate(file: string, devSha: string): Candidate {
  const p = JSON.parse(readFileSync(file, "utf8"));
  if (!sha.test(devSha) || p.commit !== devSha || !sha.test(p.masterBase) || p.masterBase === devSha
    || p.skipVerify !== false || p.with !== "" || !digest.test(p.buildIdentity) || !digest.test(p.runnerBuildIdentity)
    || p.url !== previewUrl || !Number.isFinite(Date.parse(p.at)) || !/^workflow:[\w.:-]+$/.test(p.ref)) {
    throw new Error("无效的预发布验证回执");
  }
  const { commit, masterBase, ref, buildIdentity, runnerBuildIdentity, at, url } = p;
  return { commit, masterBase, ref, buildIdentity, runnerBuildIdentity, at, url };
}

// 用于提交审批前的快速失效检查。真正合入前，stage.sh 在仓库独占锁内再次核对。
export function candidateCurrent(target: ReleaseTarget, candidate: Candidate): boolean {
  try {
    const { repoDir, worktreeDir, devSha, branch } = target;
    const dir = stateDir(repoDir);
    const p = readCandidate(join(dir, "passed.json"), devSha);
    if (!Object.keys(p).every(k => p[k as keyof Candidate] === candidate[k as keyof Candidate])
      || readFileSync(join(dir, "workflow-preview"), "utf8").trim() !== devSha + " " + branch) return false;
    const git = (cwd: string, ...args: string[]) => {
      const r = Bun.spawnSync(["git", "-C", cwd, ...args], { timeout: 4000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
      if (r.exitCode !== 0) throw new Error("无法核对 Git 状态");
      return r.stdout.toString().trim();
    };
    return git(repoDir, "rev-parse", "refs/heads/master", "refs/heads/dev", "refs/heads/" + branch)
      === [p.masterBase, devSha, devSha].join("\n") && git(worktreeDir, "branch", "--show-current") === branch
      && !git(worktreeDir, "status", "--porcelain");
  } catch { return false; }
}

interface ReleaseRequest {
  target: ReleaseTarget;
  candidate?: Candidate;
  startedAt: number;
}

function start(root: string, id: string, target: ReleaseTarget, candidate?: Candidate) {
  if (!supportsWorkflowRelease(target.repoDir)) throw new Error("仅支持带工作流发布门禁的 Ownward 主仓库");
  if (!sha.test(target.devSha) || !target.branch || ["dev", "master", "main"].includes(target.branch)) throw new Error("研发版本无效");
  if (candidate && !candidateCurrent(target, candidate)) throw new Error("放行版本已变更，请重新验收");
  const repo = realpathSync(target.repoDir);
  const job = jobDir(root, id);
  mkdirSync(dirname(job), { recursive: true, mode: 0o700 });
  mkdirSync(job, { mode: 0o700 }); // 原子领取，重复执行一律拒绝，绝不覆盖旧回执。
  const request: ReleaseRequest = { target, candidate, startedAt: Date.now() };
  writeFileAtomic(join(job, "request.json"), JSON.stringify(request), { mode: 0o600 });
  const args = [realpathSync(target.worktreeDir), target.branch, target.devSha, job];
  if (candidate) args.push(JSON.stringify(candidate), candidate.masterBase, candidate.buildIdentity, candidate.runnerBuildIdentity);
  else args.push("workflow:" + id, target.previousPreview?.branch ?? "", target.previousPreview?.devSha ?? "");
  // 各参数只经 argv 传入。退出码由子进程落盘，daemon 重启时无需也不得重新派发。
  const command = `umask 077
    job="$5"
    ( source "$1" || exit 1; shift; ${candidate ? "workflow_promote" : "workflow_preview"} "$@" )
    code=$?
    printf '%s\\n' "$code" > "$job/exit.tmp" && mv "$job/exit.tmp" "$job/exit"
    exit "$code"`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OWNWARD_") && !k.startsWith("GIT_")));
  const fd = openSync(join(job, "run.log"), "wx", 0o600);
  try {
    const proc = Bun.spawn(["/bin/bash", "-c", command, "workflow", stageScript, ...args], {
      cwd: repo, stdin: "ignore", stdout: fd, stderr: fd,
      env: { ...env, OWNWARD_STAGE_PROD_ROOT: repo, OWNWARD_BUN: process.execPath },
    });
    writeFileAtomic(join(job, "pid"), String(proc.pid));
    proc.unref();
  } finally { closeSync(fd); }
}

export function startPreview(dataRoot: string, id: string, target: ReleaseTarget): void {
  start(dataRoot, id, target);
}

export function startPromote(dataRoot: string, id: string, target: ReleaseTarget, candidate: Candidate): void {
  if (!candidate) throw new Error("缺少放行版本");
  start(dataRoot, id, target, candidate);
}

export function releaseStatus(dataRoot: string, id: string, expectedSha?: string): ReleaseStatus {
  const job = jobDir(dataRoot, id);
  const unknown: ReleaseStatus = { status: "unknown", msg: "发布回执不完整，请核对执行记录，未自动重试" };
  try {
    const { target, candidate, startedAt }: ReleaseRequest = JSON.parse(readFileSync(join(job, "request.json"), "utf8"));
    if (expectedSha && target.devSha !== expectedSha) return unknown;
    const exit = join(job, "exit");
    const install = join(job, "install.log");
    const tooLong = Date.now() - startedAt > 3 * 60 * 60 * 1000;
    const code = existsSync(exit) ? readFileSync(exit, "utf8").trim() : undefined;
    if (code !== undefined && code !== "0") {
      if (!/^\d+$/.test(code)) return unknown;
      const reason = readFileSync(join(job, "run.log"), "utf8").trim().split("\n").at(-1)?.trim();
      return { status: "failed", stale: code === "78", msg: reason?.slice(0, 400) || "发布命令失败，请检查日志" };
    }
    if (candidate && existsSync(install)) {
      const priorExit = /^INSTALL_EXIT \d+$/m.test(readFileSync(install, "utf8"));
      if (!existsSync(install + ".result")) {
        // 合车、旧版升级器或回执丢失时，单靠旧式日志不能证明生效的是批准的 SHA。
        if (tooLong || priorExit) return unknown;
        return { status: "running", msg: "已合入，等待生产服务升级" };
      }
      const [rc, before, after] = readFileSync(install + ".result", "utf8").trim().split(" ");
      if (!rc || !/^\d+$/.test(rc)) return unknown;
      if (rc !== "0") return { status: "failed", msg: "合入后生产安装失败，请核对升级日志" };
      if (!sha.test(target.devSha) || before !== candidate.commit || after !== candidate.commit || candidate.commit !== target.devSha) {
        return { status: "unknown", msg: "安装回执未能确认批准的版本，请核对实际生效提交" };
      }
      return { status: "deployed", msg: "生产安装完成 " + candidate.commit };
    }
    if (code === "0") {
      if (candidate) return unknown;
      const p = readCandidate(join(job, "candidate.json"), target.devSha);
      if (p.ref !== "workflow:" + id) return unknown;
      return { status: "previewed", candidate: p, msg: "预发布验证通过 " + p.commit };
    }
    if (tooLong) return unknown;
    const pid = Number(readFileSync(join(job, "pid"), "utf8"));
    if (!(pid > 0)) return unknown;
    process.kill(pid, 0);
    return { status: "running", msg: candidate ? "正在提升已批准版本" : "正在执行预发布验证" };
  } catch { return unknown; }
}
