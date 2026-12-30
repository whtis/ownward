// 一方开发工作区路由与目录授权门卫（V4：直接内聚，彻底移除 Vertical Extension Host IPC 间接层）。
import { realpathSync, statSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { listActions, resolveActionExact } from "./actions.ts";
import { releaseIdleAgyPresence } from "./agy-sessions.ts";
import { adoptAccess, addTask, loadTasks, removeTask, startWork, updateTask, type WorkOptions, type WorkTask } from "./dispatch.ts";
import { findFlightRecord } from "./flight-record.ts";
import { listPrs, prAct, prDetail, prDiff, setPrIgnored } from "./github-pr.ts";
import { devSessionCandidates, type ConsumedCandidate } from "./kernel/sessions/dev-candidates.ts";
import { observedProjectMatcher } from "./observed-projects.ts";
import { listRoles } from "./roles.ts";
import { isWithin } from "./path-within.ts";
import { openInEditor, repoAct, repoDiff, repoStatus, repoTurnDiff, repoTurns } from "./repo-panel.ts";
import { adoptedSessionFor, createNewSessionService } from "./session-service.ts";
import { cfg, expandHome, fmt, log } from "./util.ts";

export interface ScopedTaskInput {
  dir: string;
  task: string;
  bg?: boolean;
  codex?: boolean;
  provider?: "claude" | "codex" | "codebuddy" | "agy" | "pi";
  worktree?: boolean;
  model?: string;
  effort?: string;
  permission?: "safe" | "bypass";
  extraDirs?: string[];
  images?: { media_type: string; data: string }[];
  uploadScope?: string;
  role?: string;
  mainRequestId?: string;
  modelInput?: boolean;
}

export interface ScopedTasks {
  startWork(input: ScopedTaskInput): Promise<WorkTask>;
  list(): WorkTask[];
}

export const DEV_DOMAIN_ROUTES = [
  "/api/work",
  "/api/gh/prs",
  "/api/gh/pr",
  "/api/gh/pr/diff",
  "/api/gh/pr/ignore",
  "/api/gh/pr/act",
  "/api/dev/repo",
  "/api/dev/repo/turns",
  "/api/dev/repo/diff",
  "/api/dev/repo/open",
  "/api/dev/repo/act",
  "/api/cc/adopt",
  "/api/flight/open",
] as const;

const DEV_ROUTE_SET = new Set<string>(DEV_DOMAIN_ROUTES);
export function isDevDomainRoute(pathname: string): boolean {
  return DEV_ROUTE_SET.has(pathname);
}

export function canonicalTaskExtraDirs(input: string[] | undefined, primary: string, grant: (dir: string) => string): string[] | undefined {
  if (!input) return undefined;
  const dirs = [...new Set(input.map(grant))].filter((candidate) => candidate !== primary);
  if (dirs.length > 32) throw new Error("VERTICAL_TASK_INPUT_INVALID: 附加目录最多 32 个");
  return dirs;
}

export function scopedTasks(
  roots: string[],
  capabilities: readonly string[] = [],
  internal: Pick<WorkOptions, "comparison" | "isolateNonGit" | "confirmedScope" | "ordinary" | "externalRequest" | "dispatchQueueId" | "shiftJobId" | "shiftRunId"> = {},
): ScopedTasks {
  const allowed = [...new Set(roots.flatMap((r) => {
    try {
      const actual = realpathSync(resolve(expandHome(r)));
      if (!statSync(actual).isDirectory()) throw new Error("not directory");
      return [actual];
    } catch {
      log("dev task root skipped: invalid configured directory");
      return [];
    }
  }))];
  const unavailable = () => Object.assign(new Error("VERTICAL_ROOT_UNAVAILABLE: 没有可用的任务目录"), { code: "VERTICAL_ROOT_UNAVAILABLE" });
  const notGranted = () => Object.assign(new Error("项目目录未授权。请在设置中将目录加入 architecture.allowedRoots"), { code: "VERTICAL_CWD_NOT_GRANTED" });
  const grant = (raw: string) => {
    if (!allowed.length) throw unavailable();
    try {
      const actual = realpathSync(resolve(expandHome(raw.trim())));
      if (!statSync(actual).isDirectory() || !allowed.some((r) => isWithin(r, actual))) throw notGranted();
      return actual;
    } catch (error: any) {
      if (error?.code === "VERTICAL_CWD_NOT_GRANTED") throw error;
      throw notGranted();
    }
  };
  return Object.freeze({
    async startWork(input) {
      const explicitTuple = input?.provider && typeof input.model === "string" && typeof input.effort === "string";
      input = {
        ...input,
        ...(["model", "effort", "permission"] as const).reduce((out, key) => ({
          ...out,
          [key]: typeof input[key] === "string" && input[key]!.trim() === "" ? undefined : typeof input[key] === "string" ? input[key]!.trim() : input[key],
        }), {}),
      };
      const keys = ["dir", "task", "bg", "codex", "provider", "worktree", "model", "effort", "permission", "extraDirs", "images", "uploadScope", "role", "mainRequestId", "modelInput"];
      const imageOk = (image: unknown) => !!image && typeof image === "object" && !Array.isArray(image) && Object.keys(image).every((key) => ["media_type", "data"].includes(key)) && typeof (image as any).media_type === "string" && typeof (image as any).data === "string";
      if (!input || typeof input !== "object" || Object.keys(input).some((k) => !keys.includes(k)) || typeof input.dir !== "string" || typeof input.task !== "string" || !input.task.trim() || input.task.length > 100_000 || ["bg", "codex", "worktree"].some((key) => (input as any)[key] !== undefined && typeof (input as any)[key] !== "boolean") || ["model", "effort"].some((key) => (input as any)[key] !== undefined && typeof (input as any)[key] !== "string") || (input.images !== undefined && (!Array.isArray(input.images) || !input.images.every(imageOk)))) {
        throw new Error("VERTICAL_TASK_INPUT_INVALID");
      }
      if (input.permission !== undefined && !["safe", "bypass"].includes(input.permission)) throw new Error("VERTICAL_TASK_INPUT_INVALID");
      if (input.provider !== undefined && !["claude", "codex", "codebuddy", "agy", "pi"].includes(input.provider)) throw new Error("VERTICAL_TASK_INPUT_INVALID");
      if (input.permission === "bypass" && (!capabilities.includes("tasks:full-access") || cfg.architecture?.allowFullAccess !== true)) {
        throw Object.assign(new Error("SESSION_ACCESS_NOT_GRANTED: 需要开启 architecture.allowFullAccess"), { code: "SESSION_ACCESS_NOT_GRANTED" });
      }
      if (input.extraDirs !== undefined && (!Array.isArray(input.extraDirs) || input.extraDirs.some((x) => typeof x !== "string"))) throw new Error("VERTICAL_TASK_INPUT_INVALID");
      if (input.uploadScope !== undefined && (typeof input.uploadScope !== "string" || !input.uploadScope)) throw new Error("VERTICAL_TASK_INPUT_INVALID");
      if (input.mainRequestId !== undefined && (typeof input.mainRequestId !== "string" || !/^mreq-[0-9a-f-]{12}$/.test(input.mainRequestId))) throw new Error("VERTICAL_TASK_INPUT_INVALID: mainRequestId 形状不对");
      if (input.modelInput !== undefined && typeof input.modelInput !== "boolean") throw new Error("VERTICAL_TASK_INPUT_INVALID: modelInput 只能是布尔");
      if (input.role !== undefined && (typeof input.role !== "string" || !/^(?:auto|none|[a-z0-9][a-z0-9-]{1,39})$/.test(input.role))) throw new Error("VERTICAL_TASK_INPUT_INVALID: role 只能是 auto / none / 角色 id");
      const dir = grant(input.dir);
      let extraDirs = canonicalTaskExtraDirs(input.extraDirs, dir, grant), task = input.task;
      if (input.uploadScope) {
        const U = await import("./session-uploads.ts");
        const { scope, files } = U.sealUploadScope(input.uploadScope);
        if (files.length) {
          const rawUploadDir = U.uploadScopeDir(scope);
          const uploadDir = realpathSync(rawUploadDir);
          if (!task.includes(rawUploadDir) && !task.includes(uploadDir)) task += U.uploadTrailer(files);
          if (input.bg !== false) {
            // 只额外放行经 session-uploads 严格校验落定后的 uploads/<scope>/ 目录，不放宽 architecture.allowedRoots
            const merged = [...new Set([...(extraDirs ?? []), uploadDir])].filter((candidate) => candidate !== dir);
            if (merged.length > 32) throw new Error("VERTICAL_TASK_INPUT_INVALID: 附加目录最多 32 个");
            extraDirs = merged;
          }
        }
      }
      const permission = input.permission ?? (capabilities.includes("tasks:full-access") ? undefined : "safe");
      return startWork(dir, task, {
        ...internal,
        bg: input.bg,
        codex: input.codex,
        provider: input.provider,
        worktree: input.worktree,
        model: explicitTuple ? input.model ?? "" : input.model,
        effort: explicitTuple ? input.effort ?? "" : input.effort,
        permission,
        extraDirs,
        images: input.images,
        role: input.role ?? "auto",
        roleText: input.task,
        ...(input.mainRequestId ? { mainRequestId: input.mainRequestId } : {}),
        ...(input.modelInput !== undefined ? { modelInput: input.modelInput } : {}),
      });
    },
    list: () => structuredClone(loadTasks().filter((task) => {
      try { grant(task.cwd); return true; } catch { return false; }
    })),
  });
}

const adopting = new Map<string, Promise<WorkTask>>();

export async function adoptSessionCandidate(candidate: ConsumedCandidate, expectedRole?: string): Promise<WorkTask> {
  const key = `${candidate.provider}:${candidate.nativeId}`;
  const pending = adopting.get(key);
  if (pending) {
    const task = await pending;
    if (expectedRole && expectedRole !== task.roleId) throw new Error("会话已由其他角色接管");
    return task;
  }
  const work = performAdoption(candidate, expectedRole);
  adopting.set(key, work);
  try { return await work; } finally { adopting.delete(key); }
}

async function performAdoption(candidate: ConsumedCandidate, expectedRole?: string): Promise<WorkTask> {
  const match = observedProjectMatcher(listRoles());
  const role = match(candidate.cwd);
  if (expectedRole && role?.id !== expectedRole) throw new Error("项目角色已改变，请刷新后再接管");
  const providerId = candidate.provider === "codex" ? "codex" : candidate.provider === "agy" ? "agy" : "claude";
  const bound = adoptedSessionFor(providerId, candidate.nativeId);
  if (providerId === "agy" && (!bound || bound.control !== "ownward")) {
    await releaseIdleAgyPresence(candidate.nativeId);
  }
  const reused = bound ? loadTasks().find((t) => t.id === bound.id || bound.taskIds.includes(t.id)) ?? null : null;
  const id = reused?.id ?? `${fmt(new Date(), "date").replaceAll("-", "")}-${Math.random().toString(36).slice(2, 6)}`;
  const mode = candidate.provider === "codex" ? "codex-bg" : candidate.provider === "agy" ? "agy-bg" : "claude-bg";
  if (reused?.roleId && expectedRole && reused.roleId !== expectedRole) throw new Error("会话已由其他角色接管");
  const binding = role ? { roleId: role.id, roleName: role.name, roleScope: role.scope, roleProject: role.primaryProject } : {};
  const task: WorkTask = reused ?? {
    id, ...binding, project: candidate.project, projectDir: candidate.cwd, cwd: candidate.cwd,
    task: `接管 ${candidate.provider}：${candidate.title.slice(0, 80)}`,
    mode, kind: "adopted", engine: true, startedAt: new Date().toISOString(), status: "done", harvested: true,
  };
  if (!reused) await addTask(task);
  try {
    if (candidate.provider === "codex") {
      const providerHomePath = candidate.home === "codex" ? join(homedir(), ".codex") : candidate.home === "codex-alt" ? join(homedir(), ".codex-alt") : "";
      if (!providerHomePath) throw Object.assign(new Error("Codex Provider home 不受支持"), { code: "DEV_SESSION_PROVIDER_HOME_INVALID" });
      await createNewSessionService([candidate.cwd, providerHomePath]).adopt({ taskId: id, providerId: "codex", nativeRef: candidate.nativeId, providerHome: candidate.home, cwd: candidate.cwd, control: "ownward" }, { roots: [candidate.cwd, providerHomePath], access: adoptAccess() });
    } else {
      await createNewSessionService([candidate.cwd]).adopt({ taskId: id, providerId, nativeRef: candidate.nativeId, cwd: candidate.cwd, control: "ownward" }, { roots: [candidate.cwd], access: adoptAccess() });
    }
  } catch (error) {
    if (!reused) await removeTask(id);
    throw error;
  }
  if (reused && !reused.roleId && reused.kind === "adopted" && role) return updateTask(id, binding) ?? task;
  return task;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const message = (error: unknown) => String(error instanceof Error ? error.message : error);

export async function routeDevDomain(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;
  if (req.method === "POST" && p === "/api/work") {
    const roots = Array.isArray(cfg.architecture?.allowedRoots)
      ? cfg.architecture.allowedRoots.filter((x: unknown): x is string => typeof x === "string").map((r) => expandHome(r))
      : [];
    if (!roots.length) {
      return json({ ok: false, code: "DEV_ROOTS_NOT_CONFIGURED", msg: "未配置 architecture.allowedRoots，请先在设置中授权工作目录" }, 403);
    }
    let body: any;
    try { body = await req.json(); } catch { return json({ ok: false, msg: "请求体必须是合法 JSON" }, 400); }
    try {
      const capabilities = cfg.architecture?.allowFullAccess === true ? ["tasks", "tasks:full-access"] : ["tasks"];
      const task = await scopedTasks(roots, capabilities, { ordinary: true }).startWork(body);
      return json({ ok: true, msg: `任务已启动 [${task.id}]`, task });
    } catch (e: any) {
      const code = String(e?.code || "");
      const status = code === "VERTICAL_CWD_NOT_GRANTED" || code === "SESSION_ACCESS_NOT_GRANTED" ? 403 : 400;
      return json({ ok: false, ...(code ? { code, errorCode: code } : {}), msg: message(e) }, status);
    }
  }

  if (p === "/api/gh/prs") try { return json(await listPrs(url.searchParams.get("force") === "1")); } catch (e) { return json({ ok: false, msg: message(e) }, 500); }
  if (p === "/api/gh/pr") try { return json(await prDetail(url.searchParams.get("repo") || "", parseInt(url.searchParams.get("num") || "0", 10))); } catch (e) { return json({ ok: false, msg: message(e) }, 500); }
  if (p === "/api/gh/pr/diff") try { return json({ ok: true, text: await prDiff(url.searchParams.get("repo") || "", parseInt(url.searchParams.get("num") || "0", 10)) }); } catch (e) { return json({ ok: false, msg: message(e) }, 500); }
  if (req.method === "POST" && p === "/api/gh/pr/ignore") {
    const body = await req.json() as { repo: string; num: number; ignore: boolean };
    setPrIgnored(body.repo, body.num, body.ignore);
    if (body.ignore) {
      const tail = `/${body.repo}/pull/${body.num}`;
      for (const action of listActions(true)) {
        if (action.source === "github" && action.ref?.url?.endsWith(tail)) resolveActionExact(action.id, "ignored");
      }
    }
    return json({ ok: true, msg: body.ignore ? "已忽略（不再提醒）" : "已恢复关注" });
  }
  if (req.method === "POST" && p === "/api/gh/pr/act") {
    const body = await req.json() as { repo: string; num: number; action: any; body?: string };
    try { return json({ ok: true, msg: await prAct(body.repo, body.num, body.action, body.body) }); } catch (e) { return json({ ok: false, msg: message(e) }, 400); }
  }

  if (p === "/api/dev/repo") try { return json(await repoStatus(url.searchParams.get("id") || "")); } catch (e) { return json({ ok: false, msg: message(e) }, 400); }
  if (p === "/api/dev/repo/turns") try { return json({ ok: true, turns: await repoTurns(url.searchParams.get("id") || "") }); } catch (e) { return json({ ok: false, msg: message(e) }, 400); }
  if (p === "/api/dev/repo/diff" && url.searchParams.has("turn")) try {
    const d = await repoTurnDiff(url.searchParams.get("id") || "", url.searchParams.get("turn") || "");
    return d ? json({ ok: true, ...d }) : json({ ok: false, errorCode: "TURN_DIFF_UNAVAILABLE", msg: "这一轮没有可比的快照（老任务 / 快照失败 / 工作区已清理），用本任务 diff" }, 400);
  } catch (e) { return json({ ok: false, msg: message(e) }, 400); }
  if (p === "/api/dev/repo/diff") try { return json({ ok: true, text: await repoDiff(url.searchParams.get("id") || "") }); } catch (e) { return json({ ok: false, msg: message(e) }, 400); }
  if (req.method === "POST" && p === "/api/dev/repo/open") {
    const body = await req.json() as { id: string; file?: string };
    try { return json({ ok: true, msg: await openInEditor(body.id, body.file) }); } catch (e) { return json({ ok: false, msg: message(e) }, 400); }
  }
  if (req.method === "POST" && p === "/api/dev/repo/act") {
    const body = await req.json() as { id: string; action: any; msg?: string };
    try { return json({ ok: true, msg: await repoAct(body.id, body.action, body.msg) }); } catch (e) { return json({ ok: false, msg: message(e) }, 400); }
  }

  if (req.method === "POST" && p === "/api/cc/adopt") {
    const body = await req.json() as { id: string; adoptToken?: string; roleId?: string };
    try {
      if (!body.adoptToken) return json({ ok: false, msg: "接管凭证缺失，请刷新会话列表后重试", errorCode: "DEV_SESSION_CANDIDATE_INVALID" }, 400);
      const task = await adoptSessionCandidate(devSessionCandidates.consume(body.adoptToken), body.roleId);
      return json({ ok: true, msg: `已接管 [${task.id}]，可以直接续聊`, task });
    } catch (e) { return json({ ok: false, msg: message(e) }, 400); }
  }

  if (req.method === "POST" && p === "/api/flight/open") {
    const body = await req.json() as { id: string };
    const path = findFlightRecord(body.id || "");
    if (!path) return json({ ok: false, msg: "还没有飞行记录（任务结束后自动生成）" }, 404);
    const uri = `obsidian://open?path=${encodeURIComponent(path)}`;
    if (process.platform === "win32") {
      Bun.spawn(["cmd.exe", "/c", "start", "", uri], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    } else if (process.platform === "darwin") {
      Bun.spawn(["open", uri], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    } else {
      Bun.spawn(["xdg-open", uri], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    }
    return json({ ok: true, msg: "已在 Obsidian 打开飞行记录" });
  }
  return null;
}
