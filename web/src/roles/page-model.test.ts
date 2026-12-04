// 角色页纯逻辑：分组、候选按来源日期筛 / 批量口径、来源解析、表单提交体、上级候选、最近会话。
import { describe, expect, test } from "bun:test";
import { batchIds, candidateSource, formFromRole, isAutoRoleDesc, parentOptions, pcFiltered, pendingSummary, recentForRole, roleEngineIsDefault, roleEngineText, roleMeta, rolePayload, roleSections, roleTimelineProject, safeColor, safeIcon } from "./page-model.ts";
import type { RoleFull } from "./types.ts";

const R = (id: string, x: Partial<RoleFull> = {}): RoleFull => ({ id, name: id, status: "active", ...x });

describe("roleSections", () => {
  const list = [
    R("lead", { type: "lead" }), R("owner-a", { type: "project", origin: "auto", primaryProject: "a" }),
    R("old", { type: "project", origin: "auto", status: "archived" }), R("owner-b", { type: "project", origin: "auto", primaryProject: "b" }),
    R("ops", { type: "project", origin: "domain", primaryProject: "ops" }), R("manual", { type: "project", origin: "", primaryProject: "c" }), R("legacy", {}),
  ];
  test("按 roleGroup 分三组，组内在岗在前、归档沉底；空组不出", () => {
    const s = roleSections(list);
    expect(s.map((x) => x.key)).toEqual(["owner", "domain", "cross"]);
    expect(s[0].roles.map((r) => r.id)).toEqual(["owner-a", "owner-b", "manual", "old"]);
    expect(s[1].roles.map((r) => r.id)).toEqual(["ops"]);
    // 旧 role.json 没有 type：按 lead 读，归跨项目
    expect(s[2].roles.map((r) => r.id)).toEqual(["lead", "legacy"]);
    expect(roleSections([R("x", { type: "lead" })]).map((x) => x.key)).toEqual(["cross"]);
  });
  test("搜索：名字 / id / 主项目 / 关联项目", () => {
    expect(roleSections(list, "OPS").flatMap((s) => s.roles.map((r) => r.id))).toEqual(["ops"]);
    expect(roleSections(list, "b").flatMap((s) => s.roles.map((r) => r.id))).toContain("owner-b");
  });
  test("待审汇总与名字下一行", () => {
    const p = pendingSummary([R("a", { pendingCandidates: 2 }), R("b"), R("c", { pendingCandidates: 5 })]);
    expect(p).toMatchObject({ total: 7 });
    expect(p.roles.map((r) => r.id)).toEqual(["c", "a"]);
    expect(roleMeta(R("d", { origin: "domain", type: "project" }))).toBe("按领域分工");
    expect(roleMeta(R("e", { type: "project" }))).toBe("主项目未设置");
    expect(roleMeta(R("f", { type: "lead", childCount: 2 }))).toBe("2 个项目专家");
    expect(roleMeta(R("g", { type: "lead", projects: ["x"] }))).toBe("1 个项目");
  });
});

describe("项目候选按来源日期筛", () => {
  const now = Date.parse("2026-11-04T12:00:00");
  const list = [{ id: "a", sourceDate: "2026-11-03" }, { id: "b", sourceDate: "2026-08-01" }, { id: "c", sourceDate: "" }, { id: "d", sourceDate: "2026-10-29" }];
  test("近 7 天 / 更早 / 全部；没有来源日期的算近期（不当旧账丢）", () => {
    expect(pcFiltered(list, "all", now).map((c) => c.id)).toEqual(["a", "b", "c", "d"]);
    expect(pcFiltered(list, "recent", now).map((c) => c.id)).toEqual(["a", "c", "d"]);
    expect(pcFiltered(list, "old", now).map((c) => c.id)).toEqual(["b"]);
  });
  test("批量只算当前筛选下勾着的", () => {
    expect(batchIds(list, "old", new Set(["a", "b"]), now)).toEqual(["b"]);
    expect(batchIds(list, "all", new Set(["a", "b"]), now)).toEqual(["a", "b"]);
    expect(batchIds(list, "recent", new Set(), now)).toEqual([]);
  });
  test("来源：日报 / 对话 / 未知", () => {
    expect(candidateSource("digest:2026-11-01")).toEqual({ kind: "digest", date: "2026-11-01" });
    expect(candidateSource("c-123")).toEqual({ kind: "chat", id: "c-123" });
    expect(candidateSource("-")).toEqual({ kind: "unknown" });
    expect(candidateSource("<x>")).toEqual({ kind: "unknown" });
    expect(candidateSource(undefined)).toEqual({ kind: "unknown" });
  });
});

describe("表单", () => {
  test("负责人清空主项目 / 上级；主项目并进关联项目；新建要合法 id", () => {
    const f = { ...formFromRole(null), name: " 研发 ", type: "lead" as const, primary: "x", parent: "p", id: "dev", color: "red", icon: "evil" };
    expect(rolePayload(f, false, false)).toEqual({ body: { name: "研发", description: "", icon: "star", color: "#5b8def", instructions: "", projects: [], type: "lead", primaryProject: "", parentRoleId: "", id: "dev" } });
    const e = { ...f, type: "project" as const, projects: ["y"] };
    expect(rolePayload(e, true, true)).toMatchObject({ body: { projects: ["y", "x"], primaryProject: "x", parentRoleId: "p" } });
    expect((rolePayload(e, true, true) as { body: Record<string, unknown> }).body.id).toBeUndefined();
    expect(rolePayload({ ...f, scope: "work" }, false, true)).toMatchObject({ body: { scope: "work" } });
    expect(rolePayload({ ...f, name: "" }, false, false)).toMatchObject({ field: "name" });
    expect(rolePayload({ ...e, primary: "" }, true, false)).toMatchObject({ field: "primary" });
    expect(rolePayload({ ...f, id: "Dev!" }, false, false)).toMatchObject({ field: "id" });
    expect(rolePayload({ ...f, id: "d" }, false, false)).toMatchObject({ field: "id" });
  });
  test("引擎三件套：旧角色读出来是空（走默认），配了的原样带进提交体，空串不落盘", () => {
    // 旧 role.json（没有 engine/model/effort）：表单三个字段都是空串，展示成「默认引擎」
    const legacy = R("dev", { type: "lead" });
    const f0 = formFromRole(legacy);
    expect([f0.engine, f0.model, f0.effort]).toEqual(["", "", ""]);
    expect(roleEngineIsDefault(legacy)).toBe(true);
    expect(roleEngineText(legacy)).toBe("claude");
    // 新建：三个字段一个都没配时不许写空字段（旧文件的键集保持不变）
    const body0 = (rolePayload({ ...f0, name: "研发", id: "dev" }, false, false) as { body: Record<string, unknown> }).body;
    for (const k of ["engine", "model", "effort"]) expect(k in body0).toBe(false);
    // 编辑：必须显式发空串，updateRole 才会删掉旧键（「改回默认引擎」要真能生效）
    const body0e = (rolePayload({ ...f0, name: "研发" }, true, false) as { body: Record<string, unknown> }).body;
    expect([body0e.engine, body0e.model, body0e.effort]).toEqual(["", "", ""]);
    // 配了：原样提交；前后空白去掉；只配一半也可以（缺的那半由后端按默认解析）
    const f1 = formFromRole(R("dev", { engine: "codex", model: " gpt-5.6-sol ", effort: "high" }));
    expect([f1.engine, f1.model, f1.effort]).toEqual(["codex", " gpt-5.6-sol ", "high"]);
    const body1 = (rolePayload({ ...f1, name: "研发", id: "dev" }, true, false) as { body: Record<string, unknown> }).body;
    expect([body1.engine, body1.model, body1.effort]).toEqual(["codex", "gpt-5.6-sol", "high"]);
    // 展示串：引擎 · 型号 · 档位，缺的跳过（旧值不会显示成 undefined）；未写 engine 但 model 自带 provider 前缀时不硬拼 claude
    expect(roleEngineText({ engine: "codex", model: "gpt-5.6-sol", effort: "high" })).toBe("codex · gpt-5.6-sol · high");
    expect(roleEngineText({ engine: "codebuddy" })).toBe("codebuddy");
    expect(roleEngineText({ model: "codex/gpt-6.1-sol" })).toBe("codex/gpt-6.1-sol");
    expect(roleEngineText({ model: "codex/gpt-6.1-sol", effort: "high" })).toBe("codex/gpt-6.1-sol · high");
    expect(roleEngineIsDefault({ engine: "codex" })).toBe(false);
    expect(roleEngineIsDefault(null)).toBe(true);
    expect(isAutoRoleDesc("ownward 的项目负责人：派到这个仓库的任务默认由它接")).toBe(true);
    expect(isAutoRoleDesc("顾问通话与 AI 通话平台")).toBe(false);
  });
  test("颜色 / 图标白名单", () => {
    expect(safeColor("#AABBCC")).toBe("#AABBCC");
    expect(safeColor("red;background:url(x)")).toBe("#5b8def");
    expect(safeIcon("code")).toBe("code");
    expect(safeIcon("__proto__x")).toBe("star");
    // 评审 L4：原型链上的键不算图标
    for (const k of ["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf"]) expect(safeIcon(k)).toBe("star");
  });
  test("可选上级：同 scope 在岗负责人，排除自己 / 冲突 / 归档", () => {
    const list = [R("l1", { type: "lead", scope: "work" }), R("l2", { type: "lead", scope: "private" }), R("l3", { type: "lead", scope: "work", status: "archived" }),
      R("l4", { type: "lead", scope: "work", conflict: true }), R("p", { type: "project", scope: "work" }), R("me", { type: "lead", scope: "work" })];
    expect(parentOptions(list, "work", "me").map((r) => r.id)).toEqual(["l1"]);
  });
});

test("最近会话：按 roleId，没有 roleId 的老会话按名字；新的在前", () => {
  const base = { project: "p", title: "t", askTitle: "", providerId: "claude", status: "exited", uncertain: false, runnerState: { pending: [], turn: "idle" }, startedAt: "", msgs: 1, last: "" };
  const rows = [{ ...base, id: "1", roleId: "erp", lastAt: 1 }, { ...base, id: "2", roleName: "ERP Owner", lastAt: 3 }, { ...base, id: "3", roleId: "other", roleName: "ERP Owner", lastAt: 2 }];
  expect(recentForRole(rows, { id: "erp", name: "ERP Owner" }).map((r) => r.id)).toEqual(["2", "1"]);
});

test("roleTimelineProject：优先主项目，其次首个关联项目，无项目返回空串", () => {
  expect(roleTimelineProject({ primaryProject: "erp", projects: ["other", "erp"] })).toBe("erp");
  expect(roleTimelineProject({ primaryProject: "", projects: ["", "alpha", "beta"] })).toBe("alpha");
  expect(roleTimelineProject({ primaryProject: undefined, projects: [] })).toBe("");
  expect(roleTimelineProject(null)).toBe("");
});
