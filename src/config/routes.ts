import { applyConfigPatches, defaultConfigFiles, loadSettings, validateSettingsPatches, type SettingsFiles } from "./index.ts";
import { cleanStaleRoleEngines, currentEffectiveEngine } from "../engine-router.ts";
import { resetAllProviderCatalogCaches } from "../provider-catalog.ts";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

function publicValidation(result: ReturnType<typeof validateSettingsPatches>) {
  const { candidateOverrideRaw: _raw, normalizedPatches, ...rest } = result;
  return {
    ...rest,
    normalizedPatches: normalizedPatches.map((patch) =>
      patch.op === "remove" ? patch : ({ ...patch, value: rest.redactedDiff.find((entry) => entry.path === patch.path)?.after })
    ),
  };
}

export interface ConfigRouteContext {
  humanWriteDenial?: () => string | null;
  onApplied?: () => void;
  dataRoot?: string;
}

export async function routeConfig(req: Request, url: URL, files: SettingsFiles = defaultConfigFiles(), ctx: ConfigRouteContext = {}): Promise<Response | null> {
  const p = url.pathname;
  if (req.method === "GET" && (p === "/api/config/schema" || p === "/api/settings/schema")) {
    return json(loadSettings(files).schema);
  }
  if (req.method === "GET" && (p === "/api/config" || p === "/api/settings/effective")) {
    return json(loadSettings(files).snapshot);
  }
  if (req.method === "GET" && p === "/api/settings/operations/current") {
    return json({ operation: null });
  }
  if (req.method === "GET" && p === "/api/settings/operations") {
    return json({ operations: [] });
  }
  if (req.method === "POST" && (p === "/api/config/validate" || p === "/api/settings/validate")) {
    try {
      const body = await req.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: { code: "INVALID_REQUEST", message: "请求体必须是 JSON 对象" } }, 400);
      }
      const result = validateSettingsPatches(body as Record<string, unknown>, files);
      const stale = result.issues.find((issue) => issue.code === "STALE_DIGEST");
      if (stale) return json({ error: { code: "STALE_DIGEST", message: stale.message }, sourceDigest: result.sourceDigest }, 409);
      if (!result.valid) return json({ error: { code: "VALIDATION_FAILED", message: "设置校验失败" }, issues: result.issues, sourceDigest: result.sourceDigest }, 422);
      return json(publicValidation(result));
    } catch (error) {
      return json({ error: { code: "INVALID_REQUEST", message: error instanceof Error ? error.message : String(error) } }, 400);
    }
  }
  if (req.method === "POST" && (p === "/api/config" || p === "/api/settings/apply")) {
    const why = ctx.humanWriteDenial?.() ?? null;
    if (why) return json({ ok: false, error: { code: "HUMAN_ONLY", message: why }, msg: why, errorCode: "HUMAN_ONLY" }, 403);
    try {
      const body = await req.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: { code: "INVALID_REQUEST", message: "请求体必须是 JSON 对象" } }, 400);
      }
      const applied = applyConfigPatches(body as Record<string, unknown>, files, { dataRoot: ctx.dataRoot });
      resetAllProviderCatalogCaches();
      ctx.onApplied?.();
      return json(applied);
    } catch (error: any) {
      const status = typeof error?.status === "number" ? error.status : 400;
      return json({
        ok: false,
        error: { code: error?.code || "CONFIG_APPLY_FAILED", message: String(error?.message || error) },
        ...(error?.issues ? { issues: error.issues } : {}),
        ...(error?.missing ? { missing: error.missing } : {}),
        ...(error?.sourceDigest ? { sourceDigest: error.sourceDigest } : {}),
      }, status);
    }
  }
  if (req.method === "GET" && p === "/api/orchestrator/topics") {
    const { loadTopics } = await import("../orchestrator/topics.ts");
    return json({ ok: true, topics: loadTopics().slice(-50).reverse() });
  }
  if (req.method === "GET" && p === "/api/onboarding/state") {
    const { onboardingProgress, scanOnboardingState } = await import("../onboarding.ts");
    if (url.searchParams.has("progress")) return json(onboardingProgress());
    return json(await scanOnboardingState(url.searchParams.has("welcome")));
  }
  if (req.method === "POST" && p === "/api/onboarding/dismiss") {
    const why = ctx.humanWriteDenial?.() ?? null;
    if (why) return json({ ok: false, error: { code: "HUMAN_ONLY", message: why }, msg: why, errorCode: "HUMAN_ONLY" }, 403);
    const { dismissOnboarding } = await import("../onboarding.ts");
    return json({ ok: true, state: dismissOnboarding() });
  }
  if (req.method === "POST" && p === "/api/onboarding/install-cli") {
    const why = ctx.humanWriteDenial?.() ?? null;
    if (why) return json({ ok: false, error: { code: "HUMAN_ONLY", message: why }, msg: why, errorCode: "HUMAN_ONLY" }, 403);
    const body = await req.json().catch(() => ({})) as { cli?: string };
    const { installOnboardingCli } = await import("../onboarding.ts");
    const res = await installOnboardingCli(String(body?.cli || ""));
    return json(res, res.status);
  }
  if (req.method === "POST" && p === "/api/onboarding/import") {
    const why = ctx.humanWriteDenial?.() ?? null;
    if (why) return json({ ok: false, error: { code: "HUMAN_ONLY", message: why }, msg: why, errorCode: "HUMAN_ONLY" }, 403);
    const body = await req.json().catch(() => ({})) as { dirs?: unknown; depth?: unknown };
    const { importOnboardingProjects } = await import("../onboarding.ts");
    const res = await importOnboardingProjects(body, { files, onConfigApplied: ctx.onApplied });
    return json(res, res.status);
  }
  if (req.method === "GET" && p === "/api/engine/active") {
    return json({ ok: true, ...currentEffectiveEngine() });
  }
  if (req.method === "POST" && p === "/api/engine/active") {
    const why = ctx.humanWriteDenial?.() ?? null;
    if (why) return json({ ok: false, error: { code: "HUMAN_ONLY", message: why }, msg: why, errorCode: "HUMAN_ONLY" }, 403);
    try {
      const body = await req.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ ok: false, msg: "请求体必须是 JSON 对象" }, 400);
      }
      const provider = typeof (body as any).provider === "string" ? (body as any).provider.trim() : "";
      const model = typeof (body as any).model === "string" ? (body as any).model.trim() : "";
      const effort = typeof (body as any).effort === "string" ? (body as any).effort.trim() : "";
      const { snapshot } = loadSettings(files);
      applyConfigPatches({
        sourceDigest: snapshot.sourceDigest,
        patches: [
          { op: "set", path: "/activeEngine/provider", value: provider },
          { op: "set", path: "/activeEngine/model", value: provider ? model : "" },
          { op: "set", path: "/activeEngine/effort", value: provider ? effort : "" },
        ],
      }, files);
      ctx.onApplied?.();
      return json({ ok: true, ...currentEffectiveEngine() });
    } catch (error: any) {
      const status = typeof error?.status === "number" ? error.status : 400;
      return json({ ok: false, msg: String(error?.message || error), ...(error?.issues ? { issues: error.issues } : {}) }, status);
    }
  }
  if (req.method === "POST" && p === "/api/assistant/name") {
    const why = ctx.humanWriteDenial?.() ?? null;
    if (why) return json({ ok: false, error: { code: "HUMAN_ONLY", message: why }, msg: why, errorCode: "HUMAN_ONLY" }, 403);
    try {
      const body = await req.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ ok: false, msg: "请求体必须是 JSON 对象" }, 400);
      }
      const rawName = typeof (body as any).name === "string" ? (body as any).name.replace(/\s+/g, " ").trim().slice(0, 40) : "";
      const { snapshot } = loadSettings(files);
      applyConfigPatches({
        sourceDigest: snapshot.sourceDigest,
        patches: [rawName ? { op: "set", path: "/assistant/name", value: rawName } : { op: "remove", path: "/assistant/name" }],
      }, files);
      ctx.onApplied?.();
      const { assistantName } = await import("../assistant-name.ts");
      return json({ ok: true, assistantName: assistantName() });
    } catch (error: any) {
      const status = typeof error?.status === "number" ? error.status : 400;
      return json({ ok: false, msg: String(error?.message || error), ...(error?.issues ? { issues: error.issues } : {}) }, status);
    }
  }
  if (req.method === "POST" && p === "/api/roles/clean-stale-engines") {
    const why = ctx.humanWriteDenial?.() ?? null;
    if (why) return json({ ok: false, error: { code: "HUMAN_ONLY", message: why }, msg: why, errorCode: "HUMAN_ONLY" }, 403);
    try {
      const body = await req.json().catch(() => ({}));
      const dryRun = !!(body && typeof body === "object" && (body as any).dryRun === true);
      const result = cleanStaleRoleEngines({ dryRun });
      return json({ ok: true, dryRun, ...result });
    } catch (error: any) {
      return json({ ok: false, msg: String(error?.message || error) }, 400);
    }
  }
  return null;
}
