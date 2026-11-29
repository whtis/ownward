// 主助手显示名跟 /api/state.assistantName 走（2026-11-05 用户点名：Ownward 和「ownward Owner」撞脸，改名「Tis 的工作伙伴」）
import { afterEach, expect, test } from "bun:test";
import { DEFAULT_ASSISTANT_NAME, assistantInitial, assistantName, setAssistantName } from "./assistant-name.ts";
import { projectOf, whoName } from "../work/list-model.ts";
import { contactGroups } from "../new/contacts.ts";

afterEach(() => setAssistantName(undefined));
const ask = { kind: "ask", who: { roleName: "", project: "" } } as any;

test("缺省 Ownward：分组名带「主助手」和 ownward 项目区分，头像 O", () => {
  expect(assistantName()).toBe(DEFAULT_ASSISTANT_NAME);
  expect(whoName(ask)).toBe("Ownward");
  expect(projectOf(ask)).toBe("Ownward 主助手");
  expect(assistantInitial()).toBe("O");
});

test("改名后列表、分组、新建里的联系人、头像都用新名字；搜旧名「主助手」照样找得到", () => {
  setAssistantName("  Tis 的工作伙伴 ");
  expect(assistantName()).toBe("Tis 的工作伙伴");
  expect(whoName(ask)).toBe("Tis 的工作伙伴");
  expect(projectOf(ask)).toBe("Tis 的工作伙伴");
  expect(assistantInitial()).toBe("T");
  expect(contactGroups([], [], "")[0]?.items[0]?.name).toBe("Tis 的工作伙伴");
  expect(contactGroups([], [], "工作伙伴")[0]?.key).toBe("assistant");
  expect(contactGroups([], [], "主助手")[0]?.key).toBe("assistant");
});

test("老 daemon 没这个字段 / 空串 → 回缺省", () => {
  setAssistantName("x"); setAssistantName(""); expect(assistantName()).toBe("Ownward");
  setAssistantName("x"); setAssistantName(null); expect(assistantName()).toBe("Ownward");
});
