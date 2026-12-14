// Shift HTTP 路由（/api/shifts CRUD + 立即运行，供 Web 设置与日历直接管理）：
import { listReportDrafts, type ReportDraftStatus } from "../report-drafts.ts";
import { listRoles } from "../roles.ts";
import { shiftService, type ShiftService } from "./service.ts";
import type { ShiftCreateInput, ShiftJob, ShiftUpdateInput } from "./types.ts";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

export interface ShiftLatestDraftSummary {
  jobId: string;
  date: string;
  title: string;
  status: ReportDraftStatus;
  docUrl?: string;
}

function latestDraftsByJob(ctx: ShiftRouteContext, svc: ShiftService): Map<string, ShiftLatestDraftSummary> {
  const out = new Map<string, ShiftLatestDraftSummary>();
  try {
    const runsRoot = ctx.runsRoot ?? svc.draftRunsRoot;
    const dataRoot = ctx.dataRoot ?? svc.dataRoot;
    const drafts = listReportDrafts({
      includeClosed: true,
      dataRoot,
      ...(runsRoot ? { runsRoot } : {}),
    });
    for (const d of drafts) {
      if (out.has(d.jobId)) continue;
      out.set(d.jobId, {
        jobId: d.jobId,
        date: d.date,
        title: d.title,
        status: d.status,
        ...(d.docUrl ? { docUrl: d.docUrl } : {}),
      });
    }
  } catch { /* ignore draft scan failure */ }
  return out;
}

function enrichShift(job: ShiftJob, roleNames: Map<string, string>, draftsByJob: Map<string, ShiftLatestDraftSummary>) {
  const roleName = job.roleId && job.roleId !== "none" ? roleNames.get(job.roleId) : undefined;
  const latestDraft = draftsByJob.get(job.id);
  return {
    ...job,
    ...(roleName ? { roleName } : {}),
    ...(latestDraft ? { latestDraft } : {}),
  };
}

export interface ShiftRouteContext {
  humanWriteDenial?: () => string | null;
  runsRoot?: string;
  dataRoot?: string;
}

export async function routeShifts(req: Request, url: URL, ctx: ShiftRouteContext = {}): Promise<Response | null> {
  const p = url.pathname;
  if (p !== "/api/shifts" && !p.startsWith("/api/shifts/")) return null;

  if (req.method === "GET" && p === "/api/shifts") {
    try {
      const svc = shiftService();
      const roleNames = new Map(listRoles().map((r) => [r.id, r.name]));
      const draftsByJob = latestDraftsByJob(ctx, svc);
      return json({ ok: true, shifts: svc.list().map((j) => enrichShift(j, roleNames, draftsByJob)) });
    } catch (e) {
      return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 500);
    }
  }

  const getItemMatch = /^\/api\/shifts\/([A-Za-z0-9_-]{3,40})$/.exec(p);
  if (req.method === "GET" && getItemMatch) {
    try {
      const svc = shiftService();
      const job = svc.get(getItemMatch[1]!);
      if (!job) return json({ ok: false, msg: "找不到该定时任务" }, 404);
      const roleNames = new Map(listRoles().map((r) => [r.id, r.name]));
      const draftsByJob = latestDraftsByJob(ctx, svc);
      return json({ ok: true, shift: enrichShift(job, roleNames, draftsByJob) });
    } catch (e) {
      return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 500);
    }
  }

  const deny = ctx.humanWriteDenial?.() ?? null;
  if (deny) return json({ ok: false, msg: deny, errorCode: "HUMAN_ONLY" }, 403);

  if (req.method === "POST" && p === "/api/shifts") {
    try {
      const body = await req.json() as ShiftCreateInput;
      const job = shiftService().create(body);
      return json({ ok: true, shift: job });
    } catch (e) {
      return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 400);
    }
  }

  const runMatch = /^\/api\/shifts\/([A-Za-z0-9_-]{3,40})\/run$/.exec(p);
  if (req.method === "POST" && runMatch) {
    try {
      const job = await shiftService().runNow(runMatch[1]!, { manual: true });
      return json({ ok: true, shift: job });
    } catch (e) {
      return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 400);
    }
  }

  const itemMatch = /^\/api\/shifts\/([A-Za-z0-9_-]{3,40})$/.exec(p);
  if (itemMatch) {
    const id = itemMatch[1]!;
    if (req.method === "PATCH" || req.method === "POST") {
      try {
        const body = await req.json() as ShiftUpdateInput;
        const job = shiftService().update(id, body);
        return json({ ok: true, shift: job });
      } catch (e) {
        return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 400);
      }
    }
    if (req.method === "DELETE") {
      try {
        const ok = shiftService().remove(id);
        return ok ? json({ ok: true }) : json({ ok: false, msg: "找不到该定时任务" }, 404);
      } catch (e) {
        return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 500);
      }
    }
  }

  return json({ ok: false, msg: "不支持的 Shift 接口" }, 405);
}
