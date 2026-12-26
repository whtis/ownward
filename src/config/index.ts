import { createHash } from "crypto";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { ensureApiToken } from "../api-token.ts";
import { validateLarkBotBindings } from "../lark-bots.ts";
import { LLM_ENGINES } from "../llm.ts";
import { ROLE_ENGINES } from "../role-engine.ts";
import { MODEL_ID_RE, effortsForProvider, defaultCodexModel, isAgyEffort, isAgyModelEffortPair, isCodexModelEffortPair, isPiEffort, isPiModelEffortPair } from "../session-options.ts";
import { CONFIG_ROOT, DATA, envConfigOverlayFile, ROOT, mergeDeep, reloadConfig, writeFileAtomic } from "../util.ts";
import { probeInstalledClis, type CliProbeSnapshot } from "./cli-probe.ts";
import { buildSettingsSchema, type SettingRisk, type SettingSchemaNode, type SettingsSchema } from "./schema.ts";

export * from "./schema.ts";
export * from "./cli-probe.ts";

export type SettingsPatch = { op: "set"; path: string; value: unknown } | { op: "remove"; path: string };
export type SettingsIssue = { path: string; code: string; message: string };
export type SettingSource = "default" | "override";

export interface SettingsSnapshot {
  schemaVersion: number;
  sourceDigest: string;
  effective: Record<string, unknown>;
  override: Record<string, unknown>;
  provenance: Record<string, SettingSource>;
  detectedClis: CliProbeSnapshot;
}

export interface SettingsFiles {
  defaultFile: string;
  overrideFile: string;
  /** 共存模式（compatV3）下 V4 专属增量覆盖文件，写入时不修改 overrideFile（V3 config.json）。 */
  overlayFile?: string;
}

export interface SettingsDiffEntry {
  path: string;
  before: unknown;
  after: unknown;
  risk: SettingRisk;
}

export interface SettingsValidationResult {
  valid: boolean;
  issues: SettingsIssue[];
  sourceDigest: string;
  normalizedPatches: SettingsPatch[];
  redactedDiff: SettingsDiffEntry[];
  risk: { level: SettingRisk; approvalRequired: boolean; confirmations: string[] };
  restartRequired: boolean;
  candidateOverride?: Record<string, unknown>;
  candidateOverrideRaw?: Record<string, unknown>;
}

export function defaultConfigFiles(): SettingsFiles {
  const overlayFile = envConfigOverlayFile();
  return {
    defaultFile: join(ROOT, "config.default.json"),
    overrideFile: join(CONFIG_ROOT, "config.json"),
    ...(overlayFile ? { overlayFile } : {}),
  };
}

export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${stable(child)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function parseSettingsFile(path: string, optional = false): Record<string, any> {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("根节点必须是对象");
    return value;
  } catch (error: any) {
    if (optional && error?.code === "ENOENT") return {};
    throw new Error(`${path} 解析失败：${error?.message ?? error}`);
  }
}

const SENSITIVE_KEY = /(?:password|secret|token|api[-_]?key|credential)/i;
function redact(value: unknown, keyHint?: string): unknown {
  if (keyHint && SENSITIVE_KEY.test(keyHint) && typeof value === "string" && value) return "••••••••";
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redact(v, k)]));
  }
  return value;
}

function escapePointer(value: string) { return value.replaceAll("~", "~0").replaceAll("/", "~1"); }
function walkLeaves(value: unknown, prefix = "", output: string[] = []): string[] {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) walkLeaves(child, `${prefix}/${escapePointer(key)}`, output);
  } else if (prefix) {
    output.push(prefix);
  }
  return output;
}

function provenance(defaults: Record<string, any>, local: Record<string, any>): Record<string, SettingSource> {
  const result: Record<string, SettingSource> = {};
  for (const path of walkLeaves(defaults)) result[path] = "default";
  for (const path of walkLeaves(local)) result[path] = "override";
  return result;
}

export function loadSettings(files: SettingsFiles = defaultConfigFiles()): { schema: SettingsSchema; snapshot: SettingsSnapshot } {
  const defaults = parseSettingsFile(files.defaultFile), baseLocal = parseSettingsFile(files.overrideFile, true);
  const overlay = files.overlayFile ? parseSettingsFile(files.overlayFile, true) : {};
  const mergedLocal = files.overlayFile ? mergeDeep(baseLocal, overlay) : baseLocal;
  const schema = buildSettingsSchema(defaults);
  const effectiveRaw = mergeDeep(defaults, mergedLocal);
  const digestPayload = files.overlayFile ? { defaults, local: baseLocal, overlay } : { defaults, local: baseLocal };
  return {
    schema,
    snapshot: {
      schemaVersion: schema.version,
      sourceDigest: createHash("sha256").update(stable(digestPayload)).digest("hex"),
      effective: redact(effectiveRaw) as Record<string, unknown>,
      override: redact(files.overlayFile ? overlay : baseLocal) as Record<string, unknown>,
      provenance: provenance(defaults, mergedLocal),
      detectedClis: probeInstalledClis({ config: effectiveRaw }),
    },
  };
}

function tokens(path: string): string[] | null {
  if (path === "" || !path.startsWith("/")) return null;
  try { return path.slice(1).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~")); } catch { return null; }
}

function schemaAt(schema: SettingsSchema, parts: string[]): SettingSchemaNode | undefined {
  let current: SettingSchemaNode | undefined;
  let children = schema.nodes;
  for (const part of parts) { current = children[part]; if (!current) return; children = current.children ?? {}; }
  return current;
}

function valueAt(root: unknown, parts: string[]): { exists: boolean; value?: unknown } {
  let current = root;
  for (const part of parts) {
    if (!current || typeof current !== "object" || Array.isArray(current) || !Object.prototype.hasOwnProperty.call(current, part)) return { exists: false };
    current = (current as Record<string, unknown>)[part];
  }
  return { exists: true, value: current };
}

function validateEnginePair(
  prefix: string,
  spec: { provider?: unknown; model?: unknown; effort?: unknown },
  effective: any,
  issues: SettingsIssue[],
  keys: { model: string; effort: string } = { model: "model", effort: "effort" },
) {
  const provider = String(spec?.provider ?? ""), model = String(spec?.model ?? ""), effort = String(spec?.effort ?? "");
  const modelPath = `${prefix}/${keys.model}`, effortPath = `${prefix}/${keys.effort}`;
  if (!provider && effort) issues.push({ path: effortPath, code: "VALUE", message: "未选择引擎时不能设置思考深度" });
  else if (provider === "codex") {
    if (model === "default") issues.push({ path: modelPath, code: "VALUE", message: "请选择具体 Codex 模型或留空" });
    else if (effort && !isCodexModelEffortPair(model || effective?.providers?.codex?.defaultModel || defaultCodexModel(effective?.llm?.codexModel), effort)) {
      issues.push({ path: effortPath, code: "VALUE", message: "Codex 模型与思考深度组合不受支持" });
    }
  } else if (provider === "agy") {
    if (effort && (!isAgyEffort(effort) || !isAgyModelEffortPair(model || undefined, effort))) {
      issues.push({ path: effortPath, code: "VALUE", message: "Antigravity 模型与思考深度组合不受支持" });
    }
  } else if (provider === "pi") {
    if (effort && (!isPiEffort(effort) || !isPiModelEffortPair(model || undefined, effort))) {
      issues.push({ path: effortPath, code: "VALUE", message: "pi 模型与思考深度组合不受支持" });
    }
  } else if ((provider === "claude" || provider === "codebuddy") && effort && !effortsForProvider(provider).some((e) => e === effort)) {
    issues.push({ path: effortPath, code: "VALUE", message: `${provider} 思考深度不受支持` });
  }
}

const MODEL_SETTING_PATHS: ReadonlySet<string> = new Set([
  "/activeEngine/model",
  "/dispatch/defaults/model",
  "/assistant/model",
  "/llm/claudeModel",
  "/llm/codexModel",
  "/llm/agyModel",
  "/llm/codebuddyModel",
  "/llm/roleMatchModel",
  "/providers/claude-code/defaultModel",
  "/providers/codex/defaultModel",
  "/providers/agy/defaultModel",
  "/providers/pi/defaultModel",
]);

function validateNode(value: unknown, spec: SettingSchemaNode, path: string, issues: SettingsIssue[]) {
  const actual = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (actual !== spec.type) { issues.push({ path, code: "TYPE", message: `需要 ${spec.type}，实际为 ${actual}` }); return; }
  if (typeof value === "number" && !Number.isFinite(value)) issues.push({ path, code: "VALUE", message: "必须是有限数字" });
  if (path === "/dashboard/port" && ((value as number) % 1 !== 0 || (value as number) < 1 || (value as number) > 65_535)) {
    issues.push({ path, code: "VALUE", message: "端口必须是 1–65535 的整数" });
  }
  if (path === "/dashboard/listen" && value !== "local" && value !== "all") issues.push({ path, code: "VALUE", message: "监听范围只能是 local 或 all" });
  if ((path === "/dispatch/defaults/provider" || path === "/activeEngine/provider") && value !== "" && !ROLE_ENGINES.some((engine) => engine === value)) {
    issues.push({ path, code: "VALUE", message: `引擎只能是 ${ROLE_ENGINES.join(" / ")}` });
  }
  if (path === "/assistant/provider" && value !== "" && !(LLM_ENGINES as readonly string[]).includes(value as string)) {
    issues.push({ path, code: "VALUE", message: `主助手引擎只能是 ${LLM_ENGINES.join(" / ")}` });
  }
  if (path === "/llm/engine" && !(LLM_ENGINES as readonly string[]).includes(value as string)) {
    issues.push({ path, code: "VALUE", message: `后台 AI 引擎只能是 ${LLM_ENGINES.join(" / ")}` });
  }
  if (MODEL_SETTING_PATHS.has(path) && typeof value === "string" && value !== "" && !MODEL_ID_RE.test(value)) {
    issues.push({ path, code: "VALUE", message: "模型名称格式非法" });
  }
  if (path === "/dispatch/defaults/permission" && value !== "" && value !== "safe" && value !== "bypass") {
    issues.push({ path, code: "VALUE", message: "默认权限只能是 safe 或 bypass" });
  }
  if (/\/(?:intervalMin|pollMin|maxBatch|watchSec|maxTurnMinutes)$/.test(path) && (value as number) < 0) issues.push({ path, code: "VALUE", message: "不能小于 0" });
  if ((path === "/engine/compactAtTokens" || /^\/engine\/compactByProvider\/[^/]+$/.test(path)) && (!Number.isInteger(value) || (value as number) < 0)) {
    issues.push({ path, code: "VALUE", message: "必须是大于等于 0 的整数" });
  }
  if (path === "/engine/compactWindowPercent" && (!Number.isInteger(value) || (value as number) < 0 || (value as number) > 95)) {
    issues.push({ path, code: "VALUE", message: "窗口比例上限必须是 0–95 的整数百分比" });
  }
  if (typeof value === "string" && (/\/(?:time|start|end)$/.test(path) || path === "/gitHygiene/schedule") && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) issues.push({ path, code: "VALUE", message: "时间必须是 HH:mm" });
  if (path === "/gitHygiene/frequency" && value !== "weekly" && value !== "weekdays" && value !== "daily") issues.push({ path, code: "VALUE", message: "频率只能是 weekly、weekdays 或 daily" });
  if (path === "/gitHygiene/weekday" && !["mon", "tue", "wed", "thu", "fri", "sat", "sun"].includes(String(value))) issues.push({ path, code: "VALUE", message: "星期只能是 mon–sun" });
  if ((path === "/gitHygiene/activeGraceMinutes" || path === "/gitHygiene/cooldownDays") && (value as number) < 0) issues.push({ path, code: "VALUE", message: "不能小于 0" });
  if ((path === "/gitHygiene/staleBranchDays" || path === "/gitHygiene/staleStashDays") && (value as number) < 1) issues.push({ path, code: "VALUE", message: "不能小于 1" });
  if (path === "/timezone" && typeof value === "string" && value !== "auto" && value !== "") { try { new Intl.DateTimeFormat("en", { timeZone: value }); } catch { issues.push({ path, code: "VALUE", message: "无效时区" }); } }
  if (path === "/approval/highRisk" && value !== "session" && value !== "always-ask") issues.push({ path, code: "VALUE", message: "高危命令档位只能是 session 或 always-ask" });
  if (path === "/approval/precheck/engine" && value !== "codex") issues.push({ path, code: "VALUE", message: "预审引擎目前只能是 codex" });
  if (path === "/approval/precheck/timeoutSec" && (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 600)) issues.push({ path, code: "VALUE", message: "预审超时必须是 1–600 的整数秒" });
  if (path === "/lang" && value !== "zh" && value !== "en" && value !== "auto") issues.push({ path, code: "VALUE", message: "界面语言只能是 zh、en 或 auto" });
  if (path === "/connectors/lark/bots") {
    const checked = validateLarkBotBindings(value, path);
    if ("issues" in checked) {
      for (const issue of checked.issues) issues.push({ path: issue.path, code: "VALUE", message: issue.message });
    }
  }
  // 对象只在复核整份配置时传入，保留旧文件的未知键。新写入的补丁必须命中 schema 叶子。
  if (spec.type === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const childSpec = spec.children?.[key];
      if (childSpec) validateNode(child, childSpec, `${path}/${escapePointer(key)}`, issues);
    }
  }
}

function parentAt(root: Record<string, unknown>, parts: string[], create: boolean): Record<string, unknown> | null {
  let current = root;
  for (const part of parts.slice(0, -1)) {
    const value = current[part];
    if (value === undefined && create) current[part] = {};
    else if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    current = current[part] as Record<string, unknown>;
  }
  return current;
}

/** 将平面对象补丁（如 { activeEngine: { provider: "agy" } }）展开成叶子 JSON Pointer patches。 */
export function objectToPatches(mergeObj: Record<string, unknown>, schema: SettingsSchema): SettingsPatch[] {
  const out: SettingsPatch[] = [];
  const walk = (obj: Record<string, unknown>, prefix: string) => {
    for (const [k, v] of Object.entries(obj)) {
      const p = `${prefix}/${escapePointer(k)}`;
      const parts = tokens(p);
      const spec = parts ? schemaAt(schema, parts) : undefined;
      if (v && typeof v === "object" && !Array.isArray(v) && spec?.type === "object") {
        walk(v as Record<string, unknown>, p);
      } else {
        out.push({ op: "set", path: p, value: v });
      }
    }
  };
  walk(mergeObj, "");
  return out;
}

export function validateSettingsPatches(
  input: { sourceDigest?: unknown; patches?: unknown; merge?: unknown },
  files: SettingsFiles = defaultConfigFiles(),
): SettingsValidationResult {
  const { schema, snapshot } = loadSettings(files);
  const issues: SettingsIssue[] = [];
  if (input.sourceDigest !== undefined && input.sourceDigest !== "" && input.sourceDigest !== snapshot.sourceDigest) {
    issues.push({ path: "", code: "STALE_DIGEST", message: "配置已变化，请刷新后重试" });
  }
  const rawPatches = Array.isArray(input.patches)
    ? input.patches
    : (input.merge && typeof input.merge === "object" && !Array.isArray(input.merge))
      ? objectToPatches(input.merge as Record<string, unknown>, schema)
      : null;
  if (!rawPatches) issues.push({ path: "/patches", code: "TYPE", message: "必须提供 patches 数组或 merge 对象" });

  const baseLocal = parseSettingsFile(files.overrideFile, true);
  const writeTargetIsOverlay = Boolean(files.overlayFile);
  const currentOverride = writeTargetIsOverlay ? parseSettingsFile(files.overlayFile!, true) : baseLocal;
  const next = structuredClone(currentOverride);
  const accepted: SettingsPatch[] = [];
  const seen = new Set<string>();
  if (!issues.length && rawPatches) {
    for (const [index, raw] of rawPatches.entries()) {
      const issuePath = `/patches/${index}`;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) { issues.push({ path: issuePath, code: "TYPE", message: "patch 必须是对象" }); continue; }
      const patch = raw as Record<string, unknown>, parts = typeof patch.path === "string" ? tokens(patch.path) : null;
      if (!parts?.length) { issues.push({ path: `${issuePath}/path`, code: "POINTER", message: "需要非空 JSON Pointer" }); continue; }
      if (parts[0] === "sources") { issues.push({ path: patch.path as string, code: "LEGACY_READ_ONLY", message: "旧 sources 路径只读，请使用 connectors" }); continue; }
      const spec = schemaAt(schema, parts);
      if (!spec) { issues.push({ path: patch.path as string, code: "UNKNOWN_SETTING", message: "未知设置路径" }); continue; }
      if (spec.type === "object") { issues.push({ path: patch.path as string, code: "LEAF_REQUIRED", message: "设置只能按叶子字段修改" }); continue; }
      if (!spec.metadata?.editable) { issues.push({ path: patch.path as string, code: "READ_ONLY", message: "内部设置只读" }); continue; }
      if (seen.has(patch.path as string)) { issues.push({ path: patch.path as string, code: "DUPLICATE_PATH", message: "同一路径不能重复修改" }); continue; }
      seen.add(patch.path as string);
      const parent = parentAt(next, parts, patch.op === "set");
      if (!parent) { issues.push({ path: patch.path as string, code: "PARENT_TYPE", message: "父路径不是对象" }); continue; }
      const key = parts.at(-1)!;
      if (patch.op === "set") {
        const before = issues.length;
        validateNode(patch.value, spec, patch.path as string, issues);
        if (issues.length === before) {
          parent[key] = patch.value;
          accepted.push({ op: "set", path: patch.path as string, value: structuredClone(patch.value) });
        }
      } else if (patch.op === "remove") {
        delete parent[key];
        accepted.push({ op: "remove", path: patch.path as string });
      } else {
        issues.push({ path: `${issuePath}/op`, code: "OP", message: "仅支持 set/remove" });
      }
    }
  }
  if (!issues.length) {
    for (const [key, value] of Object.entries(next)) {
      const spec = schema.nodes[key];
      if (spec) validateNode(value, spec, `/${escapePointer(key)}`, issues);
    }
  }
  const defaults = parseSettingsFile(files.defaultFile);
  const beforeMerged = writeTargetIsOverlay ? mergeDeep(baseLocal, currentOverride) : currentOverride;
  const afterMerged = writeTargetIsOverlay ? mergeDeep(baseLocal, next) : next;
  const beforeEffective = mergeDeep(defaults, beforeMerged);
  const afterEffective = mergeDeep(defaults, afterMerged);
  if (!issues.length) {
    validateEnginePair("/dispatch/defaults", (afterEffective as any).dispatch?.defaults ?? {}, afterEffective, issues);
    validateEnginePair("/activeEngine", (afterEffective as any).activeEngine ?? {}, afterEffective, issues);
    validateEnginePair("/assistant", (afterEffective as any).assistant ?? {}, afterEffective, issues);
    for (const [key, provider] of [["claude-code", "claude"], ["codex", "codex"], ["agy", "agy"], ["pi", "pi"]] as const) {
      const p = (afterEffective as any).providers?.[key] ?? {};
      if (p.defaultModel || p.defaultEffort) {
        validateEnginePair(
          `/providers/${key}`,
          { provider, model: p.defaultModel, effort: p.defaultEffort },
          afterEffective,
          issues,
          { model: "defaultModel", effort: "defaultEffort" },
        );
      }
    }
  }
  if (!issues.length && (afterEffective as any).dispatch?.defaults?.permission === "bypass" && (afterEffective as any).architecture?.allowFullAccess !== true) {
    issues.push({ path: "/dispatch/defaults/permission", code: "VALUE", message: "默认权限使用 bypass 前必须先开启 architecture.allowFullAccess" });
  }
  const normalizedPatches = issues.length ? [] : accepted.filter((patch) => {
    const parts = tokens(patch.path)!;
    if (patch.op === "remove") return valueAt(currentOverride, parts).exists;
    const previous = valueAt(currentOverride, parts);
    return !previous.exists || stable(previous.value) !== stable(patch.value);
  }).sort((a, b) => a.path.localeCompare(b.path));
  const redactedDiff: SettingsDiffEntry[] = issues.length ? [] : normalizedPatches.map((patch) => {
    const parts = tokens(patch.path)!, spec = schemaAt(schema, parts)!;
    const before = valueAt(beforeEffective, parts).value, after = valueAt(afterEffective, parts).value;
    return { path: patch.path, before: redact(before, parts.at(-1)), after: redact(after, parts.at(-1)), risk: spec.metadata!.risk };
  });
  const level: SettingRisk = redactedDiff.some((entry) => entry.risk === "critical") ? "critical" : redactedDiff.some((entry) => entry.risk === "high") ? "high" : "low";
  const confirmations = [
    ...(redactedDiff.some((entry) => /^\/dashboard\/(?:port|listen)$/.test(entry.path)) ? ["dashboard-origin-change"] : []),
    ...(redactedDiff.some((entry) => /(?:Bin$|\/command$)/.test(entry.path)) ? ["command-execution"] : []),
    ...(redactedDiff.some((entry) => entry.path === "/architecture/allowFullAccess") ? ["full-access"] : []),
  ];
  const restartRequired = redactedDiff.some((entry) => /^\/dashboard\/(?:port|listen)$/.test(entry.path));
  return {
    valid: issues.length === 0,
    issues,
    sourceDigest: snapshot.sourceDigest,
    normalizedPatches,
    redactedDiff,
    risk: { level, approvalRequired: confirmations.length > 0, confirmations },
    restartRequired,
    candidateOverride: issues.length ? undefined : redact(next) as Record<string, unknown>,
    candidateOverrideRaw: issues.length ? undefined : next,
  };
}

export function applyConfigPatches(
  input: { sourceDigest?: unknown; patches?: unknown; merge?: unknown; confirmations?: unknown },
  files: SettingsFiles = defaultConfigFiles(),
  opts: { dataRoot?: string } = {},
): { ok: true; snapshot: SettingsSnapshot; applied: number; restartRequired: boolean; apiTokenFile?: string } {
  const result = validateSettingsPatches(input, files);
  const stale = result.issues.find((i) => i.code === "STALE_DIGEST");
  if (stale) throw Object.assign(new Error(stale.message), { code: "STALE_DIGEST", status: 409, issues: result.issues, sourceDigest: result.sourceDigest });
  if (!result.valid) throw Object.assign(new Error("配置校验失败"), { code: "VALIDATION_FAILED", status: 422, issues: result.issues, sourceDigest: result.sourceDigest });
  if (result.risk.confirmations.length && Array.isArray(input.confirmations)) {
    const confirmed = input.confirmations.filter((x): x is string => typeof x === "string");
    const missing = result.risk.confirmations.filter((c) => !confirmed.includes(c));
    if (missing.length) throw Object.assign(new Error("高风险设置需要额外确认"), { code: "CONFIRMATION_REQUIRED", status: 422, missing });
  }
  const defaultPair = defaultConfigFiles();
  const isDefaultFiles = files.overrideFile === defaultPair.overrideFile
    && files.defaultFile === defaultPair.defaultFile
    && files.overlayFile === defaultPair.overlayFile;
  if (result.normalizedPatches.length && result.candidateOverrideRaw) {
    const targetWriteFile = files.overlayFile || files.overrideFile;
    writeFileAtomic(targetWriteFile, JSON.stringify(result.candidateOverrideRaw, null, 2) + "\n");
    if (isDefaultFiles) {
      reloadConfig(files.defaultFile, files.overrideFile, files.overlayFile ?? null);
    }
  }
  const { snapshot } = loadSettings(files);
  const listenAll = (snapshot.effective as any)?.dashboard?.listen === "all";
  if (listenAll) {
    const tokenRoot = opts.dataRoot ?? (isDefaultFiles ? DATA : join(dirname(files.overrideFile), "data"));
    ensureApiToken(tokenRoot);
  }
  return {
    ok: true,
    snapshot,
    applied: result.normalizedPatches.length,
    restartRequired: result.restartRequired,
    ...(listenAll ? { apiTokenFile: "data/secrets/api-token.txt" } : {}),
  };
}
