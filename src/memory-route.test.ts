// 日报提取的候选记忆按项目分流：决策属于某个有负责角色的项目，就进那个项目的候选（角色页审）。
// 修的问题：memory/_candidates 积了 33 天 73 条没人合（2026-10 生产数据），其中 49 条决策大多写明了
// 该进哪个项目——混在一个大堆里审不动，分到各自角色名下才有上下文。
import { describe, expect, test } from "bun:test";
import { routeCandidates } from "./memory.ts";

describe("routeCandidates", () => {
  test("只有「决策 + 有负责角色的项目」才分出去；人物/承诺/目标、没归属或项目没角色的留在当日这份", () => {
    const owned = new Set(["acme-app", "biz-ops"]);
    const cands = [
      { type: "decision", text: "白名单开关存 DB", project: "ACME-App" },
      { type: "decision", text: "跨项目的约定", project: "" },
      { type: "decision", text: "没有角色的项目", project: "ghost" },
      { type: "commitment", text: "周五前给评审意见", project: "acme-app" },
      { type: "person", text: "新认识的对接人" },
      { type: "decision", text: "周报模板唯一化", project: "biz-ops" },
      null,
    ];
    const { toProject, rest } = routeCandidates(cands, owned);
    expect(toProject.map((x) => [x.slug, x.c.text])).toEqual([["acme-app", "白名单开关存 DB"], ["biz-ops", "周报模板唯一化"]]);
    expect(rest.map((c) => c?.text ?? null)).toEqual(["跨项目的约定", "没有角色的项目", "周五前给评审意见", "新认识的对接人", null]);
  });

  test("角色判断原则与跨项目角色决策分流进 toRole，不在岗的角色留在 rest", () => {
    const owned = new Set(["acme-app"]);
    const roleIds = new Set(["dev", "domain-biz-ops"]);
    const cands = [
      { type: "role_principle", text: "跨项目评审必须附验证命令与结果", role: "DEV" },
      { type: "principle", text: "日报只写第一人称实证", role: "domain-biz-ops" },
      { type: "decision", text: "多仓联调接口版本统一放 header", project: "", role: "dev" },
      { type: "decision", text: "白名单存 DB", project: "acme-app", role: "dev" },
      { type: "role_principle", text: "孤儿角色的原则", role: "ghost" },
      { type: "role_principle", text: "没指定角色的原则", role: "" },
    ];
    const { toProject, toRole, rest } = routeCandidates(cands, owned, roleIds);
    expect(toProject.map((x) => [x.slug, x.c.text])).toEqual([["acme-app", "白名单存 DB"]]);
    expect(toRole.map((x) => [x.roleId, x.c.text])).toEqual([
      ["dev", "跨项目评审必须附验证命令与结果"],
      ["domain-biz-ops", "日报只写第一人称实证"],
      ["dev", "多仓联调接口版本统一放 header"],
    ]);
    expect(rest.map((c) => c.text)).toEqual(["孤儿角色的原则", "没指定角色的原则"]);
  });
});

// 2026-10-25：自己开发记录里的决策自动记入，不再让人审自己的决定。「是不是我做的」由证据原文能否在
// 当天会话收割/任务里逐字找到来定——日报素材里还有飞书上别人说的话，那些必须仍走候选
describe("evidenceInOwnWork", () => {
  const own = "## 10:20 voice-bot 岗位文档\n结论：新建岗位文档时，「所有岗位基础信息」取数顺序：先取旧资料中适用于所有岗位的人选要求，缺项再从新需求文档补。";
  test("证据逐字出自开发记录（忽略空白和引号）", async () => {
    const { evidenceInOwnWork } = await import("./memory.ts");
    expect(evidenceInOwnWork("「新建岗位文档时，“所有岗位基础信息”取数顺序：先取旧资料中适用于所有岗位的人选要求」", own)).toBe(true);
  });
  test("证据来自别人消息（不在开发记录里）、被改写、太短或为空：都不算", async () => {
    const { evidenceInOwnWork } = await import("./memory.ts");
    expect(evidenceInOwnWork("张三：驾驶舱灰度表废弃，统一改称开放状态", own)).toBe(false);
    expect(evidenceInOwnWork("岗位文档的基础信息优先从旧资料里拿", own)).toBe(false);
    expect(evidenceInOwnWork("取数顺序", own)).toBe(false);
    expect(evidenceInOwnWork("", own)).toBe(false);
    expect(evidenceInOwnWork("新建岗位文档时取数顺序：先取旧资料中适用于所有岗位的人选要求", "")).toBe(false);
  });
});
