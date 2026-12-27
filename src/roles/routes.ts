// 角色（Role）管理、自动角色预览/创建与候选记忆晋升路由（挂载于 workbench.ts）。
// 整段接管 /api/roles 命名空间：未命中一律显式 404；候选记忆只进 _candidates，promote 保持人工门。
import { realpathSync, statSync } from "fs";
import { resolve } from "path";
import { probeInstalledClis } from "../config/cli-probe.ts";
import { loadTasks } from "../dispatch.ts";
import { providerDefaultsFromConfig, resolveEngineSpec, type ResolveEngineInput } from "../engine-router.ts";
import { isWithin } from "../path-within.ts";
import type { Role } from "../roles.ts";
import { DATA, cfg, expandHome, log } from "../util.ts";
import { json } from "../workbench.ts";

export async function routeRoles(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;
  if (p !== "/api/roles" && !p.startsWith("/api/roles/")) return null;

  const R = await import("../roles.ts");
  const out = (r: any) => json(r, r.ok ? 200 : r.code === "not_found" ? 404 : r.code === "conflict" ? 409 : 400);
  const body = async () => { try { return await req.json(); } catch { return null; } };
  const PM = await import("../project-memory.ts");

  // 角色列表可跨全局引擎切换复用。只预览自动档，手选和实时 activeEngine 由客户端优先展示。
  // 同一次请求共用派发时的 CLI 探测和默认配置，列表滚动刷新也能命中 probe 自身的缓存。
  let draftDefaults: ResolveEngineInput | undefined;
  function draftEngine(role: Role) {
    if (role.conflict || role.status !== "active") return;
    try {
      draftDefaults ??= {
        dispatchDefaults: cfg.dispatch?.defaults,
        providerDefaults: providerDefaultsFromConfig(cfg),
        detectedClis: probeInstalledClis(),
        fillDefaultCodexModel: true,
        codexFallbackModel: cfg.llm?.codexModel,
      };
      const { providerId, model = "", effort = "" } = resolveEngineSpec({ ...draftDefaults, role });
      return { provider: providerId, model, effort };
    } catch {
      // 旧配置无法派发时仍须能查看角色、修正配置。
      return undefined;
    }
  }

  if (req.method === "GET" && p === "/api/roles") {
    const roles = R.listRoles({ includeArchived: url.searchParams.get("archived") === "1" }).map((r) => {
      if (r.conflict || r.status === "archived") return r;
      const projPending = r.type === "project" && r.primaryProject ? PM.countProjectCandidates(r.primaryProject, r.scope) : 0;
      const rolePending = R.countRoleCandidates(r.id);
      return { ...r, draftEngine: draftEngine(r), pendingCandidates: projPending + rolePending };
    });
    return json({
      ok: true, roles, icons: R.ROLE_ICONS, targets: R.PROMOTE_TARGETS,
      types: R.ROLE_TYPES, projectTargets: PM.PROJECT_PROMOTE_TARGETS,
      dispatchRole: true, autoRole: cfg.dispatch?.autoRole !== false,
    });
  }
  if (req.method === "POST" && p === "/api/roles") {
    const b = await body();
    if (b && (b as any).origin === "domain") return json({ ok: false, msg: "领域角色请用「新建领域角色」创建" }, 400);
    return b ? out(R.createRole(b)) : json({ ok: false, msg: "请求体不是 JSON" }, 400);
  }
  // 固定段必须排在 /api/roles/:id 之前
  if (req.method === "GET" && p === "/api/roles/projects") {
    const { ALL_SCOPES, SCOPES_ON, WORK_SCOPE } = await import("../paths.ts");
    const raw = url.searchParams.get("scope");
    const scope = raw === null || raw === "" ? WORK_SCOPE : raw;
    if (!ALL_SCOPES.includes(scope as any)) return json({ ok: false, msg: `scope 不合法（可选：${ALL_SCOPES.join("/") || "留空"}）` }, 400);
    return json({ ok: true, scope, scopesOn: SCOPES_ON, projects: R.listProjectSlugs(scope as any) });
  }
  if (req.method === "GET" && p === "/api/roles/stewards") {
    const { listStewards } = await import("../stewards.ts");
    return json({ ok: true, stewards: await listStewards() });
  }
  if (["/api/roles/resolve", "/api/roles/owner", "/api/roles/cross", "/api/roles/domain", "/api/roles/suggestions", "/api/roles/suggestions/dismiss"].includes(p)) {
    const RA = await import("../role-auto.ts");
    const roots = (cfg.architecture?.allowedRoots ?? []).flatMap((root: string) => {
      try { const a = realpathSync(resolve(expandHome(root))); return statSync(a).isDirectory() ? [a] : []; } catch { return []; }
    });
    const grantDir = (raw: unknown): string | null => {
      if (typeof raw !== "string" || !raw.trim()) return null;
      try { const d = realpathSync(resolve(expandHome(raw.trim()))); return statSync(d).isDirectory() && roots.some((r) => isWithin(r, d)) ? d : null; }
      catch { return null; }
    };
    const denied = (raw: unknown) => json({ ok: false, msg: `目录不存在或不在授权范围（architecture.allowedRoots）内：${String(raw).slice(0, 120)}` }, 403);

    if (req.method === "POST" && p === "/api/roles/resolve") {
      const b = await body() as { dir?: unknown; extraDirs?: unknown; task?: unknown } | null;
      if (!b) return json({ ok: false, msg: "请求体不是 JSON" }, 400);
      const dir = grantDir(b.dir);
      if (!dir) return denied(b.dir);
      const extras: string[] = [];
      for (const raw of Array.isArray(b.extraDirs) ? b.extraDirs.slice(0, 32) : []) {
        const d = grantDir(raw);
        if (!d) return denied(raw);
        if (d !== dir) extras.push(d);
      }
      const task = typeof b.task === "string" ? b.task.slice(0, 4000) : "";
      return json({ ok: true, ...(await RA.previewRoleForDispatch(dir, extras, task)) });
    }
    if (req.method === "POST" && p === "/api/roles/owner") {
      const b = await body() as { dir?: unknown } | null;
      const dir = grantDir(b?.dir);
      if (!dir) return denied(b?.dir);
      const r = RA.ensureOwnerForDir(dir);
      return r.ok ? json({ ...r, msg: r.created ? `已为这个项目生成「${r.role.name}」` : `这个项目已有「${r.role.name}」` }) : out(r);
    }
    if (req.method === "POST" && p === "/api/roles/cross") {
      const b = await body() as { dirs?: unknown; name?: unknown } | null;
      if (!b || !Array.isArray(b.dirs) || b.dirs.length < 2 || b.dirs.length > 20) return json({ ok: false, msg: "dirs 要 2–20 个目录" }, 400);
      const dirs: string[] = [];
      for (const raw of b.dirs) { const d = grantDir(raw); if (!d) return denied(raw); dirs.push(d); }
      const r = RA.crossRoleForDirs(dirs, typeof b.name === "string" ? b.name : undefined);
      return r.ok ? json({ ...r, msg: r.created ? `已建「${r.role.name}」` : `已有「${r.role.name}」同时管这几个项目` }) : out(r);
    }
    if (req.method === "POST" && p === "/api/roles/domain") {
      const b = await body() as { name?: unknown; scope?: unknown; slug?: unknown; description?: unknown; dirs?: unknown } | null;
      if (!b) return json({ ok: false, msg: "请求体不是 JSON" }, 400);
      const dirs: string[] = [];
      for (const raw of Array.isArray(b.dirs) ? b.dirs.slice(0, 20) : []) { const d = grantDir(raw); if (!d) return denied(raw); dirs.push(d); }
      const r = RA.ensureDomainRole({
        name: String(b.name ?? ""), scope: String(b.scope ?? "") as any,
        slug: typeof b.slug === "string" ? b.slug : undefined,
        description: typeof b.description === "string" ? b.description.slice(0, 200) : undefined,
        dirs,
      });
      return r.ok ? json({ ...r, msg: r.created ? `已建领域角色「${r.role.name}」` : `已有领域角色「${r.role.name}」` }) : out(r);
    }
    if (req.method === "GET" && p === "/api/roles/suggestions") {
      const since = Date.now() - 90 * 86400_000;
      const byTask = new Map<string, { dirs: Set<string>; at: string }>();
      for (const t of loadTasks()) {
        if (t.kind === "routine" || t.kind === "evolve" || t.kind === "role-main" || t.kind === "org-main" || !(Date.parse(t.startedAt) > since)) continue;
        byTask.set(t.id, { dirs: new Set([t.projectDir, ...(t.extraDirs ?? [])].filter(Boolean)), at: t.startedAt });
      }
      try {
        const { SessionRepository } = await import("../sessions/repository.ts");
        for (const s of new SessionRepository(DATA).list()) {
          const hit = s.extraDirs?.length ? s.taskIds.map((id) => byTask.get(id)).find(Boolean) : undefined;
          if (hit) for (const d of s.extraDirs ?? []) hit.dirs.add(d);
        }
      } catch (e) { log(`roles: 建议漏掉了会话里追加的目录（会话仓库读不出来）：${e}`); }
      const sources = [...byTask.values()].filter((x) => x.dirs.size >= 2).map((x) => ({ dirs: [...x.dirs], at: x.at }));
      return json({ ok: true, suggestions: RA.crossRoleSuggestions(sources) });
    }
    if (req.method === "POST" && p === "/api/roles/suggestions/dismiss") {
      const b = await body() as { key?: unknown } | null;
      return out(RA.dismissRoleSuggestion(String(b?.key ?? "")));
    }
    return json({ ok: false, msg: `未知的角色接口：${req.method} ${p}` }, 404);
  }

  const roleOne = p.match(/^\/api\/roles\/([\w-]+)$/);
  if (req.method === "GET" && roleOne) {
    const r = R.resolveRole(roleOne[1]);
    if (!r.ok) return out(r);
    const cands = R.listRoleCandidates(r.role.id);
    const org = R.roleOrg(r.role);
    const pc = (r.role.type === "project" && r.role.primaryProject
      ? PM.listProjectCandidates(r.role.primaryProject, r.role.scope)
      : null) as { ok: boolean; candidates?: any[]; msg?: string } | null;
    const PS = r.role.type === "project" && r.role.primaryProject ? await import("../project-status.ts") : null;
    return json({
      ok: true, role: { ...r.role, draftEngine: draftEngine(r.role) }, candidates: cands.ok ? cands.candidates : [], org,
      projectCandidates: pc?.ok ? pc.candidates : [],
      projectCandidatesMsg: pc && !pc.ok ? pc.msg : "",
      autoDecisions: (() => {
        if (r.role.type !== "project" || !r.role.primaryProject) return [];
        const a = PM.listAutoDecisions(r.role.primaryProject, r.role.scope);
        return a.ok ? a.decisions : [];
      })(),
      ...(PS && r.role.primaryProject ? { projectStatus: PS.readProjectStatusSummary(r.role.scope, r.role.primaryProject) } : {}),
    });
  }
  const roleUpdate = p.match(/^\/api\/roles\/([\w-]+)\/update$/);
  if (req.method === "POST" && roleUpdate) {
    const b = await body();
    if (b && (b as any).origin === "domain") {
      const cur = R.getRole(roleUpdate[1]);
      if (!cur || cur.origin !== "domain") return json({ ok: false, msg: "领域角色请用「新建领域角色」创建，不能把现有角色改成领域角色" }, 400);
    }
    return b ? out(R.updateRole(roleUpdate[1], b)) : json({ ok: false, msg: "请求体不是 JSON" }, 400);
  }
  const roleArchive = p.match(/^\/api\/roles\/([\w-]+)\/archive$/);
  if (req.method === "POST" && roleArchive) {
    const b = await body() as { archived?: unknown } | null;
    if (!b || typeof b.archived !== "boolean") {
      return json({ ok: false, msg: "archived 必须显式给 true（归档）或 false（恢复）" }, 400);
    }
    const r = R.archiveRole(roleArchive[1], b.archived);
    return r.ok ? json({ ...r, msg: r.role.status === "archived" ? "已归档" : "已恢复" }) : out(r);
  }
  const roleCands = p.match(/^\/api\/roles\/([\w-]+)\/candidates$/);
  if (req.method === "GET" && roleCands) return out(R.listRoleCandidates(roleCands[1]));
  if (req.method === "POST" && roleCands) {
    const b = await body();
    return b ? out(R.createRoleCandidate(roleCands[1], b)) : json({ ok: false, msg: "请求体不是 JSON" }, 400);
  }
  const candAct = p.match(/^\/api\/roles\/([\w-]+)\/candidates\/([\w-]+)\/(promote|dismiss)$/);
  if (req.method === "POST" && candAct) {
    if (candAct[3] === "dismiss") return out(R.dismissRoleCandidate(candAct[1], candAct[2]));
    const b = await body() as { target?: string } | null;
    return out(R.promoteRoleCandidate(candAct[1], candAct[2], String(b?.target ?? "")));
  }

  const expertOf = (id: string) => {
    const r = R.resolveRole(id);
    if (!r.ok) return r;
    if (r.role.type !== "project" || !r.role.primaryProject) {
      return { ok: false as const, code: "invalid" as const, msg: `角色 ${r.role.id} 是职能负责人，没有主项目（项目候选只属于项目专家）` };
    }
    return { ok: true as const, role: r.role };
  };
  const projCands = p.match(/^\/api\/roles\/([\w-]+)\/project-candidates$/);
  if (projCands) {
    const e = expertOf(projCands[1]);
    if (!e.ok) return out(e);
    if (req.method === "GET") return out(PM.listProjectCandidates(e.role.primaryProject, e.role.scope));
    if (req.method === "POST") {
      const b = await body() as {
        text?: string; evidence?: string; sourceChatId?: string;
        kind?: string; sourceType?: string; sourceDate?: string; sourceId?: string;
        autoTriage?: boolean; confidence?: "high" | "medium" | "low";
        uncertain?: boolean; major?: boolean; lowValue?: boolean; progressUpdate?: boolean;
        dispositionHint?: import("../memory-triage.ts").TriageAction; reason?: string;
      } | null;
      if (!b) return json({ ok: false, msg: "请求体不是 JSON" }, 400);
      if (b.autoTriage === true) {
        const { ingestProjectMemoryItem } = await import("../memory-triage.ts");
        const r = ingestProjectMemoryItem(e.role, b);
        if (r.ok) {
          try { await (await import("../memory.ts")).sweepCandidateReminders(); }
          catch (err) { log("roles: 项目记忆分级处理后刷新提醒失败 " + err); }
          (await import("../server.ts")).broadcastInbox("actions");
        }
        return out(r);
      }
      return out(PM.createProjectCandidate(e.role.primaryProject, e.role.scope, {
        text: b.text, evidence: b.evidence, sourceChatId: b.sourceChatId, sourceRoleId: e.role.id,
        kind: b.kind, sourceType: b.sourceType, sourceDate: b.sourceDate, sourceId: b.sourceId,
      }));
    }
  }
  const projStatusAct = p.match(/^\/api\/roles\/([\w-]+)\/project-status\/(refresh|toggle)$/);
  if (req.method === "POST" && projStatusAct) {
    const e = expertOf(projStatusAct[1]);
    if (!e.ok) return out(e);
    const PS = await import("../project-status.ts");
    const b = await body() as { force?: unknown; paused?: unknown } | null;
    if (projStatusAct[2] === "toggle") {
      if (!b || typeof b.paused !== "boolean") return json({ ok: false, msg: "paused 必须显式给 true（暂停）或 false（开启）" }, 400);
      const r = PS.setProjectStatusPaused(e.role.scope, e.role.primaryProject, b.paused);
      return r.ok ? json({ ...r, projectStatus: PS.readProjectStatusSummary(e.role.scope, e.role.primaryProject) }) : out(r);
    }
    const r = await PS.refreshProjectStatus(e.role.scope, e.role.primaryProject, { manual: true, force: b?.force === true });
    return r.ok ? json({ ...r, projectStatus: r.summary ?? PS.readProjectStatusSummary(e.role.scope, e.role.primaryProject) }) : out(r);
  }
  const projCandBatch = p.match(/^\/api\/roles\/([\w-]+)\/project-candidates\/(dismiss|accept)-batch$/);
  if (req.method === "POST" && projCandBatch) {
    const e = expertOf(projCandBatch[1]);
    if (!e.ok) return out(e);
    const b = await body() as { ids?: unknown } | null;
    if (!b) return json({ ok: false, msg: "请求体不是 JSON" }, 400);
    return out(projCandBatch[2] === "accept"
      ? PM.acceptProjectCandidates(e.role.primaryProject, e.role.scope, b.ids)
      : PM.dismissProjectCandidates(e.role.primaryProject, e.role.scope, b.ids));
  }
  const autoUndo = p.match(/^\/api\/roles\/([\w-]+)\/auto-decisions\/([\w-]+)\/undo$/);
  if (req.method === "POST" && autoUndo) {
    const e = expertOf(autoUndo[1]);
    if (!e.ok) return out(e);
    const res = PM.undoAutoDecision(e.role.primaryProject, e.role.scope, autoUndo[2]);
    if (res.ok) {
      try { (await import("../memory-triage.ts")).markTriageUndoneByAutoId(e.role.scope, autoUndo[2]); }
      catch { /* 台账同步失败不阻断撤销 */ }
    }
    return out(res);
  }
  const projCandAct = p.match(/^\/api\/roles\/([\w-]+)\/project-candidates\/([\w-]+)\/(promote|dismiss)$/);
  if (req.method === "POST" && projCandAct) {
    const e = expertOf(projCandAct[1]);
    if (!e.ok) return out(e);
    if (projCandAct[3] === "dismiss") return out(PM.dismissProjectCandidate(e.role.primaryProject, e.role.scope, projCandAct[2]));
    const b = await body() as { target?: string } | null;
    return out(PM.promoteProjectCandidate(e.role.primaryProject, e.role.scope, projCandAct[2], String(b?.target ?? "")));
  }
  return json({ ok: false, msg: `未知的角色接口：${req.method} ${p}` }, 404);
}
