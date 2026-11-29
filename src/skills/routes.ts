import { scanSkills, syncSkill, unlinkSkill, type SkillEngineTarget } from "./index.ts";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

export interface SkillsRouteContext {
  homeDir?: string;
  humanWriteDenial?: () => string | null;
}

export async function routeSkills(req: Request, url: URL, ctx: SkillsRouteContext = {}): Promise<Response | null> {
  const p = url.pathname;
  if ((req.method === "GET" && p === "/api/skills") || (req.method === "POST" && p === "/api/skills/scan")) {
    try { return json({ ok: true, ...scanSkills(ctx.homeDir) }); }
    catch (e) { return json({ ok: false, error: { code: "SKILL_SCAN_FAILED", message: String(e instanceof Error ? e.message : e) } }, 500); }
  }
  if (req.method === "POST" && p === "/api/skills/sync") {
    const why = ctx.humanWriteDenial?.() ?? null;
    if (why) return json({ ok: false, error: { code: "HUMAN_ONLY", message: why }, msg: why }, 403);
    try {
      const body = await req.json() as { name?: string; targets?: SkillEngineTarget[]; replaceExisting?: boolean };
      const skill = syncSkill({ name: String(body?.name || ""), targets: body?.targets, replaceExisting: body?.replaceExisting === true }, ctx.homeDir);
      return json({ ok: true, skill, ...scanSkills(ctx.homeDir) });
    } catch (e) {
      return json({ ok: false, error: { code: "SKILL_SYNC_FAILED", message: String(e instanceof Error ? e.message : e) } }, 400);
    }
  }
  if (req.method === "POST" && p === "/api/skills/unlink") {
    const why = ctx.humanWriteDenial?.() ?? null;
    if (why) return json({ ok: false, error: { code: "HUMAN_ONLY", message: why }, msg: why }, 403);
    try {
      const body = await req.json() as { name?: string; targets?: SkillEngineTarget[]; removeManaged?: boolean };
      unlinkSkill({ name: String(body?.name || ""), targets: body?.targets, removeManaged: body?.removeManaged === true }, ctx.homeDir);
      return json({ ok: true, ...scanSkills(ctx.homeDir) });
    } catch (e) {
      return json({ ok: false, error: { code: "SKILL_UNLINK_FAILED", message: String(e instanceof Error ? e.message : e) } }, 400);
    }
  }
  return null;
}
