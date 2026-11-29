// KernelSessionService 的轮次快照挂点（src/turn-snapshots.ts）：submitTurn 交给 Runner 成功 → 一行 start；
// sync 第一次看到 terminal 事件 → 一行 end。假 Runner，真实 git 仓库。Runner 拒收时不留 start。
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SessionRepository } from "../../sessions/repository.ts";
import { KernelSessionService } from "./service.ts";
import { listTurns, readTurnSnapshots } from "../../turn-snapshots.ts";

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });
function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "ownward-turnhook-")); roots.push(base);
  const root = join(base, "data"), cwd = join(base, "repo");
  mkdirSync(root); mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main"); writeFileSync(join(cwd, "a.txt"), "a\n"); git(cwd, "add", "."); git(cwd, "commit", "-qm", "init");
  writeFileSync(join(root, "tasks.json"), JSON.stringify([{ id: "task", project: "p", projectDir: cwd, cwd, task: "x", mode: "claude-bg", engine: true, startedAt: new Date().toISOString(), status: "running" }]));
  new SessionRepository(root).bind({ taskId: "task", providerId: "claude", nativeRef: "native", cwd });
  return { root, cwd };
}
async function until(fn: () => boolean, ms = 5_000) {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error("timeout"); await Bun.sleep(20); }
}

describe("轮次快照挂点", () => {
  test("submitTurn 成功 → start；terminal → end；这一轮的 diff 只有这一轮的改动", async () => {
    const { root, cwd } = fixture();
    let done = false;
    const runner: any = {
      require() {}, waitTerminal: async () => [],
      submit: async (_t: any, _s: any, _k: any, _i: any, identity: any) => identity,
      syncCommand: async (_task: string, commandId: string, cursor: number) => done && cursor < 1 ? [{ eventId: "e1", type: "completed", sequence: 1, commandId, at: new Date().toISOString() }] : [],
    };
    const service = new KernelSessionService(root, { mode: "runner", roots: [join(root, "..")] }, runner);
    const receipt = await service.send("task", { text: "改 a.txt" });
    await until(() => readTurnSnapshots(root, "task").some((r) => r.phase === "start"));
    writeFileSync(join(cwd, "a.txt"), "a\nb\n");
    done = true;
    await until(() => readTurnSnapshots(root, "task").some((r) => r.phase === "end"));
    const rows = readTurnSnapshots(root, "task");
    expect(rows.map((r) => [r.commandId, r.phase, !!r.tree, r.error ?? null])).toEqual([[receipt.commandId, "start", true, null], [receipt.commandId, "end", true, null]]);
    expect(rows[0].runId).toBe(receipt.runId);
    const turns = await listTurns(root, "task");
    expect(turns).toMatchObject([{ n: 1, commandId: receipt.commandId, complete: true, files: [{ path: "a.txt", add: 1, del: 0, status: "M" }] }]);
    service.dispose();
  });

  test("Runner 拒收（确定失败）不留 start 行", async () => {
    const { root } = fixture();
    const runner: any = { require() {}, waitTerminal: async () => [], syncCommand: async () => [], submit: async () => { throw Object.assign(new Error("rejected"), { code: "RUNNER_REJECTED", outcomeUnknown: false }); } };
    const service = new KernelSessionService(root, { mode: "runner", roots: [join(root, "..")] }, runner);
    await expect(service.send("task", { text: "x" })).rejects.toThrow("rejected");
    await Bun.sleep(300);
    expect(readTurnSnapshots(root, "task")).toEqual([]);
    service.dispose();
  });
});
