// 项目自动现状文档（<scope>/projects/<slug>/status.md）的纯文档层：
// frontmatter 读写、正文指纹（检测 Obsidian 外改或非托管手写文件避让）、新鲜度判定与服务端写保护判定。
// 零业务循环依赖，供 vault-notes.ts、project-knowledge.ts 和 project-status.ts 共同复用。
import { createHash } from "crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "fs";
import { basename, dirname } from "path";

export const DEFAULT_STATUS_STALE_DAYS = 14;
export const DEFAULT_STATUS_EXPIRE_DAYS = 30;

export type StatusFreshness = "fresh" | "stale" | "expired" | "empty";

export interface ParsedProjectStatus {
  managed: boolean;
  type: string;
  project: string;
  scope: string;
  generator: string;
  asOf: string;
  generatedAt: string;
  inputHash: string;
  bodyHash: string;
  actualBodyHash: string;
  /** true 表示文件不是完整的系统托管状态（手写无 frontmatter、缺 body_hash、指纹漂移、managed!=true 或 project/scope 不匹配），严禁自动覆写！ */
  externallyEdited: boolean;
  body: string;
  ageDays: number | null;
  freshness: StatusFreshness;
}

export function computeStatusBodyHash(body: string): string {
  const normalized = body.replace(/\r\n/g, "\n").trim();
  return `sha256:${createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16)}`;
}

const ALLOWED_STATUS_FM_KEYS = new Set([
  "type", "project", "scope", "managed", "generator", "as_of", "generated_at", "input_hash", "body_hash",
]);

export function parseProjectStatusDoc(
  raw: string,
  opts: {
    nowMs?: number;
    staleDays?: number;
    expireDays?: number;
    expectedProject?: string;
    expectedScope?: string;
  } = {},
): ParsedProjectStatus {
  const normalized = String(raw || "").replace(/\r\n/g, "\n");
  const m = normalized.match(/^---\n([\s\S]*?)\n---\n?/);
  const fm = new Map<string, string>();
  let hasUnknownFrontmatter = false;
  for (const line of (m?.[1] || "").split("\n")) {
    if (!line.trim()) continue;
    const kv = line.match(/^([a-z_]+):\s*(.*)$/);
    if (!kv || !ALLOWED_STATUS_FM_KEYS.has(kv[1])) {
      hasUnknownFrontmatter = true;
      continue;
    }
    fm.set(kv[1], kv[2].trim());
  }
  const body = normalized.slice(m?.[0].length || 0).trim();
  const type = fm.get("type") || "";
  const project = fm.get("project") || "";
  const scope = fm.get("scope") || "";
  const managed = fm.get("managed") === "true";
  const bodyHash = fm.get("body_hash") || "";
  const actualBodyHash = computeStatusBodyHash(body);

  // 严格白名单托管判定（P0-08 / P1-A）：任何已存在但缺少完整托管元信息、含用户新增自定义 YAML 字段、
  // 删掉 body_hash、手写无 frontmatter、或 project/scope 不匹配的 status.md，一律判 externallyEdited=true 暂停自动覆写！
  const projectMatches = !opts.expectedProject || project.toLowerCase() === opts.expectedProject.toLowerCase();
  const scopeMatches = opts.expectedScope === undefined || scope === opts.expectedScope;
  const intactManaged = !!m
    && !hasUnknownFrontmatter
    && type === "project_status"
    && managed
    && !!bodyHash
    && bodyHash === actualBodyHash
    && projectMatches
    && scopeMatches;
  const externallyEdited = normalized.trim().length > 0 && !intactManaged;

  const asOf = fm.get("as_of") || "";
  const generatedAt = fm.get("generated_at") || "";
  const staleDays = opts.staleDays ?? DEFAULT_STATUS_STALE_DAYS;
  const expireDays = opts.expireDays ?? DEFAULT_STATUS_EXPIRE_DAYS;
  const nowMs = opts.nowMs ?? Date.now();
  let ageDays: number | null = null;
  let freshness: StatusFreshness = body ? "stale" : "empty";
  if (body && /^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    const asOfMs = Date.parse(`${asOf}T00:00:00`);
    if (Number.isFinite(asOfMs)) {
      ageDays = Math.max(0, Math.floor((nowMs - asOfMs) / 86_400_000));
      if (ageDays > expireDays) freshness = "expired";
      else if (ageDays > staleDays) freshness = "stale";
      else freshness = "fresh";
    }
  } else if (body && generatedAt) {
    // P2-03：缺少合法 as_of 时按 generated_at 判定过期上限，防止无日期快照永久常驻 core 注入
    const genMs = Date.parse(generatedAt);
    if (Number.isFinite(genMs)) {
      ageDays = Math.max(0, Math.floor((nowMs - genMs) / 86_400_000));
      freshness = ageDays > expireDays ? "expired" : "stale";
    } else {
      freshness = "expired";
    }
  } else if (body) {
    freshness = "expired";
  }

  return {
    managed,
    type,
    project,
    scope,
    generator: fm.get("generator") || "",
    asOf,
    generatedAt,
    inputHash: fm.get("input_hash") || "",
    bodyHash,
    actualBodyHash,
    externallyEdited,
    body,
    ageDays,
    freshness,
  };
}

export function formatProjectStatusDoc(meta: {
  project: string;
  scope: string;
  asOf: string;
  generatedAt: string;
  inputHash: string;
  generator?: string;
}, body: string): { markdown: string; bodyHash: string } {
  const cleanBody = body.replace(/\r\n/g, "\n").trim();
  const bodyHash = computeStatusBodyHash(cleanBody);
  const fm = [
    "---",
    "type: project_status",
    `project: ${meta.project}`,
    ...(meta.scope ? [`scope: ${meta.scope}`] : []),
    "managed: true",
    `generator: ${meta.generator || "deterministic-v1"}`,
    `as_of: ${meta.asOf}`,
    `generated_at: ${meta.generatedAt}`,
    `input_hash: ${meta.inputHash}`,
    `body_hash: ${bodyHash}`,
    "---",
  ].join("\n");
  return { markdown: `${fm}\n\n${cleanBody}\n`, bodyHash };
}

const nativeRealpath = (p: string): string => (realpathSync.native ?? realpathSync)(p);

/** 服务端写保护判定（P0-06）：
 *  - 解析规范化物理路径（拦截大小写别名与符号链接别名）；
 *  - 位于 projects/<slug>/status.md（大小写不敏感）且为托管文件（type: project_status + managed: true）返回 true；
 *  - 目标文件存在但读取/解析异常时 fail-closed 返回 true（不因读取报错而放开写保护）。 */
export function isManagedStatusFile(fullPath: string): boolean {
  let exists = false;
  try {
    lstatSync(fullPath);
    exists = true;
  } catch {
    return false;
  }
  if (!exists) return false;

  let physical: string;
  try {
    physical = nativeRealpath(fullPath);
  } catch {
    // 无法解析的软链/异常状态，若词法名疑似 status.md 保守 fail-closed
    return basename(fullPath).toLowerCase() === "status.md"
      && basename(dirname(dirname(fullPath))).toLowerCase() === "projects";
  }

  if (basename(physical).toLowerCase() !== "status.md") return false;
  if (basename(dirname(dirname(physical))).toLowerCase() !== "projects") return false;
  if (!existsSync(physical)) return false;

  try {
    const raw = readFileSync(physical, "utf8");
    const parsed = parseProjectStatusDoc(raw);
    return parsed.type === "project_status" && parsed.managed === true;
  } catch {
    // 命中托管路径但读取失败：fail-closed 拒绝写入
    return true;
  }
}
