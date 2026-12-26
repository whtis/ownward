import { describe, expect, test } from "bun:test";
import type { RoleView } from "../types.ts";
import { contactGroups, contactMatches, draftItemId, sortRoles } from "./contacts.ts";
import { roleGroup, roleKind, roleUsable } from "../roles/model.ts";
import { paneKind } from "./route-kinds.ts";

const r = (id: string, o: Partial<RoleView> = {}): RoleView => ({ id, name: id, status: "active", type: "project", origin: "auto", primaryProject: id, dirs: [`/ws/${id}`], ...o });
const ROLES = [
  r("erp", { name: "ERP Owner", description: "客户管理后台" }),
  r("api-gateway", { name: "api-gateway Owner" }),
  r("ops", { name: "运维", origin: "domain", type: "lead", primaryProject: "", dirs: ["/ws"] }),
  r("arch", { name: "架构负责人", type: "lead", origin: "", primaryProject: "", projects: ["erp", "api-gateway"], dirs: ["/ws/erp", "/ws/api-gateway"] }),
  r("old", { status: "archived" }),
  r("dup", { conflict: true }),
  r("nodir", { primaryProject: "", dirs: [] }),
];

describe("＋ 新建的联系人", () => {
  test("分组：主助手 / 项目 Owner / 领域 / 跨项目 / 其他；归档、冲突、没目录的不列", () => {
    const g = contactGroups(ROLES, [], "");
    expect(g.map((x) => x.key)).toEqual(["assistant", "owner", "domain", "cross", "other"]);
    expect(g.find((x) => x.key === "owner")!.items.map((x) => x.key)).toEqual(["role:api-gateway", "role:erp"]);
    expect(g.find((x) => x.key === "domain")!.items.map((x) => x.key)).toEqual(["role:ops"]);
    expect(g.find((x) => x.key === "cross")!.items.map((x) => x.key)).toEqual(["role:arch"]);
    expect(g.find((x) => x.key === "other")!.items.map((x) => x.key)).toEqual(["dir"]);
    expect(roleUsable(ROLES[4])).toBe(false);
    expect([roleGroup(ROLES[2]), roleKind(ROLES[2]), roleKind(ROLES[0]), roleKind(ROLES[3])]).toEqual(["domain", "领域角色", "项目 Owner", "职能负责人"]);
  });

  test("最近派过活的角色排前面，其余按名字", () => {
    expect(sortRoles(ROLES, [{ roleName: "ERP Owner", lastAt: 5 }, { roleName: "ERP Owner", lastAt: 2 }]).map((x) => x.id)).toEqual(["erp", "arch", "ops", "api-gateway"]);   // zh 排序：汉字在拉丁字母前（同旧 web）
  });

  test("搜索：按名字 / 项目 / 描述，空格分词都要命中；没有角色列表时其余几组照样在", () => {
    expect(contactGroups(ROLES, [], "客户").flatMap((x) => x.items.map((i) => i.key))).toEqual(["role:erp"]);
    expect(contactGroups(ROLES, [], "api-gateway").flatMap((x) => x.items.map((i) => i.key))).toEqual(["role:api-gateway", "role:arch"]);
    expect(contactGroups(ROLES, [], "owner erp").flatMap((x) => x.items.map((i) => i.key))).toEqual(["role:erp"]);
    expect(contactGroups(ROLES, [], "主助手").map((x) => x.key)).toEqual(["assistant"]);
    expect(contactGroups(null, [], "").map((x) => x.key)).toEqual(["assistant", "other"]);
    expect(contactMatches("", "x")).toBe(true);
    expect(draftItemId("assistant")).toBe("assistant");
    expect(draftItemId("role:erp")).toBe("new:role:erp");
  });
});

test("地址前缀 → 中间栏的页", () => {
  expect(paneKind("work-library")).toBeNull();
  expect(["new:dir", "new:chat", "chat:c1", "new:assistant", "new:role:erp", "assistant-today", "assistant", "as:u1", "cc:h/x", "20261104-abcd", "pr:o/r#1", "roles", "role:erp", "role:new", null].map(paneKind))
    .toEqual(["dir", null, null, "assistant", "draft", null, "assistant", "assistant", "cc", null, "pr", "roles", "roles", "roles", null]);
});
