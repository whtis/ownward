// 运行态整理员 Shift（work-daily-curator / private-daily-curator）提示词同步器：
// 仓库内托管规范模板，通过幂等局部替换把 data/shifts.json 里两个整理员的记忆提炼段升级到「默认自动分级 + 仅不确定/重大项交人确认」，
// 完整保留用户私有的飞书链接、open_id、调度时间与历史运行记录，且严守 work / private 物理隔离。
import { existsSync } from "fs";
import { loadShifts, mutateShifts, shiftsFile } from "./shift/store.ts";
import { DATA } from "./util.ts";

export const WORK_CURATOR_MEMORY_SECTION = `5. 职责 c · 记忆分级自动处理与待确认入池（走安全接口并传 autoTriage=true，严禁手改正式文件或在回复末尾挂尾巴）：
   - 仅提炼**飞书协作 / 日会 / 跨人沟通**中产生的新事实、人物分工、明确承诺、目标/偏好变化或项目决策/规范/已知陷阱（\`trigger="scheduled"\`），**不再重复提炼**本机开发会话（daemon 00:05 已自动处理 \`work/inbox/\` 与 \`work/flights/\`）。
   - 分级标注规则（服务端会二次核验并留痕支持 14 天撤销，丢弃仅丢弃候选、绝不删原始记录）：
     · 客观事实（\`fact\` / \`person\` / \`operations\` / \`pitfall\`）与明确答应他人的事项（\`commitment\`，未确定时间安排保留原貌不脑补）：附逐字原文 \`evidence\`，\`confidence: "high"\`；若属已有记录的进展更新，加 \`progressUpdate: true\`；
     · 推测/待确认/意图不明确：标 \`uncertain: true\` 或 \`confidence: "low"\`；
     · 长期偏好（\`preference\`）、重大决策/战略主线变更（\`major: true\`）、目标变化（\`goal\`）：由服务端强制留待人工确认；
     · 临时沟通与低价值流水不提炼（勿调用接口）。
   - 调用接口（严禁直接手改 \`README.md\` / \`decisions.md\` / \`operations.md\` / \`memory/*.md\`）：
     · 归属明确为 \`scope=work\` 某有负责角色项目的条目：先 \`GET http://127.0.0.1:4517/api/roles\` 核实 \`scope==="work"\` 且 \`type==="project"\`，再调用 \`POST http://127.0.0.1:4517/api/roles/<该项目Owner角色ID>/project-candidates\`（JSON 必带 \`autoTriage: true\`，以及 \`{ text, evidence, sourceChatId, kind: "decision"|"operations"|"pitfall"|"fact", sourceType: "collaboration", sourceDate: "{D}", sourceId: "<稳定来源ID>", confidence, uncertain, major, progressUpdate }\`）；
     · 跨项目事实 / 人物 / 承诺 / 目标 / 偏好：统一调用 \`POST http://127.0.0.1:4517/api/memory/candidates\`（JSON 必带 \`autoTriage: true\`，以及 \`{ scope: "work", date: "{D}", items: [{ type, text, evidence, suggest, sourceId, confidence, uncertain, major, progressUpdate }] }\`），**严禁直接手改或覆写**正式记忆或 \`_candidates/{D}.md\`。
   - 无实质新增时不调用接口；有调用时仅在结论正文中用一句话简报服务端返回的自动归档/入承诺/合并/忽略/待确认条数，严禁在回复末尾单列候选附录小节。`;

export const PRIVATE_CURATOR_MEMORY_SECTION = `4. 职责 b · 个人记忆分级自动处理与待确认入池（走安全接口并传 autoTriage=true，严禁手改正式文件或在回复末尾挂尾巴）：
   - 聚焦 \`private/daily/{D}.md\` 每日个人归档及**非开发类**的客观事实、人物关系、明确承诺、个人目标与长期偏好变化（\`trigger="scheduled"\`），**不再重复提炼**本机开发会话中的项目决策/规范（daemon 00:05 已对 \`private\` 自动处理）；严禁接触任何 \`work/\` 或公司飞书渠道。
   - 分级标注规则（服务端会二次核验并留痕支持 14 天撤销，丢弃仅丢弃候选、绝不删原始记录）：
     · 有原文证据的客观事实（\`fact\` / \`person\`）与明确答应他人的事项（\`commitment\`，未确定时间保留原貌不脑补）：附原文 \`evidence\`，\`confidence: "high"\`；已有事项进展更新加 \`progressUpdate: true\`；
     · 推测/待确认/意图不明确：标 \`uncertain: true\` 或 \`confidence: "low"\`；
     · 长期偏好（\`preference\`）、长期目标（\`goal\`）、重大决策（\`major: true\`）：由服务端强制留待人工确认；
     · 临时想法与低价值流水不提炼。
   - 统一调用 \`POST http://127.0.0.1:4517/api/memory/candidates\`（JSON 必带 \`autoTriage: true\`，以及 \`{ scope: "private", date: "{D}", items: [{ type, text, evidence, suggest, sourceId, confidence, uncertain, major, progressUpdate }] }\`），**严禁直接手改或覆写**正式记忆或 \`_candidates/{D}.md\`。
   - 无实质新增时不调用接口；有调用时仅在结论正文中用一句话简报服务端返回的自动归档/入承诺/合并/忽略/待确认条数，严禁在回复末尾单列候选附录小节。`;

/** 纯函数：把单个整理员 prompt 的记忆候选章节升级为分级自动处理版本，保持其余段落原样不动 */
export function patchCuratorPrompt(jobId: "work-daily-curator" | "private-daily-curator", rawPrompt: string): {
  changed: boolean;
  prompt: string;
  reason: string;
} {
  const normalized = String(rawPrompt || "").replace(/\r\n/g, "\n");
  const isWork = jobId === "work-daily-curator";
  const nextSection = isWork ? WORK_CURATOR_MEMORY_SECTION : PRIVATE_CURATOR_MEMORY_SECTION;

  const sectionRe = isWork
    ? /^5\.\s*职责\s*c[\s\S]*?(?=\n\n6\.\s*告警前缀边界)/m
    : /^4\.\s*职责\s*b[\s\S]*?(?=\n\n5\.\s*告警前缀边界)/m;

  if (!sectionRe.test(normalized)) {
    if (normalized.includes("autoTriage: true")) {
      return { changed: false, prompt: normalized, reason: "已包含分级自动处理规则，无需变更" };
    }
    return {
      changed: true,
      prompt: `${normalized.trimEnd()}\n\n${nextSection}\n`,
      reason: "未命中旧段落锚点，已在末尾追加新版分级处理规则",
    };
  }

  let patched = normalized.replace(sectionRe, nextSection);
  // 同步收口红线句措辞：明确禁止整理员直接手改正式文件，统一经服务端安全分级接口落盘
  patched = patched.replace(
    /严禁自动修改正式 `README\.md` \/ `decisions\.md` \/ `operations\.md`/g,
    "严禁直接手改正式 `README.md` / `decisions.md` / `operations.md` / `memory/*.md`（统一经服务端安全分级接口可撤销写入）",
  );

  if (patched === normalized) {
    return { changed: false, prompt: normalized, reason: "已是最新分级处理提示词" };
  }
  return { changed: true, prompt: patched, reason: "已更新记忆提炼与分级自动处理章节" };
}

export interface CuratorSyncItemResult {
  id: "work-daily-curator" | "private-daily-curator";
  found: boolean;
  changed: boolean;
  reason: string;
}

export function syncCuratorShiftPrompts(opts: { dataRoot?: string; dryRun?: boolean } = {}): {
  ok: true;
  dryRun: boolean;
  file: string;
  results: CuratorSyncItemResult[];
} {
  const root = opts.dataRoot ?? DATA;
  const file = shiftsFile(root);
  const dryRun = !!opts.dryRun;
  const targets: Array<"work-daily-curator" | "private-daily-curator"> = ["work-daily-curator", "private-daily-curator"];

  if (!existsSync(file)) {
    return {
      ok: true,
      dryRun,
      file,
      results: targets.map((id) => ({ id, found: false, changed: false, reason: "本机 shifts.json 不存在" })),
    };
  }

  const results: CuratorSyncItemResult[] = [];
  if (dryRun) {
    const jobs = loadShifts(root);
    for (const id of targets) {
      const job = jobs.find((j) => j.id === id);
      if (!job) {
        results.push({ id, found: false, changed: false, reason: "未配置该 Shift 排班" });
        continue;
      }
      const p = patchCuratorPrompt(id, job.prompt);
      results.push({ id, found: true, changed: p.changed, reason: p.reason });
    }
    return { ok: true, dryRun: true, file, results };
  }

  mutateShifts(root, (jobs) => {
    let anyDirty = false;
    const nowIso = new Date().toISOString();
    for (const id of targets) {
      const job = jobs.find((j) => j.id === id);
      if (!job) {
        results.push({ id, found: false, changed: false, reason: "未配置该 Shift 排班" });
        continue;
      }
      const p = patchCuratorPrompt(id, job.prompt);
      results.push({ id, found: true, changed: p.changed, reason: p.reason });
      if (p.changed) {
        job.prompt = p.prompt;
        job.updatedAt = nowIso;
        anyDirty = true;
      }
    }
    return anyDirty ? true : undefined;
  });

  return { ok: true, dryRun: false, file, results };
}
