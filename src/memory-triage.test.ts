import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { patchCuratorPrompt, syncCuratorShiftPrompts } from "./memory-curator-sync.ts";
import {
  buildMemoryBriefing,
  classifyMemoryCandidate,
  executeTriageForItem,
  ingestGlobalMemoryItems,
  triagePendingCandidates,
  undoMemoryTriageEntry,
} from "./memory-triage.ts";
import { createProjectCandidate, listProjectCandidates } from "./project-memory.ts";
import { createRole, createRoleCandidate, listRoleCandidates, useVaultForTest } from "./roles.ts";
import { listMemoryReview } from "./today/memory-review.ts";
import { fmt } from "./util.ts";

const dayOffset = (days: number) => fmt(new Date(Date.now() + days * 86_400_000), "date");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ownward-mem-triage-"));
  useVaultForTest(root, ["work", "private"]);
});
afterEach(() => {
  useVaultForTest(null);
  rmSync(root, { recursive: true, force: true });
});

const file = (rel: string) => join(root, rel);
const read = (rel: string) => readFileSync(file(rel), "utf8");
const seed = (rel: string, body: string) => {
  mkdirSync(dirname(file(rel)), { recursive: true });
  writeFileSync(file(rel), body, "utf8");
};

describe("分级分类规则（默认自动处理 + 仅不确定/偏好/原则/重大决策交人确认）", () => {
  test("客观事实自动归档、明确承诺自动入承诺（保留未定时间原貌）、低价值自动丢弃", () => {
    const fact = classifyMemoryCandidate({
      scope: "work", kind: "global", type: "fact",
      text: "云端定时任务配置存于数据库 persona_schedules 表",
      evidence: "核查 release 源码确认云端定时任务存在数据表 persona_schedules",
      sourceDate: "2026-12-22",
    }, { todayDate: "2026-12-23" });
    expect(fact.action).toBe("auto_archived");
    expect(fact.targetPath).toBe("work/memory/facts.md");

    const person = classifyMemoryCandidate({
      scope: "work", kind: "global", type: "person",
      text: "Alice 负责企业人事后台账号管理与内部培训平台维护",
      evidence: "与 Alice 单聊确认内部培训平台由其本人负责并处理账号状态",
      sourceDate: "2026-12-22",
    }, { todayDate: "2026-12-23" });
    expect(person.action).toBe("auto_archived");
    expect(person.targetPath).toBe("work/memory/people.md");

    // 明确承诺且包含未确定时间安排：应自动入承诺并保留原貌
    const commit = classifyMemoryCandidate({
      scope: "work", kind: "global", type: "commitment",
      text: "我答应 12 月 23 日先看 Bob 组本周执行情况，再查日历重约复盘时间（12 月 24 日或 28 日备选，尚未定下）",
      evidence: "12 月 22 日与 Bob 单聊：Bob 提议改期，我答应先看数据再约",
      sourceDate: "2026-12-22",
    }, { todayDate: "2026-12-23" });
    expect(commit.action).toBe("auto_committed");
    expect(commit.targetPath).toBe("work/memory/commitments.md");

    // 超过 30 天的过期临时事务 → 自动丢弃候选
    const stale = classifyMemoryCandidate({
      scope: "work", kind: "global", type: "commitment",
      text: "周一晨会（9:00开始）前需要把分享文档发给 Carol",
      evidence: "晨会周一早上9:00开始，文档发我哈",
      sourceDate: "2026-09-04",
    }, { todayDate: "2026-12-23" });
    expect(stale.action).toBe("auto_discarded");

    // 约会邀/待对方确认的日程约定 → 自动入承诺并保留未确定原貌
    const invite = classifyMemoryCandidate({
      scope: "work", kind: "global", type: "commitment",
      text: "我在 12 月 22 日的日会上提出，次日和 Dave、Eva 评审自动化任务卡。我已分享 12 月 23 日 16:00–17:00 的会邀，尚未看到两人确认。",
      evidence: "12 月 22 日 17:35 日会提出次日评审并已发出会邀",
      sourceDate: "2026-12-22",
    }, { todayDate: "2026-12-23" });
    expect(invite.action).toBe("auto_committed");

    // 已随 PR 上线的项目技术契约 → 自动归档；尚未实施的改造方案 → 留待确认
    const shippedPr = classifyMemoryCandidate({
      scope: "work", kind: "project", entity: "mono", type: "decision",
      text: "用户服务内部全量在职员工分页接口契约（2026-12-08 PR #2873/#2874 上线，零 DDL）：在 app/user 新增分页接口",
      evidence: "PR #2873/#2874 合入并部署生产",
      sourceDate: "2026-12-09",
    }, { todayDate: "2026-12-23" });
    expect(shippedPr.action).toBe("auto_archived");

    const unshippedProposal = classifyMemoryCandidate({
      scope: "work", kind: "project", entity: "alpha", type: "decision",
      text: "质检平台 Web 改版完成架构方案与 v2.1 Demo，尚未实施生产改造。",
      evidence: "已完成 v2.1 Demo，待排期改造",
      sourceDate: "2026-12-06",
    }, { todayDate: "2026-12-23" });
    expect(unshippedProposal.action).toBe("needs_confirm");
    expect(String(unshippedProposal.reasonCode)).toBe("uncertain_or_ambiguous");
  });

  test("仅差核实日期戳或 GB/G 写法自动合并去重；但双方日期不同仍判事实冲突", () => {
    seed("work/memory/people.md", [
      "# 人物", "",
      "## 已确认的人物", "",
      "- Frank 属于 Team Alpha，2026年12月15日核实其完整汇报线在职覆盖 Frank、Grace、Henry、Ivy、Jack 共5人。",
      "",
    ].join("\n"));
    const dupWithoutDate = classifyMemoryCandidate({
      scope: "work", kind: "global", type: "person",
      text: "Frank 属于 Team Alpha，其团队在职覆盖 Frank、Grace、Henry、Ivy、Jack 共5人。",
      evidence: "组织架构表确认 5 人",
      sourceDate: "2026-12-15",
    }, { todayDate: "2026-12-23" });
    expect(dupWithoutDate.action).toBe("auto_merged");
    expect(String(dupWithoutDate.reasonCode)).toBe("duplicate_recorded");

    seed("work/projects/alpha/decisions.md", "# alpha · 项目决策\n\n- 全员灰度截止日期定为 2026-12-10\n");
    const diffDateConflict = classifyMemoryCandidate({
      scope: "work", kind: "project", entity: "alpha", type: "decision",
      text: "全员灰度截止日期定为 2026-12-20",
      evidence: "周会调整灰度日期",
      sourceDate: "2026-12-15",
      verifiedOwnWork: true,
    }, { todayDate: "2026-12-23" });
    expect(diffDateConflict.action).toBe("needs_confirm");
    expect(String(diffDateConflict.reasonCode)).toBe("factual_conflict");
  });

  test("推测/冲突/缺证据/长期偏好/个人原则/重大决策必须留待人工确认", () => {
    seed("work/projects/alpha/decisions.md", "# alpha · 项目决策\n\n- 流程复核 SLA 定为 3h\n");
    const cases = [
      // 1) 长期偏好
      {
        input: { scope: "private" as const, kind: "global" as const, type: "preference", text: "个人简介里平台重构项目排在语音助手项目前面", evidence: "我觉得平台重构项目戏份更重，放前面" },
        code: "long_term_preference",
      },
      // 2) 角色原则
      {
        input: { scope: "work" as const, kind: "role" as const, entity: "owner-alpha", type: "role_principle", text: "复核口径必须以远端最新主干为准", evidence: "要求以远端主干为准" },
        code: "personal_principle",
      },
      // 3) 事实冲突
      {
        input: { scope: "work" as const, kind: "project" as const, entity: "alpha", type: "decision", text: "流程复核 SLA 定为 6h", evidence: "复核标准由 3h 放宽至 6h", verifiedOwnWork: true },
        code: "factual_conflict",
      },
      // 4) 推测/待确认
      {
        input: { scope: "work" as const, kind: "global" as const, type: "fact", text: "可能下周上线按客户维度配置，暂未确认投放范围", evidence: "群里讨论可能下周上线但暂未确认" },
        code: "uncertain_or_ambiguous",
      },
      // 5) 缺少原文证据
      {
        input: { scope: "work" as const, kind: "global" as const, type: "fact", text: "系统支持自动归档", evidence: "" },
        code: "uncertain_or_ambiguous",
      },
      // 6) 重大决策 / 战略方向
      {
        input: { scope: "work" as const, kind: "global" as const, type: "goal", text: "年前工作主线收口为平台标准化落地单一主线，暂缓旧系统大改版", evidence: "例会确定年前聚焦平台标准化主线" },
        code: "major_decision",
      },
    ];
    for (const c of cases) {
      const d = classifyMemoryCandidate(c.input, { todayDate: "2026-12-23" });
      expect(d.action).toBe("needs_confirm");
      expect(String(d.reasonCode)).toBe(c.code);
    }
  });
});

describe("自动写入、进展合并、撤销与 work/private 物理隔离", () => {
  test("自动归档、自动入承诺、自动合并进展均保留原文证据并支持精准撤销（不伤原始记录与父条目）", () => {
    const today = dayOffset(0);
    const yesterday = dayOffset(-1);
    seed(`work/inbox/${yesterday}.md`, "## 10:00 | alpha\n原始记录绝不能被修改或删除\n");

    // 1) 自动入承诺
    const c1 = executeTriageForItem({
      scope: "work", kind: "global", type: "commitment",
      text: "我答应给 Hannah 整理平台推广建议与案例截图",
      evidence: "12-18 与 Hannah 单聊答应整理推广建议与案例截图",
      sourceDate: yesterday,
    }, { source: "curator_ingest", date: today, createCandidateOnConfirm: true });
    expect(c1.ok).toBe(true);
    if (!c1.ok) throw new Error((c1 as { msg: string }).msg);
    expect(c1.entry.action).toBe("auto_committed");
    expect(read("work/memory/commitments.md")).toContain("- [ ] 我答应给 Hannah 整理平台推广建议与案例截图");
    expect(read("work/memory/commitments.md")).toContain("证据：「12-18 与 Hannah 单聊答应整理推广建议与案例截图」");

    // 2) 已有承诺的进展更新 → 自动合并追加缩进进展行
    const c2 = executeTriageForItem({
      scope: "work", kind: "global", type: "commitment",
      text: "我答应给 Hannah 整理平台推广建议与案例截图，已约定周二同步可执行运营方案",
      evidence: "12-22 周会分工明确继续给 Hannah 提供可执行运营方案",
      sourceDate: yesterday,
      hint: { progressUpdate: true },
    }, { source: "curator_ingest", date: today, createCandidateOnConfirm: true });
    expect(c2.ok).toBe(true);
    if (!c2.ok) throw new Error((c2 as { msg: string }).msg);
    expect(c2.entry.action).toBe("auto_merged");
    expect(c2.entry.mergeMode).toBe("append_progress");
    const afterMerge = read("work/memory/commitments.md");
    expect(afterMerge).toContain(`  - 进展（${today}）：我答应给 Hannah 整理平台推广建议与案例截图，已约定周二同步可执行运营方案`);

    // 3) 撤销进展合并 → 只删进展行，保留原承诺，同时恢复该进展为待确认候选
    const uMerge = undoMemoryTriageEntry("work", c2.entry.id, { restoreToPending: true });
    expect(uMerge.ok).toBe(true);
    if (!uMerge.ok) throw new Error(uMerge.msg);
    expect(uMerge.restored).toBe(true);
    expect(read("work/memory/commitments.md")).not.toContain(`进展（${today}）`);
    expect(read("work/memory/commitments.md")).toContain("- [ ] 我答应给 Hannah 整理平台推广建议与案例截图");
    expect(listMemoryReview().items.some((it) => it.text.includes("已约定周二同步可执行运营方案"))).toBe(true);

    // 4) 撤销原承诺写入（不恢复）→ 正式文件移除；跨 scope 撤销拒绝；重复撤销拒绝
    expect(undoMemoryTriageEntry("private", c1.entry.id).ok).toBe(false);
    const uCommit = undoMemoryTriageEntry("work", c1.entry.id, { restoreToPending: false });
    expect(uCommit.ok).toBe(true);
    expect(read("work/memory/commitments.md")).not.toContain("Hannah 整理平台推广建议");
    expect(undoMemoryTriageEntry("work", c1.entry.id).ok).toBe(false);

    // 5) 原始收割文件纹丝不动
    expect(read(`work/inbox/${yesterday}.md`)).toContain("原始记录绝不能被修改或删除");
  });

  test("自动丢弃候选支持一键恢复到待确认，且恢复后不再被自动丢弃", () => {
    const today = dayOffset(0);
    const yesterday = dayOffset(-1);
    const d = executeTriageForItem({
      scope: "private", kind: "global", type: "low_value",
      text: "临时寒暄记录测试条目",
      evidence: "群里随便聊了一句",
      sourceDate: yesterday,
    }, { source: "curator_ingest", date: today, createCandidateOnConfirm: true });
    expect(d.ok).toBe(true);
    if (!d.ok) throw new Error((d as { msg: string }).msg);
    expect(d.entry.action).toBe("auto_discarded");
    expect(listMemoryReview().items).toHaveLength(0);

    const undone = undoMemoryTriageEntry("private", d.entry.id);
    expect(undone.ok).toBe(true);
    expect(listMemoryReview().items.some((it) => it.scope === "private" && it.text === "临时寒暄记录测试条目")).toBe(true);

    // 再次跑存量批处理：已撤销恢复的条目带着 undone: 标记，必须保留待确认，不会被再次自动丢弃
    const rerun = triagePendingCandidates({ scopes: ["private"], todayDate: today });
    expect(rerun.keptForConfirm.some((it) => it.text === "临时寒暄记录测试条目" && it.reasonCode === "manual_undo_restore")).toBe(true);
  });

  test("存量批处理幂等、按 work/private 隔离、同批去重并输出简报", () => {
    const today = dayOffset(0);
    const yesterday = dayOffset(-1);
    const fourDaysAgo = dayOffset(-4);
    const month = today.slice(0, 7);
    seed("work/projects/alpha/README.md", "# alpha\n\n## 已知陷阱\n");
    seed("private/projects/lab/README.md", "# lab\n\n## 已知陷阱\n");
    expect(createRole({ id: "owner-alpha", name: "Alpha Owner", scope: "work", type: "project", primaryProject: "alpha", projects: ["alpha"] }).ok).toBe(true);
    expect(createRole({ id: "owner-lab", name: "Lab Owner", scope: "private", type: "project", primaryProject: "lab", projects: ["lab"] }).ok).toBe(true);

    // work 全局：1 条事实 + 1 条承诺 + 1 条长期偏好 + 1 份空模板
    seed(`work/memory/_candidates/${yesterday}.md`, [
      "---", `date: ${yesterday}`, "scope: work", "status: pending_review", "---", "",
      `# ${yesterday} 记忆候选（待确认）`, "",
      "## [fact] Tool Gateway 通过内部接口接入业务系统",
      "- 证据：「向 Leo 核实 Tool Gateway 走内部接口而非内置 CLI」",
      "- 建议写入：facts.md", "",
      "## [commitment] 我答应明天给 Dave 同步复测结果",
      "- 证据：「周会上答应 Dave 同步复测结果」",
      "- 建议写入：commitments.md", "",
      "## [preference] 上会 Case 必须 100% 原始群聊一手验真",
      "- 证据：「确立铁律：上会 Case 100% 回溯原始群聊」",
      "- 建议写入：preferences.md", "",
    ].join("\n"));
    seed("work/memory/_candidates/2026-07-23.md", "---\ndate: 2026-07-23\nstatus: pending_review\n---\n\n# 2026-07-23 记忆候选（待确认）\n");

    // work 项目：1 条已知陷阱
    expect(createProjectCandidate("alpha", "work", {
      text: "BI 慢查询持锁可能阻塞新实例启动",
      evidence: "12-18 Mia 私聊确认 BI 慢查询阻塞新实例启动",
      kind: "pitfall",
      sourceDate: fourDaysAgo,
    }).ok).toBe(true);

    // private 角色：2 条几乎相同的原则（同批去重只留 1 条） + 1 条自回声（自动丢弃）
    expect(createRoleCandidate("owner-lab", { text: "简历叙事须核实本人主导的业务、技术决策、团队管理范围与交付效果，不把他人成果算作本人业绩", evidence: "复盘明确原则" }).ok).toBe(true);
    expect(createRoleCandidate("owner-lab", { text: "简历叙事须核实本人主导的业务、技术决策、团队管理范围和交付效果，不把他人工作算作本人业绩", evidence: "复盘明确原则" }).ok).toBe(true);
    expect(createRoleCandidate("owner-lab", { text: "个人记忆整理员聚焦非开发类目标、承诺、人物和偏好变化，排除开发会话项目决策", evidence: "提示词回声" }).ok).toBe(true);

    // dryRun 零写入
    const dry = triagePendingCandidates({ dryRun: true, todayDate: today });
    expect(dry.scanned).toBe(7);
    expect(existsSync(file("work/memory/facts.md"))).toBe(false);
    expect(existsSync(file(`work/memory/_triage/${month}.jsonl`))).toBe(false);

    // 正式执行
    const live = triagePendingCandidates({ todayDate: today });
    expect(live.summary.archived).toBe(2);   // fact + pitfall
    expect(live.summary.committed).toBe(1);  // commitment
    expect(live.summary.merged).toBe(1);     // duplicate role principle
    expect(live.summary.discarded).toBe(1);  // prompt echo
    expect(live.keptForConfirm).toHaveLength(2); // 1 work preference + 1 private role principle
    expect(existsSync(file("work/memory/_candidates/2026-07-23.md"))).toBe(false);
    expect(read("work/memory/facts.md")).toContain("Tool Gateway 通过内部接口接入业务系统");
    expect(read("work/memory/commitments.md")).toContain("- [ ] 我答应明天给 Dave 同步复测结果");
    expect(read("work/projects/alpha/README.md")).toContain("BI 慢查询持锁可能阻塞新实例启动");
    // 严格隔离：private 侧绝不出现 work 侧事实
    expect(existsSync(file("private/memory/facts.md"))).toBe(false);
    expect(listProjectCandidates("alpha", "work").ok && listProjectCandidates("alpha", "work")).toMatchObject({ ok: true, candidates: [] });
    const privRoleLeft = listRoleCandidates("owner-lab");
    expect(privRoleLeft.ok && privRoleLeft.candidates).toHaveLength(1);

    // 简报与 listMemoryReview 对齐
    const review = listMemoryReview();
    expect(review.items).toHaveLength(2);
    expect(review.briefing.today.archived).toBe(2);
    expect(review.briefing.today.committed).toBe(1);
    expect(review.briefing.today.merged).toBe(1);
    expect(review.briefing.today.discarded).toBe(1);
    expect(review.records.length).toBe(5);

    // 幂等重跑：不再改动已留待确认的 2 条
    const second = triagePendingCandidates({ todayDate: today });
    expect(second.scanned).toBe(2);
    expect(second.summary.total).toBe(0);
    expect(second.keptForConfirm).toHaveLength(2);
  });

  test("ingestGlobalMemoryItems 支持整理员自动分级且强制阻断跨 scope 与无证据写入", () => {
    const today = dayOffset(0);
    const res = ingestGlobalMemoryItems("private", today, [
      { type: "fact", text: "测试主机监控面板管理口在 18000 端口", evidence: "实机核验 192.0.2.10:18000", confidence: "high" },
      { type: "preference", text: "个人技术报告一律使用自包含 HTML 分享", evidence: "用户明确要求", confidence: "high" },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error((res as { msg: string }).msg);
    expect(res.summary.archived).toBe(1);
    expect(res.summary.needsConfirm).toBe(1);
    expect(read("private/memory/facts.md")).toContain("18000 端口");
    expect(existsSync(file("work/memory/facts.md"))).toBe(false);
    const brief = buildMemoryBriefing({ scopes: ["private"], todayDate: today });
    expect(brief.briefing.today.archived).toBe(1);
  });
});

describe("整理员 Shift 提示词同步（work-daily-curator / private-daily-curator）", () => {
  test("仅替换记忆提炼章节并保留飞书链接与其余配置，二次同步幂等", () => {
    const sampleWork = [
      "1. 身份与目标日换算",
      "2. 最高红线：严禁自动修改正式 `README.md` / `decisions.md` / `operations.md`。",
      "4. 职责 b · 飞书日会周表 https://example.feishu.cn/wiki/KEEP_ME",
      "",
      "5. 职责 c · 待核查记忆候选（旧版）",
      "   - 旧版说明",
      "",
      "6. 告警前缀边界（严格收紧）",
      "   - 保留告警说明",
    ].join("\n");
    const p1 = patchCuratorPrompt("work-daily-curator", sampleWork);
    expect(p1.changed).toBe(true);
    expect(p1.prompt).toContain("https://example.feishu.cn/wiki/KEEP_ME");
    expect(p1.prompt).toContain("autoTriage: true");
    expect(p1.prompt).toContain("6. 告警前缀边界");
    const p2 = patchCuratorPrompt("work-daily-curator", p1.prompt);
    expect(p2.changed).toBe(false);

    const dataDir = mkdtempSync(join(tmpdir(), "ownward-sync-shifts-"));
    try {
      writeFileSync(join(dataDir, "shifts.json"), JSON.stringify({
        version: 1,
        jobs: [
          { id: "work-daily-curator", name: "工作整理员", enabled: true, schedule: { kind: "cron", expr: "0 2 * * *" }, prompt: sampleWork, sessionTarget: "isolated", delivery: "announce", state: { nextRunAtMs: null, consecutiveErrors: 0 }, recentRuns: [], createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" },
        ],
      }));
      const dry = syncCuratorShiftPrompts({ dataRoot: dataDir, dryRun: true });
      expect(dry.results[0]).toMatchObject({ id: "work-daily-curator", found: true, changed: true });
      const live = syncCuratorShiftPrompts({ dataRoot: dataDir, dryRun: false });
      expect(live.results[0]).toMatchObject({ id: "work-daily-curator", found: true, changed: true });
      const again = syncCuratorShiftPrompts({ dataRoot: dataDir, dryRun: false });
      expect(again.results[0]).toMatchObject({ id: "work-daily-curator", found: true, changed: false });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
