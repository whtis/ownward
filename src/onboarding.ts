// 新用户开箱引导（Onboarding）：
// 1. 探测与白名单安装 CLI 引擎（agy / claude / codex / codebuddy）；
// 2. 纯本地秒扫本机历史外部对话（~/.claude / ~/.codex / ~/.gemini/antigravity-cli），按 Git 仓库聚合推荐；
// 3. 三档可选沉淀深度：
//    - roles-only：零 Token 秒建项目 Owner 角色 + 授权目录 + 关联历史检索；
//    - distill（推荐）：秒建角色 + 后台精选每项目最近 5 条核心会话与仓库文档，提炼初始 README 与候选记忆（走人工晋升门）；
//    - full：在 distill 基础上将近期最多 10 条历史会话整理写入项目工作日志 log/。
import { existsSync, mkdirSync, readFileSync, appendFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { defaultAllowedRoots } from "./config-roots.ts";
import { probeInstalledClis, type CliProbeSnapshot, type ProbedCliId } from "./config/cli-probe.ts";
import { applyConfigPatches, loadSettings, type SettingsFiles } from "./config/index.ts";
import { currentEffectiveEngine } from "./engine-router.ts";
import { writeFileAtomic } from "./fs-durable.ts";
import { extractObservedConversation } from "./harvest.ts";
import { isWithin } from "./path-within.ts";
import { projectDir, type Scope } from "./paths.ts";
import { projectIdentity, type ProjectIdentity } from "./project-identity.ts";
import { isSkeletonReadme } from "./project-knowledge.ts";
import { createProjectCandidate, ensureProjectHome } from "./project-memory.ts";
import { ensureProjectOwner, findProjectOwner, isWithinRoleVault } from "./role-auto.ts";
import { activeVault, listRoles } from "./roles.ts";
import { DATA, fmt, log } from "./util.ts";

export type OnboardingDepth = "roles-only" | "distill" | "full";

export interface OnboardingCliSpec {
  id: ProbedCliId;
  label: string;
  installed: boolean;
  bin: string | null;
  canAutoInstall: boolean;
  pkg?: string;
  installCmd: string;
  loginCmd: string;
}

export interface DiscoveredProject {
  key: string;
  slug: string;
  scope: Scope;
  label: string;
  dir: string;
  sessionCount: number;
  providers: ProbedCliId[];
  lastActiveAt: number;
  sampleTitles: string[];
  existingRoleId: string | null;
  recommended: boolean;
}

export interface OnboardingPersistState {
  completedAt: string | null;
  dismissedAt: string | null;
  lastImport?: {
    at: string;
    depth: OnboardingDepth;
    projects: string[];
  };
}

export interface OnboardingJobState {
  id: string;
  status: "idle" | "running" | "done" | "error";
  depth: OnboardingDepth;
  totalProjects: number;
  doneProjects: number;
  rolesCreated: number;
  rolesExisting: number;
  candidatesCreated: number;
  logsWritten: number;
  currentProject: string;
  message: string;
  updatedAt: string;
}

export interface ObservedSessionSummary {
  id: string;
  provider: ProbedCliId;
  cwd: string;
  title: string;
  mtime: number;
}

const CLI_DEFS: ReadonlyArray<{
  id: ProbedCliId;
  label: string;
  canAutoInstall: boolean;
  pkg?: string;
  installCmd: string;
  loginCmd: string;
}> = [
  {
    id: "agy",
    label: "Antigravity",
    canAutoInstall: false,
    installCmd: "在 Antigravity 菜单执行 Install 'agy' command in PATH",
    loginCmd: "agy auth login",
  },
  {
    id: "claude",
    label: "Claude Code",
    canAutoInstall: true,
    pkg: "@anthropic-ai/claude-code",
    installCmd: "npm install -g @anthropic-ai/claude-code",
    loginCmd: "claude",
  },
  {
    id: "codex",
    label: "Codex",
    canAutoInstall: true,
    pkg: "@openai/codex",
    installCmd: "npm install -g @openai/codex",
    loginCmd: "codex login",
  },
  {
    id: "codebuddy",
    label: "CodeBuddy",
    canAutoInstall: true,
    pkg: "@tencent-ai/codebuddy-code",
    installCmd: "npm install -g @tencent-ai/codebuddy-code",
    loginCmd: "codebuddy",
  },
];

interface OnboardingDeps {
  dataDir: () => string;
  probeClis: () => CliProbeSnapshot;
  listObserved: () => Promise<ObservedSessionSummary[]>;
  extractSession: (id: string, maxChars: number) => Promise<{ text: string; project: string; cwd: string }>;
  identityOf: (dir: string) => ProjectIdentity | null;
  spawnInstall: (cmd: string[], timeoutMs: number) => Promise<{ code: number; stderr: string }>;
  llmDistill: (prompt: string) => Promise<any | null>;
}

async function defaultListObserved(): Promise<ObservedSessionSummary[]> {
  const [{ listCcSessions }, { listCodexSessions }, { listAgySessions }] = await Promise.all([
    import("./cc-sessions.ts"),
    import("./codex-sessions.ts"),
    import("./agy-sessions.ts"),
  ]);
  const out: ObservedSessionSummary[] = [];
  for (const s of listCcSessions(80)) {
    if (s.cwd) out.push({ id: s.id, provider: "claude", cwd: s.cwd, title: s.title || s.firstUser || "", mtime: s.mtime || 0 });
  }
  for (const s of listCodexSessions(60)) {
    if (s.cwd) out.push({ id: s.id, provider: "codex", cwd: s.cwd, title: s.title || s.firstUser || "", mtime: s.mtime || 0 });
  }
  for (const s of listAgySessions(60)) {
    if (s.cwd) out.push({ id: s.id, provider: "agy", cwd: s.cwd, title: s.title || s.firstUser || "", mtime: s.mtime || 0 });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

async function defaultSpawnInstall(cmd: string[], timeoutMs: number): Promise<{ code: number; stderr: string }> {
  try {
    const proc = Bun.spawn(cmd, {
      stdout: "ignore",
      stderr: "pipe",
      env: { ...process.env, HOME: process.env.HOME || homedir() },
    });
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, timeoutMs);
    const [code, stderrBuf] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text().catch(() => ""),
    ]);
    clearTimeout(timer);
    return { code, stderr: stderrBuf.trim().slice(-400) };
  } catch (e: any) {
    return { code: 127, stderr: String(e?.message || e) };
  }
}

const realDeps: OnboardingDeps = {
  dataDir: () => DATA,
  probeClis: () => probeInstalledClis(),
  listObserved: defaultListObserved,
  extractSession: (id, maxChars) => extractObservedConversation(id, maxChars),
  identityOf: (dir) => projectIdentity(dir),
  spawnInstall: defaultSpawnInstall,
  llmDistill: async (prompt) => (await import("./llm.ts")).llmJson(prompt, { timeoutMs: 90_000, quiet: true }),
};

let deps: OnboardingDeps = realDeps;
let currentJob: OnboardingJobState = {
  id: "",
  status: "idle",
  depth: "distill",
  totalProjects: 0,
  doneProjects: 0,
  rolesCreated: 0,
  rolesExisting: 0,
  candidatesCreated: 0,
  logsWritten: 0,
  currentProject: "",
  message: "",
  updatedAt: "",
};

export function useOnboardingForTest(overrides: Partial<OnboardingDeps> | null) {
  deps = overrides ? { ...realDeps, ...overrides } : realDeps;
  if (!overrides) {
    currentJob = {
      id: "", status: "idle", depth: "distill", totalProjects: 0, doneProjects: 0,
      rolesCreated: 0, rolesExisting: 0, candidatesCreated: 0, logsWritten: 0,
      currentProject: "", message: "", updatedAt: "",
    };
  }
}

function stateFile(): string {
  return join(deps.dataDir(), "onboarding.json");
}

export function readOnboardingPersist(): OnboardingPersistState {
  try {
    const f = stateFile();
    if (!existsSync(f)) return { completedAt: null, dismissedAt: null };
    const raw = JSON.parse(readFileSync(f, "utf8"));
    return {
      completedAt: typeof raw?.completedAt === "string" ? raw.completedAt : null,
      dismissedAt: typeof raw?.dismissedAt === "string" ? raw.dismissedAt : null,
      ...(raw?.lastImport && typeof raw.lastImport === "object" ? { lastImport: raw.lastImport } : {}),
    };
  } catch {
    return { completedAt: null, dismissedAt: null };
  }
}

function writeOnboardingPersist(patch: Partial<OnboardingPersistState>): OnboardingPersistState {
  const next: OnboardingPersistState = { ...readOnboardingPersist(), ...patch };
  const f = stateFile();
  mkdirSync(dirname(f), { recursive: true });
  writeFileAtomic(f, JSON.stringify(next, null, 2) + "\n");
  return next;
}

export function dismissOnboarding(): OnboardingPersistState {
  return writeOnboardingPersist({ dismissedAt: new Date().toISOString() });
}

export function buildCliSpecs(probe: CliProbeSnapshot = deps.probeClis()): OnboardingCliSpec[] {
  return CLI_DEFS.map((d) => ({
    id: d.id,
    label: d.label,
    installed: !!probe[d.id]?.installed,
    bin: probe[d.id]?.bin ?? null,
    canAutoInstall: d.canAutoInstall,
    ...(d.pkg ? { pkg: d.pkg } : {}),
    installCmd: d.installCmd,
    loginCmd: d.loginCmd,
  }));
}

export async function scanOnboardingState() {
  const persist = readOnboardingPersist();
  const engine = currentEffectiveEngine();
  const clis = buildCliSpecs(engine.detectedClis);
  const roles = listRoles({ includeArchived: true });
  const activeRoles = roles.filter((r) => r.status === "active");
  const sessions = await deps.listObserved().catch(() => [] as ObservedSessionSummary[]);

  const byKey = new Map<string, {
    id: ProjectIdentity;
    sessions: ObservedSessionSummary[];
    providers: Set<ProbedCliId>;
    lastActiveAt: number;
    titles: string[];
  }>();

  for (const s of sessions) {
    const id = deps.identityOf(s.cwd);
    if (!id || isWithinRoleVault(id.root)) continue;
    const key = `${id.scope}:${id.slug}`;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = { id, sessions: [], providers: new Set(), lastActiveAt: 0, titles: [] };
      byKey.set(key, bucket);
    }
    bucket.sessions.push(s);
    bucket.providers.add(s.provider);
    if (s.mtime > bucket.lastActiveAt) bucket.lastActiveAt = s.mtime;
    const cleanTitle = String(s.title || "").replace(/\s+/g, " ").trim();
    if (cleanTitle && !cleanTitle.startsWith("(") && bucket.titles.length < 3 && !bucket.titles.includes(cleanTitle)) {
      bucket.titles.push(cleanTitle.slice(0, 48));
    }
  }

  const now = Date.now();
  const sorted = [...byKey.values()].sort((a, b) => {
    if (b.sessions.length !== a.sessions.length) return b.sessions.length - a.sessions.length;
    return b.lastActiveAt - a.lastActiveAt;
  });

  let recCount = 0;
  const projects: DiscoveredProject[] = sorted.slice(0, 20).map((b) => {
    const owner = findProjectOwner(b.id, roles);
    const existingRoleId = owner.active?.id || null;
    const recentEnough = now - b.lastActiveAt < 30 * 86_400_000;
    const recommended = !existingRoleId && recCount < 8 && (b.sessions.length >= 2 || recentEnough);
    if (recommended) recCount++;
    return {
      key: `${b.id.scope}:${b.id.slug}`,
      slug: b.id.slug,
      scope: b.id.scope,
      label: b.id.label || b.id.slug,
      dir: b.id.root,
      sessionCount: b.sessions.length,
      providers: [...b.providers],
      lastActiveAt: b.lastActiveAt,
      sampleTitles: b.titles,
      existingRoleId,
      recommended,
    };
  });

  return {
    ok: true,
    state: persist,
    activeEngine: engine.activeEngine,
    resolvedEngine: engine.resolved,
    clis,
    projects,
    totalSessions: sessions.length,
    existingRolesCount: activeRoles.length,
    job: { ...currentJob },
  };
}

/** 安全白名单安装 CLI：绝不拼接 shell 字符串，优先用免 sudo 的 bun 全局安装，回退 ~/.npm-global */
export async function installOnboardingCli(cliId: string) {
  const def = CLI_DEFS.find((d) => d.id === cliId);
  if (!def || !def.canAutoInstall || !def.pkg) {
    return { ok: false, status: 400, msg: `不支持自动安装该 CLI：${String(cliId).slice(0, 24)}` };
  }
  const bunBin = process.execPath || "bun";
  let res = await deps.spawnInstall([bunBin, "add", "-g", def.pkg], 90_000);
  if (res.code !== 0) {
    const npmPrefix = join(process.env.HOME || homedir(), ".npm-global");
    mkdirSync(npmPrefix, { recursive: true });
    res = await deps.spawnInstall(["npm", "install", "-g", "--prefix", npmPrefix, def.pkg], 90_000);
  }
  const probe = deps.probeClis();
  const clis = buildCliSpecs(probe);
  if (res.code !== 0 && !probe[def.id]?.installed) {
    return {
      ok: false,
      status: 500,
      msg: `安装 ${def.label} 未成功（退出码 ${res.code}）${res.stderr ? `：${res.stderr.slice(0, 140)}` : ""}`,
      clis,
      detectedClis: probe,
    };
  }
  return {
    ok: true,
    status: 200,
    msg: `${def.label} 已安装就绪，如首次使用请在终端完成登录`,
    cli: clis.find((c) => c.id === def.id)!,
    clis,
    detectedClis: probe,
  };
}

function readRepoDocSnippet(repoDir: string): string {
  const parts: string[] = [];
  for (const name of ["AGENTS.md", "CLAUDE.md", "README.md", "package.json"]) {
    const p = join(repoDir, name);
    if (!existsSync(p)) continue;
    try {
      const content = readFileSync(p, "utf8").trim();
      if (content) parts.push(`--- ${name} ---\n${content.slice(0, 1800)}`);
    } catch {}
    if (parts.length >= 2) break;
  }
  return parts.join("\n\n").slice(0, 3200);
}

function writeInitialProjectOverview(id: ProjectIdentity, overview: string, pitfalls: string[]) {
  const { root } = activeVault();
  const readmePath = join(projectDir(id.slug, id.scope, root), "README.md");
  if (existsSync(readmePath)) {
    try {
      const cur = readFileSync(readmePath, "utf8");
      if (!isSkeletonReadme(cur)) return false; // 已有人工维护内容，绝不覆盖
    } catch { return false; }
  }
  const cleanOverview = overview.trim();
  if (!cleanOverview) return false;
  const date = fmt(new Date(), "date");
  const lines = [
    "---",
    "type: project_memory",
    `project: ${id.slug}`,
    ...(id.scope ? [`scope: ${id.scope}`] : []),
    `updated_at: ${date}`,
    "---",
    "",
    `# ${id.label || id.slug}`,
    "",
    "## 现状",
    cleanOverview,
    "",
    "## 已知陷阱",
    ...(pitfalls.length ? pitfalls.map((p) => `- ${p.replace(/^[-*]\s*/, "").trim()}`) : []),
    "",
    "## 决策",
    "",
  ];
  writeFileAtomic(readmePath, lines.join("\n"));
  return true;
}

async function runDistillJob(
  jobId: string,
  targets: Array<{ id: ProjectIdentity; roleId: string; sessions: ObservedSessionSummary[] }>,
  depth: OnboardingDepth,
) {
  const maxSessions = depth === "full" ? 8 : 5;
  for (const target of targets) {
    if (currentJob.id !== jobId) return;
    currentJob = {
      ...currentJob,
      currentProject: target.id.label || target.id.slug,
      message: `正在提炼 ${target.id.label || target.id.slug}…`,
      updatedAt: new Date().toISOString(),
    };
    try {
      const picked = target.sessions.slice(0, maxSessions);
      const snippets: string[] = [];
      for (const s of picked) {
        const ex = await deps.extractSession(s.id, depth === "full" ? 3200 : 2400).catch(() => ({ text: "", project: "", cwd: "" }));
        if (ex.text.trim().length >= 80) {
          snippets.push(`### 会话 (${s.provider}) ${s.title || s.id}\n${ex.text}`);
        }
      }
      const repoDocs = readRepoDocSnippet(target.id.root);
      if (!snippets.length && !repoDocs) {
        currentJob = { ...currentJob, doneProjects: currentJob.doneProjects + 1, updatedAt: new Date().toISOString() };
        continue;
      }
      const prompt = [
        "你是代码仓库长期记忆整理助手。请根据该项目的文档片段与近期真实开发对话，提炼项目现状、关键避坑约定和历史工作摘要。",
        "输出严格 JSON（不要代码块）：",
        "{",
        '  "overview": "<2-4句话概括项目核心职责、技术栈与近期推进重点，不超过260字>",',
        '  "pitfalls": ["<关键边界或已知陷阱，最多3条，每条不超过80字>"],',
        '  "candidates": [',
        '    {"text": "<值得长期记住的架构约定、测试门禁或排障铁律，不超过180字>", "evidence": "<来自哪次会话或文档的依据，不超过120字>"}',
        "  ],",
        '  "logs": [',
        '    {"title": "<简短改动标题，<=20字>", "problem": "<背景或问题>", "solution": "<关键实现与结论>"}',
        "  ]",
        "}",
        `要求：candidates 精选 1-3 条真正高价值的长期约定（宁缺毋滥）；logs 提炼 ${depth === "full" ? "2-5" : "1-2"} 条代表性推进记录。`,
        "",
        `项目：${target.id.label || target.id.slug} (${target.id.root})`,
        ...(repoDocs ? ["", "=== 仓库文档片段 ===", repoDocs] : []),
        ...(snippets.length ? ["", "=== 近期开发会话 ===", snippets.join("\n\n").slice(0, 14_000)] : []),
      ].join("\n");

      const res = await deps.llmDistill(prompt);
      if (res && typeof res === "object") {
        const overview = typeof res.overview === "string" ? res.overview : "";
        const pitfalls = Array.isArray(res.pitfalls) ? res.pitfalls.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 3) : [];
        if (overview) writeInitialProjectOverview(target.id, overview, pitfalls);

        const cands = Array.isArray(res.candidates) ? res.candidates.slice(0, 4) : [];
        let addedCands = 0;
        for (const c of cands) {
          const text = typeof c?.text === "string" ? c.text.trim() : "";
          const evidence = typeof c?.evidence === "string" ? c.evidence.trim() : "导入自本机历史 CLI 对话";
          if (text.length < 8) continue;
          const r = createProjectCandidate(target.id.slug, target.id.scope, {
            text: text.slice(0, 900),
            evidence: evidence.slice(0, 1800),
            sourceChatId: "onboarding",
            sourceRoleId: target.roleId,
          });
          if (r.ok) addedCands++;
        }

        const logs = Array.isArray(res.logs) ? res.logs.slice(0, depth === "full" ? 5 : 2) : [];
        let addedLogs = 0;
        for (const l of logs) {
          const title = typeof l?.title === "string" ? l.title.trim().slice(0, 50) : "";
          const problem = typeof l?.problem === "string" ? l.problem.trim() : "";
          const solution = typeof l?.solution === "string" ? l.solution.trim() : "";
          if (!title || (!problem && !solution)) continue;
          const entry = [
            `## ${fmt(new Date(), "time")} | ${target.id.slug} | ${title}（历史导入）`,
            `- **Problem**: ${problem || "(历史对话导入)"}`,
            `- **Solution**: ${solution || "(见会话记录)"}`,
            "", "",
          ].join("\n");
          const logDir = join(projectDir(target.id.slug, target.id.scope, activeVault().root), "log");
          mkdirSync(logDir, { recursive: true });
          appendFileSync(join(logDir, `${fmt(new Date(), "date").slice(0, 7)}.md`), entry, "utf8");
          addedLogs++;
        }

        currentJob = {
          ...currentJob,
          doneProjects: currentJob.doneProjects + 1,
          candidatesCreated: currentJob.candidatesCreated + addedCands,
          logsWritten: currentJob.logsWritten + addedLogs,
          updatedAt: new Date().toISOString(),
        };
      } else {
        currentJob = { ...currentJob, doneProjects: currentJob.doneProjects + 1, updatedAt: new Date().toISOString() };
      }
    } catch (e) {
      log(`onboarding distill error [${target.id.slug}]: ${String((e as Error)?.message || e)}`);
      currentJob = { ...currentJob, doneProjects: currentJob.doneProjects + 1, updatedAt: new Date().toISOString() };
    }
  }
  if (currentJob.id === jobId) {
    currentJob = {
      ...currentJob,
      status: "done",
      currentProject: "",
      message: `已完成 ${currentJob.doneProjects} 个项目的记忆沉淀（新增 ${currentJob.candidatesCreated} 条候选记忆）`,
      updatedAt: new Date().toISOString(),
    };
  }
}

export async function importOnboardingProjects(
  input: { dirs?: unknown; depth?: unknown },
  opts: { files?: SettingsFiles; onConfigApplied?: () => void } = {},
) {
  const rawDirs = Array.isArray(input.dirs) ? input.dirs.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  const depth: OnboardingDepth = input.depth === "roles-only" || input.depth === "full" ? input.depth : "distill";
  if (!rawDirs.length) {
    return { ok: false, status: 400, msg: "请至少勾选一个要导入的项目目录" };
  }

  const seen = new Set<string>();
  const identities: ProjectIdentity[] = [];
  for (const d of rawDirs.slice(0, 20)) {
    const id = deps.identityOf(d);
    if (!id || isWithinRoleVault(id.root)) continue;
    const key = `${id.scope}:${id.slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    identities.push(id);
  }
  if (!identities.length) {
    return { ok: false, status: 400, msg: "所选目录不是有效的 Git 代码仓库" };
  }

  // 自动将用户显式勾选的仓库目录纳入 allowedRoots，保证导入后立即可派发任务
  try {
    const { snapshot } = loadSettings(opts.files);
    const configuredRoots = Array.isArray((snapshot.effective as any)?.architecture?.allowedRoots)
      ? ((snapshot.effective as any).architecture.allowedRoots as string[])
      : [];
    const baseRoots = configuredRoots.length ? configuredRoots : defaultAllowedRoots(join(import.meta.dir, ".."));
    const missingRoots = identities
      .map((id) => id.root)
      .filter((r) => !baseRoots.some((allowed) => isWithin(allowed, r)));
    if (missingRoots.length) {
      const mergedRoots = [...new Set([...baseRoots, ...missingRoots])];
      applyConfigPatches({
        sourceDigest: snapshot.sourceDigest,
        patches: [{ op: "set", path: "/architecture/allowedRoots", value: mergedRoots }],
      }, opts.files);
      opts.onConfigApplied?.();
    }
  } catch (e) {
    log(`onboarding allowedRoots update skipped: ${String((e as Error)?.message || e)}`);
  }

  const allSessions = await deps.listObserved().catch(() => [] as ObservedSessionSummary[]);
  let rolesCreated = 0;
  let rolesExisting = 0;
  const distillTargets: Array<{ id: ProjectIdentity; roleId: string; sessions: ObservedSessionSummary[] }> = [];

  for (const id of identities) {
    ensureProjectHome(id.slug, id.scope);
    const r = ensureProjectOwner(id);
    if (!r.ok) continue;
    if (r.created) rolesCreated++; else rolesExisting++;
    const projSessions = allSessions.filter((s) => {
      const sid = deps.identityOf(s.cwd);
      return sid && sid.scope === id.scope && sid.slug === id.slug;
    });
    distillTargets.push({ id, roleId: r.role.id, sessions: projSessions });
  }

  const nowIso = new Date().toISOString();
  writeOnboardingPersist({
    completedAt: nowIso,
    lastImport: { at: nowIso, depth, projects: identities.map((x) => x.slug) },
  });

  const jobId = `ob-${Date.now().toString(36)}`;
  if (depth === "roles-only" || !distillTargets.length) {
    currentJob = {
      id: jobId,
      status: "done",
      depth,
      totalProjects: distillTargets.length,
      doneProjects: distillTargets.length,
      rolesCreated,
      rolesExisting,
      candidatesCreated: 0,
      logsWritten: 0,
      currentProject: "",
      message: `已就绪：新建 ${rolesCreated} 个项目角色${rolesExisting ? `（${rolesExisting} 个已存在）` : ""}`,
      updatedAt: nowIso,
    };
    return { ok: true, status: 200, rolesCreated, rolesExisting, job: { ...currentJob } };
  }

  currentJob = {
    id: jobId,
    status: "running",
    depth,
    totalProjects: distillTargets.length,
    doneProjects: 0,
    rolesCreated,
    rolesExisting,
    candidatesCreated: 0,
    logsWritten: 0,
    currentProject: distillTargets[0]?.id.label || distillTargets[0]?.id.slug || "",
    message: `已建好角色，正在后台提炼 ${distillTargets.length} 个项目的核心记忆…`,
    updatedAt: nowIso,
  };
  void runDistillJob(jobId, distillTargets, depth);

  return { ok: true, status: 200, rolesCreated, rolesExisting, job: { ...currentJob } };
}
