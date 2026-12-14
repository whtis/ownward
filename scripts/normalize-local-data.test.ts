import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { createServer, type AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { runnerBlobPath } from "../src/runner/journals.ts";
import { SessionRepository } from "../src/sessions/repository.ts";
import { normalizeLocalData } from "./normalize-local-data.ts";

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

const sha256Hex = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolvePort(port));
    });
  });
}

async function createLegacyFixture() {
  const root = mkdtempSync(join(tmpdir(), "ownward-normalize-test-"));
  roots.push(root);
  const dataRoot = join(root, "data");
  const configPath = join(root, "config.json");
  const port = await getFreePort();

  mkdirSync(join(dataRoot, "runner", "payloads"), { recursive: true });
  mkdirSync(join(dataRoot, "kernel"), { recursive: true });
  mkdirSync(join(dataRoot, "tasks"), { recursive: true });

  // 第 1 & 2 项样本：全部废弃配置键 + 旧 sources（lark 被显式 connectors 覆盖，github 从 sources 迁入）+ 保留键（llm.fallbackEngine 等）
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        dashboard: { port, listen: "local" },
        pipeline: { enabled: true },
        proactive: { enabled: true },
        roles: { mainSession: ["ownward"], mainSessionNoShell: ["notes"] },
        strategy: { enabled: true },
        support: { enabled: true },
        verticals: { desk: { enabled: true } },
        chat: { codexEffort: "high" },
        sources: {
          lark: { enabled: true, pollMin: 99 },
          github: { enabled: true, repositories: ["acme/app"] },
          gmail: { enabled: false },
          stock: { enabled: false },
        },
        connectors: {
          lark: { enabled: false, pollMin: 3 },
          gmail: { enabled: false },
          stock: { enabled: false },
          externalPaths: ["/tmp/ext"],
        },
        architecture: {
          allowFullAccess: true,
          allowedRoots: ["/Users/test/workspace"],
          sessionRunnerMode: "runner",
          sessionRunnerTaskIds: ["runner-canary-20260816"],
        },
        llm: {
          engine: "claude",
          fallbackEngine: "codex",
        },
      },
      null,
      2,
    ),
  );

  // 第 3 项样本：1 个待迁移平铺 blob + 1 个已存在分片的重复平铺 blob
  const body1 = JSON.stringify({ role: "assistant", text: "flat-payload-1" });
  const sha1 = sha256Hex(body1);
  writeFileSync(join(dataRoot, "runner", "payloads", `${sha1}.blob`), body1, { mode: 0o600 });

  const body2 = JSON.stringify({ role: "assistant", text: "flat-payload-dup" });
  const sha2 = sha256Hex(body2);
  writeFileSync(join(dataRoot, "runner", "payloads", `${sha2}.blob`), body2, { mode: 0o600 });
  const shard2 = runnerBlobPath(dataRoot, "payloads", sha2);
  mkdirSync(join(dataRoot, "runner", "payloads", sha2.slice(0, 2)), { recursive: true, mode: 0o700 });
  writeFileSync(shard2, body2, { mode: 0o600 });

  // 第 4 项样本：旧 approval-sweep.json + 已收敛的 perm:* Action
  writeFileSync(
    join(dataRoot, "kernel", "decisions.jsonl"),
    JSON.stringify({
      id: "task-leg:req:1",
      taskId: "task-leg",
      sessionId: "sess-leg",
      requestId: "req:1",
      state: "decided",
      outcome: { by: "human", choice: "allow", at: "2026-10-01T00:00:00.000Z" },
    }) + "\n",
  );
  writeFileSync(
    join(dataRoot, "kernel", "approval-sweep.json"),
    JSON.stringify({ notified: { "sess-leg:req:1": { taskId: "task-leg" } } }, null, 2),
  );
  writeFileSync(
    join(dataRoot, "actions.json"),
    JSON.stringify(
      [
        { id: "perm:task-leg:req:1", kind: "decide", source: "dispatch", state: "open", title: "旧审批", updatedAt: "2026-10-01T00:00:00.000Z" },
        { id: "keep:open", kind: "decide", source: "system", state: "open", title: "保留项", updatedAt: "2026-10-01T00:00:00.000Z" },
      ],
      null,
      2,
    ),
  );

  // 第 5 & 6 项样本：tasks.json 含 pipeline、mainWorkspace（1 条缺 workspaceKind 需补 "scratch"），保留 kind/automation/mainNoRepo/flightState；
  // 另含 1 条缺失于 kernel/sessions.json 的历史引擎任务 missing-legacy，以及已有 source="legacy" 的 existing-legacy
  writeFileSync(
    join(dataRoot, "tasks.json"),
    JSON.stringify(
      [
        {
          id: "existing-legacy",
          project: "ownward",
          projectDir: "/repo",
          cwd: "/repo",
          task: "old task",
          mode: "claude-bg",
          engine: true,
          kind: "role-main",
          mainNoRepo: true,
          mainWorkspace: "isolated",
          pipeline: { stage: "done" },
          flightState: "written",
          automation: { occurrenceId: "occ-1", ruleId: "r-1", scope: "private" },
          startedAt: "2026-08-10T00:00:00.000Z",
          status: "exited",
        },
        {
          id: "missing-legacy",
          project: "ownward",
          projectDir: "/repo",
          cwd: "/repo",
          task: "missing in kernel store",
          mode: "claude-bg",
          engine: true,
          startedAt: "2026-08-11T00:00:00.000Z",
          status: "exited",
        },
      ],
      null,
      2,
    ),
  );
  writeFileSync(
    join(dataRoot, "tasks", "missing-legacy.session.json"),
    JSON.stringify({ toolSessionId: "cc-missing-1", control: "observing", messages: [{ role: "assistant", text: "kept" }] }),
  );
  writeFileSync(
    join(dataRoot, "kernel", "sessions.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        sessions: [
          {
            id: "existing-legacy",
            providerId: "claude",
            nativeRef: "cc-existing-1",
            previousRefs: [],
            cwd: "/repo",
            control: "ownward",
            taskIds: ["existing-legacy"],
            recoverable: true,
            source: "legacy",
            createdAt: "2026-08-10T00:00:00.000Z",
            updatedAt: "2026-08-10T00:00:00.000Z",
            legacy: { metaFiles: ["existing-legacy.session.json"] },
          },
        ],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dataRoot, "kernel", "session-migration-resolutions.json"),
    JSON.stringify({ schemaVersion: 1, resolutions: { a: { choice: "keep-newest" } } }),
  );

  return { root, dataRoot, configPath, port, sha1, sha2 };
}

describe("scripts/normalize-local-data.ts", () => {
  test("dry-run 不改写任何文件；--apply 生成备份并完成第 1–6 项归一化；二次 --apply 幂等零变更", async () => {
    const f = await createLegacyFixture();
    const beforeConfig = readFileSync(f.configPath, "utf8");
    const beforeTasks = readFileSync(join(f.dataRoot, "tasks.json"), "utf8");
    const beforeSessions = readFileSync(join(f.dataRoot, "kernel", "sessions.json"), "utf8");

    // 1) dry-run：统计准确，磁盘字节零变化，无 backups 目录
    const dry = await normalizeLocalData({ dataRoot: f.dataRoot, configPath: f.configPath, apply: false });
    expect(dry.dryRun).toBe(true);
    expect(dry.applied).toBe(false);
    expect(dry.changed).toBe(true);
    expect(dry.backupDir).toBeNull();
    expect(dry.items.item1_configDeadKeys.removedKeys).toEqual([
      "pipeline",
      "proactive",
      "strategy",
      "support",
      "verticals",
      "chat",
      "roles.mainSession",
      "roles.mainSessionNoShell",
      "sources.gmail",
      "sources.stock",
      "connectors.gmail",
      "connectors.stock",
      "connectors.externalPaths",
      "architecture.sessionRunnerTaskIds",
      "architecture.sessionRunnerMode",
    ]);
    expect(dry.items.item1_configDeadKeys.removedEmptyParents).toEqual(["roles"]);
    expect(dry.items.item2_configLegacySources).toEqual({
      migratedToConnectors: ["github"],
      keptExplicitConnectors: ["lark"],
      sourcesDeleted: true,
    });
    expect(dry.items.item3_runnerFlatPayloads).toEqual({ flatFound: 2, migrated: 1, deduplicated: 1 });
    expect(dry.items.item4_approvalLegacySweep).toEqual({
      sweepFileFound: true,
      notifiedEntries: 1,
      actionsSettled: 1,
      sweepFileRemoved: true,
    });
    expect(dry.items.item5_tasksDeadFields).toEqual({
      tasksTotal: 2,
      tasksModified: 1,
      pipelineRemoved: 1,
      mainWorkspaceRemoved: 1,
      workspaceKindBackfilled: 1,
    });
    expect(dry.items.item6_sessionsLegacyCleanup).toMatchObject({
      kernelSessionsTotal: 1,
      legacySourcePreserved: 1,
      backfilledMissingLegacy: 1,
      backfilledIds: ["missing-legacy"],
      resolutionsFileFound: true,
      resolutionsFileRemoved: true,
    });
    expect(readFileSync(f.configPath, "utf8")).toBe(beforeConfig);
    expect(readFileSync(join(f.dataRoot, "tasks.json"), "utf8")).toBe(beforeTasks);
    expect(readFileSync(join(f.dataRoot, "kernel", "sessions.json"), "utf8")).toBe(beforeSessions);
    expect(existsSync(join(f.dataRoot, "backups"))).toBe(false);

    // 2) --apply：备份落地 + 原子更新全部目标文件
    const applied = await normalizeLocalData({ dataRoot: f.dataRoot, configPath: f.configPath, apply: true });
    expect(applied.dryRun).toBe(false);
    expect(applied.applied).toBe(true);
    expect(applied.backupDir).toBeTruthy();
    expect(existsSync(join(applied.backupDir!, "config.json"))).toBe(true);
    expect(readFileSync(join(applied.backupDir!, "config.json"), "utf8")).toBe(beforeConfig);
    expect(existsSync(join(applied.backupDir!, "data", "tasks.json"))).toBe(true);
    expect(existsSync(join(applied.backupDir!, "data", "kernel", "sessions.json"))).toBe(true);
    expect(existsSync(join(applied.backupDir!, "data", "kernel", "approval-sweep.json"))).toBe(true);
    expect(existsSync(join(applied.backupDir!, "data", "kernel", "session-migration-resolutions.json"))).toBe(true);
    expect(existsSync(join(applied.backupDir!, "data", "runner", "payloads", `${f.sha1}.blob`))).toBe(true);

    // 核验 config.json 结果
    const nextConfig = JSON.parse(readFileSync(f.configPath, "utf8"));
    expect(nextConfig).toEqual({
      dashboard: { port: f.port, listen: "local" },
      connectors: {
        lark: { enabled: false, pollMin: 3 },
        github: { enabled: true, repositories: ["acme/app"] },
      },
      architecture: {
        allowFullAccess: true,
        allowedRoots: ["/Users/test/workspace"],
      },
      llm: {
        engine: "claude",
        fallbackEngine: "codex",
      },
    });

    // 核验平铺 payload 已迁入 2-hex 子目录且原平铺已清
    expect(existsSync(join(f.dataRoot, "runner", "payloads", `${f.sha1}.blob`))).toBe(false);
    expect(existsSync(join(f.dataRoot, "runner", "payloads", `${f.sha2}.blob`))).toBe(false);
    expect(readFileSync(runnerBlobPath(f.dataRoot, "payloads", f.sha1), "utf8")).toContain("flat-payload-1");
    expect(readFileSync(runnerBlobPath(f.dataRoot, "payloads", f.sha2), "utf8")).toContain("flat-payload-dup");

    // 核验 approval-sweep.json 已删且对应 perm:* Action 已收敛
    expect(existsSync(join(f.dataRoot, "kernel", "approval-sweep.json"))).toBe(false);
    const nextActions = JSON.parse(readFileSync(join(f.dataRoot, "actions.json"), "utf8"));
    expect(nextActions.find((a: any) => a.id === "perm:task-leg:req:1")).toMatchObject({ state: "done", resolution: "approved" });
    expect(nextActions.find((a: any) => a.id === "keep:open").state).toBe("open");

    // 核验 tasks.json：删了 pipeline/mainWorkspace，补了 workspaceKind="scratch"，且保留了 kind/mainNoRepo/flightState/automation
    const nextTasks = JSON.parse(readFileSync(join(f.dataRoot, "tasks.json"), "utf8"));
    expect(nextTasks[0].pipeline).toBeUndefined();
    expect(nextTasks[0].mainWorkspace).toBeUndefined();
    expect(nextTasks[0]).toMatchObject({
      id: "existing-legacy",
      kind: "role-main",
      mainNoRepo: true,
      workspaceKind: "scratch",
      flightState: "written",
      automation: { occurrenceId: "occ-1", ruleId: "r-1", scope: "private" },
    });

    // 核验 kernel/sessions.json：SessionRepository 可严格读取，既有和补录的历史会话均保持 source="legacy"，sidecar 文件保留未动
    expect(existsSync(join(f.dataRoot, "kernel", "session-migration-resolutions.json"))).toBe(false);
    expect(existsSync(join(f.dataRoot, "tasks", "missing-legacy.session.json"))).toBe(true);
    const repo = new SessionRepository(f.dataRoot);
    expect(repo.getById("existing-legacy")?.source).toBe("legacy");
    expect(repo.getById("missing-legacy")).toMatchObject({
      id: "missing-legacy",
      providerId: "claude",
      nativeRef: "cc-missing-1",
      control: "observing",
      source: "legacy",
      legacy: { metaFiles: ["missing-legacy.session.json"] },
    });

    // 3) 二次 --apply：完全幂等，无任何改动，也不再多建新备份目录
    const backupDirsBeforeSecond = readdirSync(join(f.dataRoot, "backups"));
    const second = await normalizeLocalData({ dataRoot: f.dataRoot, configPath: f.configPath, apply: true });
    expect(second.changed).toBe(false);
    expect(second.applied).toBe(false);
    expect(second.backupDir).toBeNull();
    expect(readdirSync(join(f.dataRoot, "backups"))).toEqual(backupDirsBeforeSecond);
  });

  test("daemon 正在运行时（存活 daemon.pid 或监听端口）拒绝 --apply 且不修改任何文件", async () => {
    const f = await createLegacyFixture();
    const beforeConfig = readFileSync(f.configPath, "utf8");

    // 1) daemon.pid 指向当前存活进程 → 拒绝
    const pidFile = join(f.dataRoot, "daemon.pid");
    writeFileSync(pidFile, String(process.pid));
    await expect(normalizeLocalData({ dataRoot: f.dataRoot, configPath: f.configPath, apply: true })).rejects.toThrow("拒绝执行 --apply");
    expect(readFileSync(f.configPath, "utf8")).toBe(beforeConfig);
    rmSync(pidFile);

    // 2) 无 pid 文件，但目标端口正在监听 → 拒绝
    const server = createServer();
    await new Promise<void>((res) => server.listen(f.port, "127.0.0.1", () => res()));
    try {
      await expect(normalizeLocalData({ dataRoot: f.dataRoot, configPath: f.configPath, apply: true })).rejects.toThrow(`127.0.0.1:${f.port}`);
      expect(readFileSync(f.configPath, "utf8")).toBe(beforeConfig);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });
});
