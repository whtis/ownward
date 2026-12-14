// 本机配置与运行时台账一次性归一化工具（阶段 B）：
// - 默认 dry-run（只读统计并打印每项计划变更，不落盘）；传 --apply 才执行写入。
// - --data-root <dir> 与 --config <file> 指定目标（默认当前仓库 data/ 与 config.json）。
// - --apply 前检测目标 daemon 是否在运行（daemon.pid 存活或 dashboard.port / 4517 端口监听），运行中拒绝写入。
// - --apply 前对所有将被修改或移除的文件在 <dataRoot>/backups/normalize-<ts>/ 下生成 0600 时间戳备份。
// - 所有写入复用 src/fs-durable.ts 的 writeFileAtomic（tmp → fsync → rename → fsync dir），天然幂等。
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from "fs";
import { createConnection } from "net";
import { dirname, isAbsolute, join, resolve } from "path";
import { fileURLToPath } from "url";
import { fsyncSync, writeFileAtomic } from "../src/fs-durable.ts";
import { runnerBlobPath } from "../src/runner/journals.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FLAT_BLOB_RE = /^([a-f0-9]{64})\.blob$/;
const CODEX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const TOP_LEVEL_DEAD_CONFIG_KEYS = [
  "pipeline",
  "proactive",
  "strategy",
  "support",
  "verticals",
  "chat",
] as const;

const NESTED_DEAD_CONFIG_KEYS: ReadonlyArray<readonly [string, readonly string[], boolean]> = [
  ["roles", ["mainSession", "mainSessionNoShell"], true],
  ["sources", ["gmail", "stock"], false],
  ["connectors", ["gmail", "stock", "externalPaths"], true],
  ["architecture", ["sessionRunnerTaskIds", "sessionRunnerMode"], true],
];

const plain = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const sha256Hex = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");

function fsyncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function fsyncFile(file: string): void {
  const fd = openSync(file, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

export function isTcpPortListening(port: number, host = "127.0.0.1", timeoutMs = 400): Promise<boolean> {
  return new Promise((resolvePort) => {
    let settled = false;
    const finish = (listening: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePort(listening);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function configuredDashboardPort(configPath: string): number {
  if (!existsSync(configPath)) return 4517;
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    const port = Number(raw?.dashboard?.port);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 4517;
  } catch {
    return 4517;
  }
}

export async function assertDaemonStopped(dataRoot: string, configPath: string): Promise<void> {
  const pidFile = join(dataRoot, "daemon.pid");
  if (existsSync(pidFile)) {
    const raw = readFileSync(pidFile, "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    if (isPidAlive(pid)) {
      throw new Error(
        `拒绝执行 --apply：检测到 daemon 正在运行（${pidFile} pid=${pid}）。请先停服务（如 launchctl bootout gui/$(id -u)/ai.ownward.v4.daemon）后再执行。`,
      );
    }
  }
  const port = configuredDashboardPort(configPath);
  if (await isTcpPortListening(port)) {
    throw new Error(
      `拒绝执行 --apply：检测到端口 127.0.0.1:${port} 正在监听（daemon 正在运行）。请先停服务后再执行。`,
    );
  }
}

class BackupManager {
  readonly dir: string;
  private created = false;
  private readonly backedUp = new Set<string>();
  readonly files: string[] = [];

  constructor(dataRoot: string, nowIso: string) {
    const stamp = nowIso.replace(/[:.]/g, "-");
    let candidate = join(dataRoot, "backups", `normalize-${stamp}`);
    if (existsSync(candidate)) {
      candidate = `${candidate}-${crypto.randomUUID().slice(0, 8)}`;
    }
    this.dir = candidate;
  }

  backup(sourceFile: string, relTarget: string): void {
    const resolved = resolve(sourceFile);
    if (this.backedUp.has(resolved) || !existsSync(resolved)) return;
    if (!this.created) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      chmodSync(this.dir, 0o700);
      this.created = true;
    }
    const dest = join(this.dir, relTarget);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    chmodSync(dirname(dest), 0o700);
    copyFileSync(resolved, dest);
    chmodSync(dest, 0o600);
    fsyncFile(dest);
    fsyncDir(dirname(dest));
    this.backedUp.add(resolved);
    this.files.push(dest);
  }

  get createdDir(): string | null {
    return this.created ? this.dir : null;
  }
}

export interface NormalizeOptions {
  dataRoot?: string;
  configPath?: string;
  apply?: boolean;
  now?: Date;
}

export interface NormalizeReport {
  dryRun: boolean;
  applied: boolean;
  changed: boolean;
  dataRoot: string;
  configPath: string;
  backupDir: string | null;
  backedUpFiles: number;
  items: {
    item1_configDeadKeys: {
      configExists: boolean;
      removedKeys: string[];
      removedEmptyParents: string[];
    };
    item2_configLegacySources: {
      migratedToConnectors: string[];
      keptExplicitConnectors: string[];
      sourcesDeleted: boolean;
    };
    item3_runnerFlatPayloads: {
      flatFound: number;
      migrated: number;
      deduplicated: number;
    };
    item4_approvalLegacySweep: {
      sweepFileFound: boolean;
      notifiedEntries: number;
      actionsSettled: number;
      sweepFileRemoved: boolean;
    };
    item5_tasksDeadFields: {
      tasksTotal: number;
      tasksModified: number;
      pipelineRemoved: number;
      mainWorkspaceRemoved: number;
      workspaceKindBackfilled: number;
    };
    item6_sessionsLegacyCleanup: {
      kernelSessionsTotal: number;
      legacySourcePreserved: number;
      backfilledMissingLegacy: number;
      backfilledIds: string[];
      resolutionsFileFound: boolean;
      resolutionsFileRemoved: boolean;
    };
  };
}

function splitLegacySweepKey(key: string, knownSessions: ReadonlySet<string>): { sessionId: string; requestId: string } {
  for (let i = key.indexOf(":"); i >= 0; i = key.indexOf(":", i + 1)) {
    if (knownSessions.has(key.slice(0, i))) return { sessionId: key.slice(0, i), requestId: key.slice(i + 1) };
  }
  const i = key.indexOf(":");
  return i < 0 ? { sessionId: key, requestId: "" } : { sessionId: key.slice(0, i), requestId: key.slice(i + 1) };
}

function readDecisionsBySessionRequest(dataRoot: string): {
  byKey: Map<string, { state: string; choice?: string }>;
  sessions: Set<string>;
} {
  const file = join(dataRoot, "kernel", "decisions.jsonl");
  const byId = new Map<string, any>();
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const d = JSON.parse(line);
        if (plain(d) && typeof d.id === "string") byId.set(d.id, d);
      } catch { /* ignore truncated line in read-only fold */ }
    }
  }
  const byKey = new Map<string, { state: string; choice?: string }>();
  const sessions = new Set<string>();
  for (const d of byId.values()) {
    if (typeof d.sessionId === "string" && d.sessionId) {
      sessions.add(d.sessionId);
      if (typeof d.requestId === "string" && d.requestId) {
        byKey.set(`${d.sessionId}\0${d.requestId}`, { state: String(d.state || ""), choice: d.outcome?.choice });
      }
    }
  }
  return { byKey, sessions };
}

function validIsoOr(raw: unknown, fallback: string): string {
  if (typeof raw === "string" && Number.isFinite(Date.parse(raw))) {
    return new Date(raw).toISOString();
  }
  return fallback;
}

export async function normalizeLocalData(opts: NormalizeOptions = {}): Promise<NormalizeReport> {
  const apply = opts.apply === true;
  const dataRoot = resolve(opts.dataRoot ?? join(REPO_ROOT, "data"));
  const configPath = resolve(opts.configPath ?? join(REPO_ROOT, "config.json"));
  const nowIso = (opts.now ?? new Date()).toISOString();

  if (apply) {
    await assertDaemonStopped(dataRoot, configPath);
  }

  const backups = new BackupManager(dataRoot, nowIso);

  // ---- 第 1 项 & 第 2 项：config.json 废弃键清理 + sources.{lark,github} 合并进 connectors ----
  const removedKeys: string[] = [];
  const removedEmptyParents: string[] = [];
  const migratedToConnectors: string[] = [];
  const keptExplicitConnectors: string[] = [];
  let sourcesDeleted = false;
  const configExists = existsSync(configPath);
  let configChanged = false;

  if (configExists) {
    const rawConfig = JSON.parse(readFileSync(configPath, "utf8"));
    if (!plain(rawConfig)) throw new Error(`${configPath} 根节点必须是 JSON 对象`);
    const nextConfig = structuredClone(rawConfig);

    for (const key of TOP_LEVEL_DEAD_CONFIG_KEYS) {
      if (key in nextConfig) {
        delete nextConfig[key];
        removedKeys.push(key);
      }
    }
    for (const [parentKey, subKeys, pruneIfEmpty] of NESTED_DEAD_CONFIG_KEYS) {
      const parent = nextConfig[parentKey];
      if (!plain(parent)) continue;
      let removedHere = false;
      for (const sub of subKeys) {
        if (sub in parent) {
          delete parent[sub];
          removedKeys.push(`${parentKey}.${sub}`);
          removedHere = true;
        }
      }
      if (pruneIfEmpty && removedHere && Object.keys(parent).length === 0) {
        delete nextConfig[parentKey];
        removedEmptyParents.push(parentKey);
      }
    }

    if ("sources" in nextConfig) {
      if (plain(nextConfig.sources)) {
        for (const id of ["lark", "github"] as const) {
          if (nextConfig.sources[id] === undefined) continue;
          if (nextConfig.connectors?.[id] === undefined) {
            if (!plain(nextConfig.connectors)) nextConfig.connectors = {};
            nextConfig.connectors[id] = structuredClone(nextConfig.sources[id]);
            migratedToConnectors.push(id);
          } else {
            keptExplicitConnectors.push(id);
          }
        }
      }
      delete nextConfig.sources;
      sourcesDeleted = true;
    }

    configChanged = JSON.stringify(nextConfig) !== JSON.stringify(rawConfig);
    if (apply && configChanged) {
      backups.backup(configPath, "config.json");
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileAtomic(configPath, JSON.stringify(nextConfig, null, 2) + "\n", { mode: 0o600 });
    }
  }

  // ---- 第 3 项：Runner 平铺 payload blob 迁入两级 2-hex 分片 ----
  const payloadsDir = join(dataRoot, "runner", "payloads");
  let flatFound = 0;
  let flatMigrated = 0;
  let flatDeduplicated = 0;
  if (existsSync(payloadsDir)) {
    const flatEntries: { name: string; sha256: string }[] = [];
    for (const name of readdirSync(payloadsDir).sort()) {
      const m = FLAT_BLOB_RE.exec(name);
      if (m) flatEntries.push({ name, sha256: m[1]! });
    }
    flatFound = flatEntries.length;
    const touchedShardDirs = new Set<string>();
    const pendingUnlinks: string[] = [];

    for (const entry of flatEntries) {
      const flatFile = join(payloadsDir, entry.name);
      const flatContent = readFileSync(flatFile, "utf8");
      if (sha256Hex(flatContent) !== entry.sha256) {
        throw new Error(`平铺 payload blob 哈希校验失败: ${flatFile}`);
      }
      const shardedFile = runnerBlobPath(dataRoot, "payloads", entry.sha256);
      const alreadyExists = existsSync(shardedFile);
      if (alreadyExists) {
        if (sha256Hex(readFileSync(shardedFile, "utf8")) !== entry.sha256) {
          throw new Error(`目标分片 payload blob 哈希冲突或损坏: ${shardedFile}`);
        }
        flatDeduplicated++;
      } else {
        flatMigrated++;
      }

      if (apply) {
        backups.backup(flatFile, join("data", "runner", "payloads", entry.name));
        const shardDir = dirname(shardedFile);
        mkdirSync(shardDir, { recursive: true, mode: 0o700 });
        chmodSync(shardDir, 0o700);
        if (!alreadyExists) {
          try {
            linkSync(flatFile, shardedFile);
          } catch (e: any) {
            if (e?.code !== "EEXIST") throw e;
          }
          chmodSync(shardedFile, 0o600);
          touchedShardDirs.add(shardDir);
        }
        pendingUnlinks.push(flatFile);
      }
    }

    if (apply && flatEntries.length > 0) {
      for (const dir of touchedShardDirs) fsyncDir(dir);
      for (const flatFile of pendingUnlinks) unlinkSync(flatFile);
      fsyncDir(payloadsDir);
    }
  }

  // ---- 第 4 项：旧 kernel/approval-sweep.json 与遗留 perm:* Action 收敛清理 ----
  const sweepFile = join(dataRoot, "kernel", "approval-sweep.json");
  const sweepFileFound = existsSync(sweepFile);
  let notifiedEntries = 0;
  let actionsSettled = 0;
  let sweepFileRemoved = false;

  if (sweepFileFound) {
    const rawSweep = JSON.parse(readFileSync(sweepFile, "utf8"));
    const notified = plain(rawSweep?.notified) ? rawSweep.notified : {};
    notifiedEntries = Object.keys(notified).length;
    const actionsFile = join(dataRoot, "actions.json");

    if (notifiedEntries > 0 && existsSync(actionsFile)) {
      const rawActions = JSON.parse(readFileSync(actionsFile, "utf8"));
      if (Array.isArray(rawActions)) {
        const nextActions = structuredClone(rawActions);
        const { byKey, sessions } = readDecisionsBySessionRequest(dataRoot);
        for (const [key, entry] of Object.entries(notified)) {
          const { sessionId, requestId } = splitLegacySweepKey(key, sessions);
          if (!requestId) continue;
          const decision = byKey.get(`${sessionId}\0${requestId}`);
          if (decision?.state === "pending") continue;
          const taskId = plain(entry) && typeof entry.taskId === "string" && entry.taskId ? entry.taskId : sessionId;
          const actionId = `perm:${taskId}:${requestId}`;
          for (const act of nextActions) {
            if (plain(act) && act.id === actionId && act.state === "open") {
              act.state = "done";
              act.resolution = decision?.choice === "allow" ? "approved" : decision?.state === "expired" ? "timeout" : "answered";
              act.resolvedAt = nowIso;
              act.updatedAt = nowIso;
              actionsSettled++;
            }
          }
        }
        if (apply && actionsSettled > 0) {
          backups.backup(actionsFile, join("data", "actions.json"));
          writeFileAtomic(actionsFile, JSON.stringify(nextActions, null, 2) + "\n", { mode: 0o600 });
        }
      }
    }

    sweepFileRemoved = true;
    if (apply) {
      backups.backup(sweepFile, join("data", "kernel", "approval-sweep.json"));
      unlinkSync(sweepFile);
      fsyncDir(dirname(sweepFile));
    }
  }

  // ---- 第 5 项：tasks.json 无行为废弃字段（pipeline、mainWorkspace）清理 ----
  const tasksFile = join(dataRoot, "tasks.json");
  let tasksTotal = 0;
  let tasksModified = 0;
  let pipelineRemoved = 0;
  let mainWorkspaceRemoved = 0;
  let workspaceKindBackfilled = 0;
  let parsedTasks: any[] = [];

  if (existsSync(tasksFile)) {
    const rawTasks = JSON.parse(readFileSync(tasksFile, "utf8"));
    if (!Array.isArray(rawTasks)) throw new Error(`${tasksFile} 必须是 JSON 数组`);
    parsedTasks = rawTasks;
    tasksTotal = rawTasks.length;
    const nextTasks = structuredClone(rawTasks);

    for (const task of nextTasks) {
      if (!plain(task)) continue;
      let dirty = false;
      if (task.mainWorkspace === "isolated" && task.workspaceKind === undefined) {
        task.workspaceKind = "scratch";
        workspaceKindBackfilled++;
        dirty = true;
      }
      if ("pipeline" in task) {
        delete task.pipeline;
        pipelineRemoved++;
        dirty = true;
      }
      if ("mainWorkspace" in task) {
        delete task.mainWorkspace;
        mainWorkspaceRemoved++;
        dirty = true;
      }
      if (dirty) tasksModified++;
    }

    if (apply && tasksModified > 0) {
      backups.backup(tasksFile, join("data", "tasks.json"));
      writeFileAtomic(tasksFile, JSON.stringify(nextTasks, null, 2) + "\n", { mode: 0o600 });
    }
  }

  // ---- 第 6 项：历史会话缺失一次性只读补录核验（保持 source="legacy" 不改写）+ 清理 session-migration-resolutions.json ----
  const kernelSessionsFile = join(dataRoot, "kernel", "sessions.json");
  const frozenSessionsFile = join(dataRoot, "sessions.json");
  const resolutionsFile = join(dataRoot, "kernel", "session-migration-resolutions.json");

  let existingSessions: any[] = [];
  if (existsSync(kernelSessionsFile)) {
    const rawStore = JSON.parse(readFileSync(kernelSessionsFile, "utf8"));
    if (!plain(rawStore) || rawStore.schemaVersion !== 1 || !Array.isArray(rawStore.sessions)) {
      throw new Error(`${kernelSessionsFile} 格式非法`);
    }
    existingSessions = rawStore.sessions;
  }

  const knownIds = new Set<string>();
  const knownTaskIds = new Set<string>();
  const byProviderNative = new Map<string, any>();
  let legacySourcePreserved = 0;

  for (const s of existingSessions) {
    if (!plain(s)) continue;
    if (s.source === "legacy") legacySourcePreserved++;
    if (typeof s.id === "string") knownIds.add(s.id);
    if (Array.isArray(s.taskIds)) {
      for (const tid of s.taskIds) if (typeof tid === "string") knownTaskIds.add(tid);
    }
    if (Array.isArray(s.archive?.originalTaskRefs)) {
      for (const tid of s.archive.originalTaskRefs) if (typeof tid === "string") knownTaskIds.add(tid);
    }
    if (typeof s.providerId === "string" && typeof s.nativeRef === "string" && s.nativeRef) {
      byProviderNative.set(`${s.providerId}\0${s.nativeRef}`, s);
    }
    if (typeof s.providerId === "string" && Array.isArray(s.previousRefs)) {
      for (const ref of s.previousRefs) {
        if (typeof ref === "string" && ref) byProviderNative.set(`${s.providerId}\0${ref}`, s);
      }
    }
  }

  const backfilled: any[] = [];
  const registerBackfill = (rec: any) => {
    backfilled.push(rec);
    knownIds.add(rec.id);
    for (const tid of rec.taskIds) knownTaskIds.add(tid);
    if (rec.nativeRef) byProviderNative.set(`${rec.providerId}\0${rec.nativeRef}`, rec);
  };

  if (existsSync(frozenSessionsFile)) {
    const frozen = JSON.parse(readFileSync(frozenSessionsFile, "utf8"));
    if (plain(frozen) && Array.isArray(frozen.sessions)) {
      for (const s of frozen.sessions) {
        if (!plain(s) || typeof s.id !== "string" || !s.id) continue;
        const tids = Array.isArray(s.taskIds) ? s.taskIds.filter((x: unknown): x is string => typeof x === "string" && !!x) : [];
        if (knownIds.has(s.id) || tids.some((tid: string) => knownTaskIds.has(tid))) continue;
        if (typeof s.providerId === "string" && typeof s.nativeRef === "string" && byProviderNative.has(`${s.providerId}\0${s.nativeRef}`)) continue;
        const clone = structuredClone(s);
        clone.source = "legacy";
        registerBackfill(clone);
      }
    }
  }

  for (const t of parsedTasks) {
    if (!plain(t) || typeof t.id !== "string" || !t.id) continue;
    const isEngineTask = Boolean(t.engine)
      || (typeof t.mode === "string" && t.mode.endsWith("-bg"))
      || (typeof t.ccSessionId === "string" && t.ccSessionId.trim().length > 0);
    if (!isEngineTask) continue;
    if (knownIds.has(t.id) || knownTaskIds.has(t.id)) continue;

    const sessionMetaPath = join(dataRoot, "tasks", `${t.id}.session.json`);
    const codexMetaPath = join(dataRoot, "tasks", `${t.id}.codex.json`);
    const metaFiles: string[] = [];
    let sessionMeta: any = null;
    let codexMeta: any = null;
    if (existsSync(sessionMetaPath)) {
      metaFiles.push(`${t.id}.session.json`);
      try { sessionMeta = JSON.parse(readFileSync(sessionMetaPath, "utf8")); } catch {}
    }
    if (existsSync(codexMetaPath)) {
      metaFiles.push(`${t.id}.codex.json`);
      try { codexMeta = JSON.parse(readFileSync(codexMetaPath, "utf8")); } catch {}
    }

    const providerId = t.mode === "codex-bg" || codexMeta
      ? "codex"
      : t.mode === "agy-bg"
        ? "agy"
        : t.mode === "codebuddy-bg"
          ? "codebuddy"
          : t.mode === "pi-bg"
            ? "pi"
            : "claude";

    let nativeRef: string | null = null;
    if (providerId === "codex") {
      const candidate = typeof codexMeta?.rolloutId === "string" ? codexMeta.rolloutId.trim() : "";
      nativeRef = CODEX_UUID_RE.test(candidate) ? candidate : null;
    } else {
      const candidate = typeof sessionMeta?.toolSessionId === "string" && sessionMeta.toolSessionId.trim()
        ? sessionMeta.toolSessionId.trim()
        : typeof t.ccSessionId === "string" && t.ccSessionId.trim()
          ? t.ccSessionId.trim()
          : "";
      nativeRef = candidate || null;
    }

    if (nativeRef) {
      const shared = byProviderNative.get(`${providerId}\0${nativeRef}`);
      if (shared && backfilled.includes(shared)) {
        if (!shared.taskIds.includes(t.id)) shared.taskIds.push(t.id);
        shared.taskIds.sort();
        if (metaFiles.length) {
          shared.legacy ??= { metaFiles: [] };
          for (const mf of metaFiles) if (!shared.legacy.metaFiles.includes(mf)) shared.legacy.metaFiles.push(mf);
          shared.legacy.metaFiles.sort();
        }
        knownTaskIds.add(t.id);
        continue;
      }
      if (shared) {
        // 已在既有 kernel/sessions.json 中按同原生会话存在，不重复创建冲突记录
        continue;
      }
    }

    const rawCwd = (typeof codexMeta?.cwd === "string" && isAbsolute(codexMeta.cwd) && codexMeta.cwd)
      || (typeof t.cwd === "string" && isAbsolute(t.cwd) && t.cwd)
      || (typeof t.projectDir === "string" && isAbsolute(t.projectDir) && t.projectDir)
      || "/";
    const control = sessionMeta?.control === "observing" || sessionMeta?.control === "external"
      ? sessionMeta.control
      : "ownward";
    const stamp = validIsoOr(t.startedAt, nowIso);

    registerBackfill({
      id: t.id,
      providerId,
      nativeRef,
      previousRefs: [],
      cwd: rawCwd,
      control,
      taskIds: [t.id],
      recoverable: Boolean(nativeRef),
      source: "legacy",
      createdAt: stamp,
      updatedAt: stamp,
      legacy: { metaFiles: metaFiles.sort() },
    });
  }

  if (apply && backfilled.length > 0) {
    if (existsSync(kernelSessionsFile)) {
      backups.backup(kernelSessionsFile, join("data", "kernel", "sessions.json"));
    }
    mkdirSync(join(dataRoot, "kernel"), { recursive: true, mode: 0o700 });
    const nextStore = {
      schemaVersion: 1,
      sessions: [...existingSessions, ...backfilled],
    };
    writeFileAtomic(kernelSessionsFile, JSON.stringify(nextStore, null, 2) + "\n", { mode: 0o600 });
  }

  const resolutionsFileFound = existsSync(resolutionsFile);
  let resolutionsFileRemoved = false;
  if (resolutionsFileFound) {
    resolutionsFileRemoved = true;
    if (apply) {
      backups.backup(resolutionsFile, join("data", "kernel", "session-migration-resolutions.json"));
      unlinkSync(resolutionsFile);
      fsyncDir(dirname(resolutionsFile));
    }
  }

  const changed = configChanged
    || flatFound > 0
    || sweepFileRemoved
    || tasksModified > 0
    || backfilled.length > 0
    || resolutionsFileRemoved;

  return {
    dryRun: !apply,
    applied: apply && changed,
    changed,
    dataRoot,
    configPath,
    backupDir: backups.createdDir,
    backedUpFiles: backups.files.length,
    items: {
      item1_configDeadKeys: {
        configExists,
        removedKeys,
        removedEmptyParents,
      },
      item2_configLegacySources: {
        migratedToConnectors,
        keptExplicitConnectors,
        sourcesDeleted,
      },
      item3_runnerFlatPayloads: {
        flatFound,
        migrated: flatMigrated,
        deduplicated: flatDeduplicated,
      },
      item4_approvalLegacySweep: {
        sweepFileFound,
        notifiedEntries,
        actionsSettled,
        sweepFileRemoved,
      },
      item5_tasksDeadFields: {
        tasksTotal,
        tasksModified,
        pipelineRemoved,
        mainWorkspaceRemoved,
        workspaceKindBackfilled,
      },
      item6_sessionsLegacyCleanup: {
        kernelSessionsTotal: existingSessions.length,
        legacySourcePreserved,
        backfilledMissingLegacy: backfilled.length,
        backfilledIds: backfilled.map((s) => s.id),
        resolutionsFileFound,
        resolutionsFileRemoved,
      },
    },
  };
}

export function formatNormalizeSummary(r: NormalizeReport): string {
  const mode = r.dryRun ? "[DRY-RUN（未写盘）]" : r.applied ? "[APPLIED（已原子写入）]" : "[NO-OP（无需变更）]";
  const it = r.items;
  const lines = [
    `${mode} Ownward 本机配置与台账归一化报告`,
    `  dataRoot:   ${r.dataRoot}`,
    `  configPath: ${r.configPath}`,
    ...(r.backupDir ? [`  backupDir:  ${r.backupDir}（备份 ${r.backedUpFiles} 个文件）`] : []),
    `  [第 1 项] config.json 废弃旧键清理：移除 ${it.item1_configDeadKeys.removedKeys.length} 项${it.item1_configDeadKeys.removedKeys.length ? `（${it.item1_configDeadKeys.removedKeys.join(", ")}）` : ""}${it.item1_configDeadKeys.removedEmptyParents.length ? `，收起空父对象 [${it.item1_configDeadKeys.removedEmptyParents.join(", ")}]` : ""}`,
    `  [第 2 项] sources.{lark,github} 合并至 connectors：迁入 ${it.item2_configLegacySources.migratedToConnectors.length} 项${it.item2_configLegacySources.migratedToConnectors.length ? `（${it.item2_configLegacySources.migratedToConnectors.join(", ")}）` : ""}，保留显式 connectors ${it.item2_configLegacySources.keptExplicitConnectors.length} 项${it.item2_configLegacySources.keptExplicitConnectors.length ? `（${it.item2_configLegacySources.keptExplicitConnectors.join(", ")}）` : ""}，删除顶层 sources=${it.item2_configLegacySources.sourcesDeleted}`,
    `  [第 3 项] Runner 平铺 payload 分片迁移：发现平铺 ${it.item3_runnerFlatPayloads.flatFound} 个（迁入 2-hex 子目录 ${it.item3_runnerFlatPayloads.migrated} 个，去重 ${it.item3_runnerFlatPayloads.deduplicated} 个）`,
    `  [第 4 项] 旧 approval-sweep 状态收敛：发现文件=${it.item4_approvalLegacySweep.sweepFileFound}（notified ${it.item4_approvalLegacySweep.notifiedEntries} 条，收敛遗留 perm:* Action ${it.item4_approvalLegacySweep.actionsSettled} 条，删除文件=${it.item4_approvalLegacySweep.sweepFileRemoved}）`,
    `  [第 5 项] tasks.json 无行为字段清理：总任务 ${it.item5_tasksDeadFields.tasksTotal} 条，修改 ${it.item5_tasksDeadFields.tasksModified} 条（删 pipeline ${it.item5_tasksDeadFields.pipelineRemoved} 条、删 mainWorkspace ${it.item5_tasksDeadFields.mainWorkspaceRemoved} 条、补 workspaceKind="scratch" ${it.item5_tasksDeadFields.workspaceKindBackfilled} 条）`,
    `  [第 6 项] 会话库历史核验与迁移台账清理：kernel 会话 ${it.item6_sessionsLegacyCleanup.kernelSessionsTotal} 条（原样保留 source="legacy" ${it.item6_sessionsLegacyCleanup.legacySourcePreserved} 条），一次性补录缺失历史会话 ${it.item6_sessionsLegacyCleanup.backfilledMissingLegacy} 条，删除 session-migration-resolutions.json=${it.item6_sessionsLegacyCleanup.resolutionsFileRemoved}`,
  ];
  return lines.join("\n");
}

function parseArgs(argv: string[]): { apply: boolean; json: boolean; help: boolean; dataRoot?: string; configPath?: string } {
  let apply = false;
  let json = false;
  let help = false;
  let dataRoot: string | undefined;
  let configPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--apply") apply = true;
    else if (arg === "--json") json = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--data-root") {
      dataRoot = argv[++i];
      if (!dataRoot) throw new Error("--data-root 需要目录参数");
    } else if (arg.startsWith("--data-root=")) {
      dataRoot = arg.slice("--data-root=".length);
    } else if (arg === "--config") {
      configPath = argv[++i];
      if (!configPath) throw new Error("--config 需要文件参数");
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return { apply, json, help, dataRoot, configPath };
}

if (import.meta.main) {
  try {
    const parsed = parseArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log(
        [
          "用法: bun scripts/normalize-local-data.ts [--apply] [--data-root <dir>] [--config <file>] [--json]",
          "  默认 dry-run，仅打印计划变更与逐项计数，不修改磁盘；加 --apply 执行备份与原子写入（需先停 daemon）。",
        ].join("\n"),
      );
      process.exit(0);
    }
    const report = await normalizeLocalData({
      apply: parsed.apply,
      dataRoot: parsed.dataRoot,
      configPath: parsed.configPath,
    });
    if (parsed.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatNormalizeSummary(report));
  } catch (error) {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
