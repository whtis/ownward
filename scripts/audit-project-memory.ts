#!/usr/bin/env bun
// 严格只读：存量项目记忆审计与迁移预览脚本（绝不修改任何 vault 文件）。
// 用法：
//   bun scripts/audit-project-memory.ts                        # 审计 README 末尾错位条目 + 全量待审候选（含冲突分组）
//   bun scripts/audit-project-memory.ts --preview-status my-app domain-ops
//   bun scripts/audit-project-memory.ts --json                 # 输出结构化 JSON
import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";
import { ALL_SCOPES, projectsDir, VAULT_ROOT, type Scope } from "../src/paths.ts";
import {
  decisionSimilarity,
  DUPLICATE_SIMILARITY,
  listProjectCandidates,
  matchAgainstDecisions,
  parseDecisionEntries,
  type ExistingDecisionEntry,
} from "../src/project-memory.ts";
import { buildProjectStatus } from "../src/project-status.ts";
import { resolveSafeVaultPath } from "../src/vault-path-guard.ts";

type Bucket = "architecture" | "decision" | "operations" | "pitfall" | "progress" | "conflict";

interface MisplacedItem {
  scope: Scope;
  project: string;
  text: string;
  source: string;
  suggestedBucket: Bucket;
  reason: string;
}

interface AuditError {
  scope: Scope;
  project: string;
  stage: string;
  msg: string;
}

function classifyBullet(text: string, decisions: readonly ExistingDecisionEntry[], ambiguous: boolean): { bucket: Bucket; reason: string } {
  const m = matchAgainstDecisions(decisions, text);
  if (m?.kind === "exact") {
    return ambiguous
      ? { bucket: "conflict", reason: "与 decisions.md 精确一致，但 README 存在多个 ## 决策 段，需人工复核后清理" }
      : { bucket: "decision", reason: "与 decisions.md 已有条目完全一致（精确匹配，可复核后清理重复）" };
  }
  if (m?.kind === "conflict") {
    return { bucket: "conflict", reason: `与 decisions.md 已有条目冲突/相似（${m.reason}）：${m.existing.slice(0, 60)}` };
  }
  if (/踩坑|陷阱|注意|禁止|严禁|死锁|误删|不要|不可|bug|防线|白名单/i.test(text)) {
    return { bucket: "pitfall", reason: "含风险/禁区/踩坑特征，建议归入 README.md ## 已知陷阱" };
  }
  if (/部署|启动|端口|launchd|kickstart|排障|日志|监控|预发布|staging|备份|重启|脚本|运维/i.test(text)) {
    return { bucket: "operations", reason: "含部署/运维/排障特征，建议归入 operations.md" };
  }
  if (/架构|目录|入口|模块|仓库|分层|协议|唯一真相|职责边界/.test(text)) {
    return { bucket: "architecture", reason: "含项目定位/架构特征，建议保留在 README.md 定位/架构段" };
  }
  if (/已完成|已上线|已修复|昨日|今天|本周|推进|进度|合并|清理了|重构了/.test(text)) {
    return { bucket: "progress", reason: "阶段进展流水，已有 status.md / log/ 覆盖，可归档清理" };
  }
  return { bucket: "decision", reason: "规则/方案/口径拍板，建议确认后迁入 decisions.md" };
}

/** 围栏感知提取 README.md 中全部 ## 决策 段条目（P2-06）：
 *  - 先做物理路径校验再读文件；
 *  - 跳过 frontmatter 与代码块围栏；存在未闭合围栏/多个 ## 决策 段时记录错误并禁止给"可直接清理"结论。 */
function extractMisplacedReadmeBullets(scope: Scope, slug: string, dir: string, errors: AuditError[]): MisplacedItem[] {
  const safeDir = resolveSafeVaultPath(VAULT_ROOT, dir, { rejectSymlink: true });
  if (!safeDir.ok) {
    errors.push({ scope, project: slug, stage: "dir", msg: safeDir.msg });
    return [];
  }
  const readmePath = join(safeDir.physical, "README.md");
  if (!existsSync(readmePath)) return [];
  const safeReadme = resolveSafeVaultPath(VAULT_ROOT, readmePath, { rejectSymlink: true, mustBeMarkdown: true });
  if (!safeReadme.ok) {
    errors.push({ scope, project: slug, stage: "readme", msg: safeReadme.msg });
    return [];
  }
  let raw: string;
  try {
    raw = readFileSync(safeReadme.physical, "utf8").replace(/\r\n/g, "\n");
  } catch (e) {
    errors.push({ scope, project: slug, stage: "readme", msg: String(e) });
    return [];
  }
  const lines = raw.split("\n");
  let start = 0;
  if (lines[0] === "---") {
    const close = lines.indexOf("---", 1);
    if (close < 0) {
      errors.push({ scope, project: slug, stage: "readme", msg: "frontmatter 未闭合，已跳过解析" });
      return [];
    }
    start = close + 1;
  }
  let fenceChar = "", fenceLen = 0;
  const sectionRanges: Array<{ start: number; end: number }> = [];
  let curStart = -1;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    const fm = trimmed.match(/^(`{3,}|~{3,})/);
    if (fm) {
      const ch = fm[1][0], n = fm[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = n; }
      else if (ch === fenceChar && n >= fenceLen && trimmed.slice(n).trim() === "") { fenceChar = ""; fenceLen = 0; }
      continue;
    }
    if (fenceChar) continue;
    const hm = line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (hm) {
      if (curStart >= 0 && hm[1].length <= 2) {
        sectionRanges.push({ start: curStart, end: i });
        curStart = -1;
      }
      if (hm[1].length === 2 && hm[2].trim() === "决策") curStart = i;
    }
  }
  if (fenceChar) {
    errors.push({ scope, project: slug, stage: "readme", msg: "存在未闭合代码块围栏，已跳过解析" });
    return [];
  }
  if (curStart >= 0) sectionRanges.push({ start: curStart, end: lines.length });
  if (!sectionRanges.length) return [];
  const ambiguous = sectionRanges.length > 1;
  if (ambiguous) {
    errors.push({ scope, project: slug, stage: "readme", msg: `存在 ${sectionRanges.length} 个 ## 决策 段，需人工复核` });
  }

  let existingDecisions: ExistingDecisionEntry[] = [];
  const decPath = join(safeDir.physical, "decisions.md");
  if (existsSync(decPath)) {
    const safeDec = resolveSafeVaultPath(VAULT_ROOT, decPath, { rejectSymlink: true, mustBeMarkdown: true });
    if (safeDec.ok) {
      try { existingDecisions = parseDecisionEntries(readFileSync(safeDec.physical, "utf8")); }
      catch (e) { errors.push({ scope, project: slug, stage: "decisions", msg: String(e) }); }
    } else {
      errors.push({ scope, project: slug, stage: "decisions", msg: safeDec.msg });
    }
  }

  const items: MisplacedItem[] = [];
  for (const range of sectionRanges) {
    const subEntries = parseDecisionEntries(lines.slice(range.start + 1, range.end).join("\n"));
    for (const entry of subEntries) {
      const { bucket, reason } = classifyBullet(entry.text, existingDecisions, ambiguous);
      items.push({ scope, project: slug, text: entry.text, source: "", suggestedBucket: bucket, reason });
    }
  }
  return items;
}

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const previewIdx = args.indexOf("--preview-status");
  const previewSlugs = previewIdx >= 0
    ? args.slice(previewIdx + 1).filter((a) => !a.startsWith("--"))
    : [];

  const misplaced: MisplacedItem[] = [];
  const errors: AuditError[] = [];
  const pendingSummary: Array<{
    scope: Scope;
    project: string;
    total: number;
    conflicts: Array<{ id: string; text: string; conflictsWith: string; reason: string; kind?: string }>;
    internalTopicGroups: Array<{ count: number; sample: string; ids: string[] }>;
    candidates: Array<{ id: string; sourceDate: string; text: string; conflictsWith?: string; conflictReason?: string; conflictKind?: string }>;
  }> = [];

  for (const scope of ALL_SCOPES) {
    const base = projectsDir(scope);
    if (!existsSync(base)) continue;
    for (const slug of readdirSync(base).sort()) {
      const dir = join(base, slug);
      misplaced.push(...extractMisplacedReadmeBullets(scope, slug, dir, errors));
      const res = listProjectCandidates(slug, scope);
      if (!res.ok) {
        errors.push({ scope, project: slug, stage: "candidates", msg: String((res as { msg?: string }).msg || "读取失败") });
        continue;
      }
      if (!res.candidates.length) continue;
      const cands = res.candidates;
      const conflicts = cands
        .filter((c) => !!c.conflictsWith)
        .map((c) => ({ id: c.id, text: c.text, conflictsWith: c.conflictsWith!, reason: c.conflictReason || "", kind: c.conflictKind }));
      // 候选内部两两聚类（识别跨天同题堆积，如 5 天 5 条同一件事）
      const visited = new Set<string>();
      const groups: Array<{ count: number; sample: string; ids: string[] }> = [];
      for (const c of cands) {
        if (visited.has(c.id)) continue;
        const cluster = [c];
        visited.add(c.id);
        for (const other of cands) {
          if (visited.has(other.id)) continue;
          if (decisionSimilarity(c.text, other.text) >= DUPLICATE_SIMILARITY) {
            cluster.push(other);
            visited.add(other.id);
          }
        }
        if (cluster.length >= 2) {
          groups.push({ count: cluster.length, sample: cluster[0].text.slice(0, 70), ids: cluster.map((x) => x.id) });
        }
      }
      pendingSummary.push({
        scope,
        project: slug,
        total: cands.length,
        conflicts,
        internalTopicGroups: groups,
        candidates: cands.map((c) => ({
          id: c.id, sourceDate: c.sourceDate, text: c.text,
          ...(c.conflictsWith ? { conflictsWith: c.conflictsWith, conflictReason: c.conflictReason, conflictKind: c.conflictKind } : {}),
        })),
      });
    }
  }

  const statusPreviews: Array<{ scope: Scope; project: string; hasEvidence: boolean; asOf: string; freshness: string; markdown: string }> = [];
  if (previewSlugs.length) {
    for (const rawSlug of previewSlugs) {
      let foundAny = false;
      for (const scope of ALL_SCOPES) {
        try {
          const res = await buildProjectStatus(scope, rawSlug);
          if (res.ok) {
            foundAny = true;
            statusPreviews.push({
              scope,
              project: res.status.slug,
              hasEvidence: res.status.hasEvidence,
              asOf: res.status.asOf,
              freshness: res.status.freshness,
              markdown: res.status.markdown,
            });
          } else if ((res as { code?: string }).code !== "not_found") {
            errors.push({ scope, project: rawSlug, stage: "preview-status", msg: String((res as { msg?: string }).msg || "预览失败") });
          }
        } catch (e) {
          errors.push({ scope, project: rawSlug, stage: "preview-status", msg: String(e) });
        }
      }
      if (!foundAny) errors.push({ scope: ALL_SCOPES[0], project: rawSlug, stage: "preview-status", msg: "在所有 scope 下均未找到该项目目录" });
    }
  }

  if (asJson) {
    console.log(JSON.stringify({ misplaced, pendingSummary, statusPreviews, errors }, null, 2));
    return;
  }

  console.log("=== 一、README.md ## 决策 错位条目审计（严格只读）===");
  if (!misplaced.length) {
    console.log("未发现 README.md ## 决策 下有错位条目。");
  } else {
    const byProj = new Map<string, MisplacedItem[]>();
    for (const item of misplaced) {
      const k = `${item.scope || "default"}/${item.project}`;
      byProj.set(k, [...(byProj.get(k) || []), item]);
    }
    for (const [k, items] of byProj) {
      const counts: Record<string, number> = {};
      for (const it of items) counts[it.suggestedBucket] = (counts[it.suggestedBucket] || 0) + 1;
      console.log(`\n[${k}] 共 ${items.length} 条 | 预分流：${Object.entries(counts).map(([b, n]) => `${b}=${n}`).join(", ")}`);
      for (const [idx, it] of items.entries()) {
        console.log(`  ${idx + 1}. [${it.suggestedBucket}] ${it.text.slice(0, 90)}`);
        console.log(`     理由：${it.reason}`);
      }
    }
  }

  const totalPending = pendingSummary.reduce((n, p) => n + p.total, 0);
  console.log(`\n=== 二、项目待审候选审计（共 ${totalPending} 条，严格只读）===`);
  for (const p of pendingSummary) {
    console.log(`\n[${p.scope || "default"}/${p.project}] 共 ${p.total} 条（与已有决策冲突/重复 ${p.conflicts.length} 条，内部同题聚簇 ${p.internalTopicGroups.length} 组）`);
    for (const c of p.conflicts) {
      console.log(`  [冲突/重复] ${c.id}: ${c.text.slice(0, 75)}`);
      console.log(`     ${c.reason} → 已有：${c.conflictsWith.slice(0, 75)}`);
    }
    for (const g of p.internalTopicGroups) {
      console.log(`  [同题聚簇 ×${g.count}] ${g.sample} (${g.ids.join(", ")})`);
    }
  }

  if (statusPreviews.length) {
    console.log("\n=== 三、status.md 只读预览 ===");
    for (const sp of statusPreviews) {
      console.log(`\n--- [${sp.scope || "default"}/${sp.project}] hasEvidence=${sp.hasEvidence} asOf=${sp.asOf || "(无精确日)"} freshness=${sp.freshness} ---`);
      console.log(sp.markdown || "(无有效活动证据，按零噪音原则不生成 status.md)");
    }
  }
  if (errors.length) {
    console.log(`\n=== 四、跳过/异常汇总（${errors.length} 项）===`);
    for (const e of errors) {
      console.log(`  [${e.scope || "default"}/${e.project}:${e.stage}] ${e.msg}`);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
