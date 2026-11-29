import { describe, expect, test } from "bun:test";
import { coreSections, pickRelevant, queryTokens, relevance, splitEntries } from "./memory-select.ts";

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
  test("README 只取现状和已知陷阱，空模板不算", () => {
    const md = "# X\n\n## 现状\n上线了 A\n\n## 已知陷阱\n- 别动 B\n\n## 决策\n- 很长的决策";
    expect(coreSections(md, 500)).toBe("**现状**\n上线了 A\n\n**已知陷阱**\n- 别动 B");
    expect(coreSections("## 现状\n(项目当前状态)\n\n## 已知陷阱\n", 500)).toBe("");
  });
});

import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { projectMemoryCore } from "./project-knowledge.ts";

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
});
