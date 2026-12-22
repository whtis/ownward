import { describe, expect, test } from "bun:test";
import { coreSections, extractReadmeCoreParts, pickRelevant, queryTokens, relevance, splitEntries } from "./memory-select.ts";

describe("记忆按需取", () => {
  test("关键词：英文单词和中文二字词，虚词不算", () => {
    const t = queryTokens("帮我看一下 ClaimCompany 公海认领的接口");
    expect(t.has("claimcompany")).toBe(true);
    expect(t.has("公海")).toBe(true);
    expect(t.has("认领")).toBe(true);
    expect(t.has("一下")).toBe(false);
    expect(t.has("帮我")).toBe(false);
  });
  test("相关性：命中几个不同的词", () => {
    const t = queryTokens("巡检 完成率 大区");
    expect(relevance("- 巡检完成率按大区统计，周末不巡检", t)).toBeGreaterThanOrEqual(3);
    expect(relevance("- 改了 audio_record_entity 的索引", queryTokens("audio_record_entity 这个表又慢了"))).toBe(2);   // 标识符单独命中就够格
    expect(relevance("- 登录用飞书", t)).toBe(0);
  });
  test("条目：列表按项拆，续行归上一条", () => {
    expect(splitEntries("# 决策\n- a\n  续行\n- b\n\n- c")).toEqual(["- a\n  续行", "- b", "- c"]);
    expect(splitEntries("第一段\n\n第二段")).toEqual(["第一段", "第二段"]);
  });
  test("挑相关的装进预算：不相关的不带，同分保持原顺序，超过条数上限不带", () => {
    const r = pickRelevant(["- 登录走飞书", "- 巡检周末不跑", "- 巡检完成率按大区", "- 无关"], queryTokens("巡检 大区"), 1000);
    expect(r.picked).toEqual(["- 巡检完成率按大区", "- 巡检周末不跑"]);
    expect(r.rest).toBe(2);
    expect(pickRelevant(["- 巡检a", "- 巡检b", "- 巡检c"], queryTokens("巡检"), 1000, 2).picked).toHaveLength(2);
    expect(pickRelevant(["- 巡检" + "长".repeat(300)], queryTokens("巡检"), 50).picked).toEqual([]);
  });
  test("README 只取现状和已知陷阱，空模板不算；超长现状绝不挤没已知陷阱", () => {
    const md = "# X\n\n## 现状\n上线了 A\n\n## 已知陷阱\n- 别动 B\n\n## 决策\n- 很长的决策";
    expect(coreSections(md, 500)).toBe("**现状**\n上线了 A\n\n**已知陷阱**\n- 别动 B");
    expect(coreSections("## 现状\n(项目当前状态)\n\n## 已知陷阱\n", 500)).toBe("");
    const longStatusMd = `# X\n\n## 现状\n${"现状说明".repeat(200)}\n\n## 已知陷阱\n- 关键陷阱绝不能被挤没\n`;
    const out = coreSections(longStatusMd, 300);
    expect(out).toContain("关键陷阱绝不能被挤没");
  });

  test("长证据决策不再被 pickRelevant 整条跳过：先保住正文与简短来源", () => {
    const longDecision = `- 巡检完成率按大区负责人统计\n  - 来源：日报 2026-12-10 · 晋升于 2026-12-15\n  - 证据：「${"非常冗长的聊天原文证据片段".repeat(30)}」`;
    const r = pickRelevant([longDecision], queryTokens("巡检完成率 大区"), 260, 4);
    expect(r.picked).toHaveLength(1);
    expect(r.picked[0]).toContain("巡检完成率按大区负责人统计");
    expect(r.picked[0]).not.toContain("非常冗长的聊天原文证据片段");
  });
});

import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { projectMemoryCore, projectMemoryDigest } from "./project-knowledge.ts";
import { formatProjectStatusDoc } from "./project-status-doc.ts";

describe("项目核心摘要", () => {
  const base = mkdtempSync(join(tmpdir(), "ownward-core-")), dir = join(base, "demo");
  mkdirSync(join(dir, "log"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "# demo\n\n## 现状\n巡检 01:00 跑，09:00 发日报\n\n## 已知陷阱\n- 周末不巡检\n\n## 决策\n- 见 decisions.md\n");
  writeFileSync(join(dir, "decisions.md"), "# demo · 项目决策\n\n- 巡检完成率按大区负责人下的团队算\n- 登录统一走飞书\n- 日报 Top 3 按完成率排\n");
  writeFileSync(join(dir, "log", "2026-10.md"), "# 2026-10\n\n## 2026-10-30 10:00 巡检上线\n- **Problem**: 巡检完成率不准\n- **Solution**: 按大区重算\n\n## 2026-10-20 10:00 改登录页\n- **Problem**: 登录慢\n- **Solution**: 加缓存\n");
  test("带现状和陷阱；决策、日志只挑相关的；其余给目录和路径", () => {
    const t = projectMemoryCore(base, "demo", { query: "巡检完成率 大区 不准", budget: 1200, label: "主项目记忆" });
    expect(t).toContain("巡检 01:00 跑");
    expect(t).toContain("周末不巡检");
    expect(t).toContain("巡检完成率按大区负责人下的团队算");
    expect(t).not.toContain("登录统一走飞书");
    expect(t).toContain("decisions.md（另有");
    expect(t).toContain(`完整记忆在 ${dir}/`);
  });
  test("次要项目没命中：只给路径，不带现状", () => {
    const t = projectMemoryCore(base, "demo", { query: "改一下 Kafka 消费组", budget: 500, label: "项目记忆", secondary: true });
    expect(t).toContain("没找到相关的记录");
    expect(t).not.toContain("巡检 01:00 跑");
  });

  test("自动现状 status.md 优先注入、>14 天标可能过时、>30 天退出 core 常驻（但已知陷阱永不丢失），full 模式也读得到", () => {
    const b2 = mkdtempSync(join(tmpdir(), "ownward-core-st-")), d2 = join(b2, "svc");
    mkdirSync(d2, { recursive: true });
    writeFileSync(join(d2, "README.md"), "# svc\n\n## 定位\n核心服务网关\n\n## 已知陷阱\n- 禁止绕过 Host 校验\n");
    const freshDoc = formatProjectStatusDoc({ project: "svc", scope: "", asOf: "2026-12-15", generatedAt: "2026-12-16T00:00:00Z", inputHash: "sha256:1" }, "# svc\n\n> auto\n\n## 已合入主干\n- [2026-12-15 `abc12345`] fix: auth guard");
    writeFileSync(join(d2, "status.md"), freshDoc.markdown);
    const nowMs = Date.parse("2026-12-16T12:00:00+08:00");
    const coreFresh = projectMemoryCore(b2, "svc", { query: "auth", budget: 1200, label: "主项目记忆", nowMs });
    expect(coreFresh).toContain("核心服务网关");
    expect(coreFresh).toContain("当前现状（自动，截至 2026-12-15）");
    expect(coreFresh).toContain("fix: auth guard");
    expect(coreFresh).toContain("禁止绕过 Host 校验");

    const staleDoc = formatProjectStatusDoc({ project: "svc", scope: "", asOf: "2026-11-28", generatedAt: "2026-12-16T00:00:00Z", inputHash: "sha256:2" }, "# svc\n\n## 已合入主干\n- old stale line");
    writeFileSync(join(d2, "status.md"), staleDoc.markdown);
    const coreStale = projectMemoryCore(b2, "svc", { query: "auth", budget: 1200, label: "主项目记忆", nowMs });
    expect(coreStale).toContain("可能过时");

    const expiredDoc = formatProjectStatusDoc({ project: "svc", scope: "", asOf: "2026-11-01", generatedAt: "2026-12-16T00:00:00Z", inputHash: "sha256:3" }, "# svc\n\n## 已合入主干\n- expired line");
    writeFileSync(join(d2, "status.md"), expiredDoc.markdown);
    const coreExp = projectMemoryCore(b2, "svc", { query: "auth", budget: 1200, label: "主项目记忆", nowMs });
    expect(coreExp).not.toContain("expired line");
    expect(coreExp).toContain("status.md（截至 2026-11-01，已超过 30 天未更新）");
    expect(coreExp).toContain("禁止绕过 Host 校验");

    const full = projectMemoryDigest(b2, "svc", { budget: 4000, label: "主项目记忆", nowMs });
    expect(full).toContain("自动现状");
    expect(full).toContain("expired line");
    expect(full).not.toContain("- status.md"); // 已在 CORE_DOCS 中，不再重复列到「其它文档」

    // P2-02 + N-01：新骨架「## 定位与架构」必须被正确提取并进 core；### 部署与「（项目当前状态未确认前禁止部署）」绝不误删
    const subPitMd = "# svc\n\n## 定位与架构\n核心服务网关\n\n## 已知陷阱\n### 部署\n- 不得删除备份\n（项目当前状态未确认前禁止部署）\n";
    expect(extractReadmeCoreParts(subPitMd).overview).toBe("核心服务网关");
    expect(coreSections(subPitMd, 400)).toContain("不得删除备份");
    expect(coreSections(subPitMd, 400)).toContain("项目当前状态未确认前禁止部署");

    // P2-01：常规 1200、小预算 100 及长路径次要项目 500 均严格 <= opts.budget
    const b3 = mkdtempSync(join(tmpdir(), "ownward-core-cap-")), d3 = join(b3, "big");
    mkdirSync(join(d3, "log"), { recursive: true });
    writeFileSync(join(d3, "README.md"), `# big\n\n## 定位与架构\n${"长定位架构描述".repeat(120)}\n\n## 已知陷阱\n- 关键陷阱必须保底留住\n`);
    writeFileSync(join(d3, "status.md"), formatProjectStatusDoc({ project: "big", scope: "", asOf: "2026-12-15", generatedAt: "2026-12-16T00:00:00Z", inputHash: "sha256:z" }, `# big\n\n## 已合入主干\n${"- [2026-12-15 `12345678`] 非常长的提交信息用于压测核心摘要预算上限\n".repeat(12)}`).markdown);
    writeFileSync(join(d3, "decisions.md"), `# big\n\n${"- 关于核心架构预算上限的一条很长的决策说明\n".repeat(15)}`);
    for (let i = 0; i < 12; i++) writeFileSync(join(d3, `very-long-extra-doc-filename-number-${i}-architecture-notes.md`), "# extra");
    const capped = projectMemoryCore(b3, "big", { query: "核心架构 预算", budget: 1200, label: "主项目记忆", nowMs });
    expect(capped.length).toBeLessThanOrEqual(1200);
    expect(capped).toContain("关键陷阱必须保底留住");
    expect(capped).toContain("长定位架构描述");
    expect(projectMemoryCore(b3, "big", { query: "核心架构", budget: 100, label: "主项目记忆", nowMs }).length).toBeLessThanOrEqual(100);
    expect(projectMemoryCore(b3, "big", { query: "不相关词", budget: 80, label: "项目记忆", secondary: true, nowMs }).length).toBeLessThanOrEqual(80);
  });
});
