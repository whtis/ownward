// 新用户开箱引导（Onboarding）：
// 1. 探测与白名单安装 CLI 引擎（agy / claude / codex / codebuddy）；
// 2. 纯本地秒扫本机历史外部对话（~/.claude / ~/.codex / ~/.gemini/antigravity-cli），按 Git 仓库聚合推荐；
// 3. 三档可选沉淀深度：
//    - roles-only：零 Token 秒建项目 Owner 角色 + 授权目录 + 关联历史检索；
//    - distill（推荐）：秒建角色 + 后台精选每项目最近 5 条核心会话与仓库文档，提炼初始 README 与候选记忆（走人工晋升门）；
//    - full：在 distill 基础上将近期最多 10 条历史会话整理写入项目工作日志 log/。
import { appendFileSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync } from "fs";
import { createHash, randomUUID } from "crypto";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join } from "path";
import { probeInstalledClis, type CliProbeSnapshot, type ProbedCliId } from "./config/cli-probe.ts";
import { killProcessByTimeout } from "./process-tree.ts";
import { resolveSpawnCommand } from "./spawn-command.ts";
import { applyConfigPatches, loadSettings, type SettingsFiles } from "./config/index.ts";
import { currentEffectiveEngine } from "./engine-router.ts";
import { fsyncSync, writeFileAtomic } from "./fs-durable.ts";
import { isWithin } from "./path-within.ts";
import { projectDir, projectsDir, scopeDir, type Scope } from "./paths.ts";
import { projectIdentity, type ProjectIdentity } from "./project-identity.ts";
import { isSkeletonReadme } from "./project-knowledge.ts";
import { createProjectCandidate, ensureProjectHome } from "./project-memory.ts";
import { ensureProjectOwner, findProjectOwner, isWithinRoleVault } from "./role-auto.ts";
import { activeVault, listRoles } from "./roles.ts";
import { cfg, DATA, fmt, log } from "./util.ts";

import { indexImportedSessions } from "./onboarding-index.ts";

export type OnboardingDepth = "roles-only" | "distill" | "full";

export interface OnboardingCliSpec {
  id: ProbedCliId;
  label: string;
  enabled: boolean;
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
  pending?: ImportLedger;
  receipts?: Array<{ requestId: string; job: OnboardingJobState }>;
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
  provider: "claude" | "agy" | "codex";
  identity?: ProjectIdentity | null;
  project?: string;
  size?: number;
  firstUser?: string;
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
  {
    id: "pi",
    label: "pi",
    canAutoInstall: true,
    pkg: "@earendil-works/pi-coding-agent",
    installCmd: "npm install -g @earendil-works/pi-coding-agent",
    loginCmd: "pi auth login",
  },
];

interface OnboardingDeps {
  dataDir: () => string;
  probeClis: () => CliProbeSnapshot;
  listObserved: () => Promise<ObservedSessionSummary[]>;
  extractTexts: (ids: string[], maxChars: number) => Promise<string[]>;
  identifyDirs: (dirs: string[]) => Promise<Array<ProjectIdentity | null>>;
  identityOf: (dir: string) => ProjectIdentity | null;
  spawnInstall: (cmd: string[], timeoutMs: number) => Promise<{ code: number; stderr: string }>;
  llmDistill: (prompt: string) => Promise<any | null>;
}

export type ScanRequest = { kind: "sessions" } | { kind: "roots"; dirs: string[] } | { kind: "texts"; ids: string[]; maxChars: number };
function scanInWorker<T>(request: ScanRequest): Promise<T> {
  const worker = new Worker(new URL("./onboarding-scan-worker.ts", import.meta.url).href, { type: "module" });
  return new Promise<T>((resolve, reject) => {
    worker.onmessage = (event) => event.data.error ? reject(new Error(event.data.error)) : resolve(event.data.result);
    worker.onerror = (event) => reject(new Error(event.message));
    worker.postMessage(request);
  }).finally(() => worker.terminate());
}

let discovery: Promise<ObservedSessionSummary[]> | null = null;
function defaultListObserved(): Promise<ObservedSessionSummary[]> {
  discovery ??= scanInWorker<ObservedSessionSummary[]>({ kind: "sessions" }).finally(() => { discovery = null; });
  return discovery;
}

async function defaultSpawnInstall(cmd: string[], timeoutMs: number): Promise<{ code: number; stderr: string }> {
  try {
    const env = { ...process.env, HOME: process.env.HOME || homedir() };
    const proc = Bun.spawn(resolveSpawnCommand(cmd, { env }), {
      stdout: "ignore",
      stderr: "pipe",
      env,
    });
    const timer = setTimeout(() => { killProcessByTimeout(proc); }, timeoutMs);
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
  extractTexts: (ids, maxChars) => scanInWorker({ kind: "texts", ids, maxChars }),
  identifyDirs: (dirs) => scanInWorker({ kind: "roots", dirs }),
  identityOf: (dir) => projectIdentity(dir),
  spawnInstall: defaultSpawnInstall,
  llmDistill: async (prompt) => (await import("./llm.ts")).llmJson(prompt, { timeoutMs: 90_000, quiet: true }),
};

let deps: OnboardingDeps = realDeps;
interface ImportLedger {
  requestId?: string;
  authorized?: ProjectIdentity[];
  dirs: string[];
  prepared: string[];
  finished: string[];
  job: OnboardingJobState;
}

const idleJob: OnboardingJobState = {
  id: "", status: "idle", depth: "distill", totalProjects: 0, doneProjects: 0,
  rolesCreated: 0, rolesExisting: 0, candidatesCreated: 0, logsWritten: 0,
  currentProject: "", message: "", updatedAt: "",
};

let active: Promise<void> | null = null;
let publishJob: ((job: OnboardingJobState) => void) | undefined;

export function useOnboardingForTest(overrides: Partial<OnboardingDeps> | null) {
  deps = overrides ? { ...realDeps, ...overrides } : realDeps;
  if (overrides?.identityOf && !overrides.identifyDirs) deps.identifyDirs = async (dirs) => dirs.map(deps.identityOf);
  publishJob = undefined;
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
      ...(Array.isArray(raw?.receipts) ? { receipts: raw.receipts } : {}),
      ...(raw?.pending?.job?.id && Array.isArray(raw.pending.dirs) ? { pending: raw.pending } : {}),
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
  writeFileAtomic(f, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  return next;
}

export function dismissOnboarding(): OnboardingPersistState {
  return writeOnboardingPersist({ dismissedAt: new Date().toISOString() });
}

export function isOnboardingProviderEnabled(id: ProbedCliId, config: Record<string, any> = cfg): boolean {
  if (id === "claude") return config?.providers?.["claude-code"]?.enabled !== false;
  if (id === "codex") return config?.providers?.codex?.enabled !== false;
  if (id === "agy") return config?.providers?.agy?.enabled === true;
  if (id === "codebuddy") return config?.providers?.codebuddy?.enabled === true;
  if (id === "pi") return config?.providers?.pi?.enabled === true;
  return false;
}

export function buildCliSpecs(probe: CliProbeSnapshot = deps.probeClis(), config: Record<string, any> = cfg): OnboardingCliSpec[] {
  return CLI_DEFS.map((d) => ({
    id: d.id,
    label: d.label,
    enabled: isOnboardingProviderEnabled(d.id, config),
    installed: !!probe[d.id]?.installed,
    bin: probe[d.id]?.bin ?? null,
    canAutoInstall: d.canAutoInstall,
    ...(d.pkg ? { pkg: d.pkg } : {}),
    installCmd: d.installCmd,
    loginCmd: d.loginCmd,
  }));
}

export function onboardingProgress() {
  const { pending, receipts: _receipts, ...state } = readOnboardingPersist();
  return { ok: true, state, job: pending?.job ?? idleJob };
}

export async function scanOnboardingState(welcome = false) {
  const progress = onboardingProgress();
  const engine = currentEffectiveEngine();
  const clis = buildCliSpecs(engine.detectedClis);
  const roles = listRoles({ includeArchived: true });
  const activeRoles = roles.filter((r) => r.status === "active");
  const hideDiscovery = welcome && (progress.state.completedAt || progress.state.dismissedAt || activeRoles.length > 0);
  const sessions = hideDiscovery ? [] : await deps.listObserved();

  const byKey = new Map<string, {
    id: ProjectIdentity;
    sessions: ObservedSessionSummary[];
    providers: Set<ProbedCliId>;
    lastActiveAt: number;
    titles: string[];
  }>();

  const byCwd = new Map<string, ProjectIdentity | null>();
  for (const s of sessions) {
    let id = s.identity;
    if (id === undefined) {
      if (!byCwd.has(s.cwd)) byCwd.set(s.cwd, deps.identityOf(s.cwd));
      id = byCwd.get(s.cwd) ?? null;
    }
    if (!id || isWithinRoleVault(id.root)) continue;
    const key = `${id.scope}:${id.slug}`;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = { id, sessions: [], providers: new Set(), lastActiveAt: 0, titles: [] };
      byKey.set(key, bucket);
    }
    bucket.sessions.push(s);
    bucket.providers.add(s.provider);
    const mtime = Math.floor(s.mtime);
    if (mtime > bucket.lastActiveAt) bucket.lastActiveAt = mtime;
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
    ...onboardingProgress(),
    activeEngine: engine.activeEngine,
    resolvedEngine: engine.resolved,
    clis,
    projects,
    totalSessions: sessions.length,
    existingRolesCount: activeRoles.length,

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
    const home = process.env.HOME || homedir();
    const npmPrefix = process.platform === "win32"
      ? join(process.env.APPDATA || join(home, "AppData", "Roaming"), "npm")
      : join(home, ".npm-global");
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
    let fd: number | undefined;
    try {
      if (!lstatSync(p, { throwIfNoEntry: false })?.isFile()) continue;
      fd = openSync(p, "r");
      const buffer = Buffer.alloc(7200);
      const size = readSync(fd, buffer, 0, buffer.length, 0);
      const content = buffer.subarray(0, size).toString("utf8").trim();
      if (content) parts.push(`--- ${name} ---\n${content.slice(0, 1800)}`);
    } catch { /* optional repository documentation */ } finally { if (fd !== undefined) closeSync(fd); }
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
  ];
  writeFileAtomic(readmePath, lines.join("\n"));
  return true;
}

type Target = { id: ProjectIdentity; roleId: string; sessions: ObservedSessionSummary[] };

async function distillPrompt(target: Target, depth: OnboardingDepth) {
  const maxSessions = depth === "full" ? 8 : 5;
  const picked = target.sessions.slice(0, maxSessions);
  const snippets: string[] = [];
  const texts = await deps.extractTexts(picked.map(s => s.id), depth === "full" ? 3200 : 2400);
  for (const [i, s] of picked.entries()) {
    const text = texts[i] || "";
    if (text.trim().length >= 80) {
      snippets.push(`### 会话 (${s.provider}) ${s.title || s.id}\n${text}`);
    }
  }
  const repoDocs = readRepoDocSnippet(target.id.root);
  if (!snippets.length && !repoDocs) return "";
  return [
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

}

function rejectLink(path: string) {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`项目记忆不能写入软链：${path}`);
}

function importProjectHome(id: ProjectIdentity) {
  const { root } = activeVault();
  if (id.scope) rejectLink(scopeDir(id.scope, root));
  rejectLink(projectsDir(id.scope, root));
  rejectLink(projectDir(id.slug, id.scope, root));
  const home = ensureProjectHome(id.slug, id.scope);
  if (home.ok === false) throw new Error(home.msg);
  for (const name of ["README.md", "_candidates", "log"]) rejectLink(join(home.dir, name));
  return home.dir;
}

async function distillProject(target: Target, ledger: ImportLedger) {
  // A job's saved model output wins over changed transcripts on restart. The content
  // receipt also avoids charging for identical material on a later explicit reimport.
  const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);
  const plans = join(deps.dataDir(), "onboarding-plans");
  const file = join(plans, digest(ledger.job.id + target.id.root) + ".json");
  let plan = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  const depth = ledger.job.depth;
  if (!plan) {
    const prompt = await distillPrompt(target, depth);
    if (!prompt) return { addedCands: 0, addedLogs: 0 };
    const key = digest(prompt);
    if (existsSync(join(plans, key + ".done"))) return { addedCands: 0, addedLogs: 0 };
    const result = await deps.llmDistill(prompt);
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("模型未返回记忆提炼结果");
    plan = { at: ledger.job.updatedAt, key, result };
    mkdirSync(plans, { recursive: true });
    writeFileAtomic(file, JSON.stringify(plan), { mode: 0o600 });
  }
  const receipt = join(plans, plan.key + ".done");
  if (existsSync(receipt)) return { addedCands: 0, addedLogs: 0 };
  const res = plan.result;
  const planDate = plan.at;
  const home = importProjectHome(target.id);
  const overview = typeof res.overview === "string" ? res.overview : "";
  const pitfalls = Array.isArray(res.pitfalls) ? res.pitfalls.filter((x: unknown): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 3) : [];
  if (overview) writeInitialProjectOverview(target.id, overview, pitfalls);

  const cands = Array.isArray(res.candidates) ? res.candidates.slice(0, 4) : [];
  let addedCands = 0;
  for (const c of cands) {
    const text = typeof c?.text === "string" ? c.text.trim() : "";
    const evidence = typeof c?.evidence === "string" ? c.evidence.trim() : "导入自本机历史 CLI 对话";
    if (text.length < 8) continue;
    const candidateId = "onboarding-" + digest(text);
    const candidateFile = join(home, "_candidates", candidateId + ".md");
    rejectLink(candidateFile);
    if (existsSync(candidateFile)) continue;
    const r = createProjectCandidate(target.id.slug, target.id.scope, {
      text: text.slice(0, 900),
      evidence: evidence.slice(0, 1800),
      sourceChatId: "onboarding",
      sourceRoleId: target.roleId,
    }, { candidateId });
    if (r.ok === false) throw new Error(r.msg);
    addedCands++;
  }

  const logs = depth === "full" && Array.isArray(res.logs) ? res.logs.slice(0, 5) : [];
  let addedLogs = 0;
  for (const l of logs) {
    const title = typeof l?.title === "string" ? l.title.trim().slice(0, 50) : "";
    const problem = typeof l?.problem === "string" ? l.problem.trim() : "";
    const solution = typeof l?.solution === "string" ? l.solution.trim() : "";
    if (!title || (!problem && !solution)) continue;
    const marker = "<!-- onboarding:" + digest(title + "\n" + solution) + " -->";
    const entry = [
      marker,
      `## ${fmt(new Date(), "time")} | ${target.id.slug} | ${title}（历史导入）`,
      `- **Problem**: ${problem || "(历史对话导入)"}`,
      `- **Solution**: ${solution || "(见会话记录)"}`,
      "", "",
    ].join("\n");
    const logDir = join(home, "log");
    mkdirSync(logDir, { recursive: true });
    const logFile = join(logDir, `${fmt(new Date(planDate), "date").slice(0, 7)}.md`);
    rejectLink(logFile);
    const fd = openSync(logFile, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      if (readFileSync(fd, "utf8").includes(marker)) continue;
      appendFileSync(fd, entry);
      fsyncSync(fd);
      addedLogs++;
    } finally { closeSync(fd); }
  }

  writeFileAtomic(receipt, "done\n", { mode: 0o600 });
  writeFileAtomic(file, JSON.stringify({ key: plan.key }), { mode: 0o600 });
  return { addedCands, addedLogs };
}

type ImportOptions = { files?: SettingsFiles; onConfigApplied?: () => void };

function authorizeRoots(identities: ProjectIdentity[], opts: ImportOptions) {
  const { snapshot } = loadSettings(opts.files);
  const roots = (snapshot.effective.architecture as { allowedRoots?: string[] })?.allowedRoots;
  const base = Array.isArray(roots) ? roots : [];
  const missing = identities.map((id) => id.root).filter((dir) => !base.some((root) => isWithin(root, dir)));
  if (!missing.length) return;
  applyConfigPatches({
    sourceDigest: snapshot.sourceDigest,
    // 此路径仅追加用户在引导页确认导入的目录，其余授权修改须在设置页逐项审阅。
    confirmations: ["high-risk-setting"],
    patches: [{ op: "set", path: "/architecture/allowedRoots", value: [...new Set([...base, ...missing])] }],
  }, opts.files);
  opts.onConfigApplied?.();
}

function checkpoint(ledger: ImportLedger, patch: Partial<OnboardingJobState>) {
  ledger.job = { ...ledger.job, ...patch, updatedAt: new Date().toISOString() };
  writeOnboardingPersist({ pending: ledger });
  publishJob?.(ledger.job);
}

async function runImport(ledger: ImportLedger, opts: ImportOptions) {
  let identities = ledger.authorized;
  if (!identities) {
    const byRoot = new Map<string, ProjectIdentity>();
    const resolved = await deps.identifyDirs(ledger.dirs);
    for (const [index, id] of resolved.entries()) {
      if (!id || isWithinRoleVault(id.root)) throw new Error(`无效的项目目录：${ledger.dirs[index]}`);
      byRoot.set(id.root, id);
    }
    identities = [...byRoot.values()];
    authorizeRoots(identities, opts);
    ledger.authorized = identities;
    checkpoint(ledger, { totalProjects: identities.length });
  }
  const sessions = await deps.listObserved();
  const targets = [];
  const depth = ledger.job.depth;
  for (const id of identities) {
    if (ledger.finished.includes(id.root)) continue;
    importProjectHome(id);
    const owner = ensureProjectOwner(id);
    if (owner.ok === false) throw new Error(owner.msg);
    const selected = sessions.filter((s) => (s.identity === undefined ? deps.identityOf(s.cwd) : s.identity)?.root === id.root);
    indexImportedSessions(deps.dataDir(), selected.map((s) => ({
      id: s.id, kind: s.provider, projectDir: id.root, cwd: s.cwd, title: s.title,
      mtime: Math.floor(s.mtime), size: s.size ?? 0, firstUser: s.firstUser ?? "", project: s.project || basename(s.cwd), active: false,
    })));
    const first = !ledger.prepared.includes(id.root);
    if (first) ledger.prepared.push(id.root);
    if (depth === "roles-only") ledger.finished.push(id.root);
    checkpoint(ledger, {
      totalProjects: identities.length, doneProjects: ledger.finished.length,
      currentProject: id.label, rolesCreated: ledger.job.rolesCreated + Number(first && owner.created),
      rolesExisting: ledger.job.rolesExisting + Number(first && !owner.created),
    });
    targets.push({ id, roleId: owner.role.id, sessions: selected });
    await Bun.sleep(0);
  }
  if (depth !== "roles-only") {
    for (const target of targets) {
      checkpoint(ledger, { currentProject: target.id.label, message: "正在提炼核心记忆" });
      const { addedCands, addedLogs } = await distillProject(target, ledger);
      ledger.finished.push(target.id.root);
      checkpoint(ledger, {
        doneProjects: ledger.finished.length, candidatesCreated: ledger.job.candidatesCreated + addedCands,
        logsWritten: ledger.job.logsWritten + addedLogs,
      });
    }
  }
  checkpoint(ledger, { status: "done", currentProject: "", message: `已导入 ${ledger.finished.length} 个项目` });
}

function scheduleImport(ledger: ImportLedger, opts: ImportOptions) {
  if (active) return;
  // Return the durable receipt to the HTTP client before the first filesystem scan or Git call.
  active = Bun.sleep(0).then(() => runImport(ledger, opts)).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    checkpoint(ledger, { status: "error", message });
    log(`onboarding import: ${message}`);
  }).finally(() => { active = null; });
}

/** The daemon owns one serial importer. A new process resumes the persisted request. */
export function startOnboardingImports(publish: (job: OnboardingJobState) => void, opts: ImportOptions = {}) {
  publishJob = publish;
  const ledger = readOnboardingPersist().pending;
  if (ledger?.job.status === "running") scheduleImport(ledger, opts);
}

export function importOnboardingProjects(input: { dirs?: unknown; depth?: unknown; requestId?: unknown }, opts: ImportOptions = {}) {
  if (!Array.isArray(input.dirs) || !input.dirs.length || input.dirs.length > 20 ||
      !input.dirs.every((dir) => typeof dir === "string" && dir.length <= 4096 && isAbsolute(dir) && !dir.includes("\0"))) {
    return { ok: false, status: 400, msg: "请勾选 1–20 个有效的项目目录" };
  }
  const dirs = [...new Set(input.dirs as string[])].sort();
  const depth = input.depth === "roles-only" || input.depth === "full" ? input.depth : "distill";
  const requestId = typeof input.requestId === "string" ? input.requestId.slice(0, 100) : undefined;
  const { pending, completedAt, receipts = [] } = readOnboardingPersist();
  const prior = requestId && receipts.find((r) => r.requestId === requestId);
  if (prior) {
    const job = prior.job.id === pending?.job.id ? pending.job : prior.job;
    return { ok: true, status: job.status === "running" ? 202 : 200, job };
  }
  const same = pending && pending.job.depth === depth && JSON.stringify(dirs) === JSON.stringify(pending.dirs);
  if (pending?.job.status === "done" && ((requestId && requestId === pending.requestId) || (!requestId && same))) {
    return { ok: true, status: 200, job: pending.job };
  }
  if (pending?.job.status === "running") {
    if (!same) return { ok: false, status: 409, msg: "上一批项目仍在后台导入" };
    if (requestId && requestId !== pending.requestId) {
      writeOnboardingPersist({ receipts: [...receipts, { requestId, job: pending.job }].slice(-100) });
    }
    scheduleImport(pending, opts);
    return { ok: true, status: 202, job: pending.job };
  }
  const at = new Date().toISOString();
  const ledger: ImportLedger = same && pending.job.status === "error" ? pending : {
    requestId, dirs, prepared: [], finished: [],
    job: { ...idleJob, id: randomUUID(), depth, totalProjects: dirs.length },
  };
  ledger.job = { ...ledger.job, status: "running", message: "正在导入角色与历史会话", updatedAt: at };
  const past = pending && pending !== ledger
    ? receipts.map((r) => r.job.id === pending.job.id ? { ...r, job: pending.job } : r)
    : receipts;
  if (pending?.requestId && pending !== ledger) past.push({ requestId: pending.requestId, job: pending.job });
  writeOnboardingPersist({
    receipts: past.slice(-100),
    completedAt: completedAt ?? at, lastImport: { at, depth, projects: dirs.map((dir) => basename(dir)) }, pending: ledger,
  });
  publishJob?.(ledger.job);
  scheduleImport(ledger, opts);
  return { ok: true, status: 202, job: ledger.job };
}
