import { describe, expect, test } from "bun:test";
import type { RolePreview } from "../types.ts";
import { DIR_MATCHING_MSG, dirsKey, dispatchBody, MATCHING_MSG, PICK_MSG, pickCandidates, roleHint, roleOptions, roleSubmit, STANDBY_TASK, validateDispatch, type DispatchFields } from "./dispatch-model.ts";

const pv = (auto: Partial<RolePreview["auto"]>): RolePreview => ({ auto: { roleId: "", name: "", willCreate: false, reason: "", ...auto }, cross: null });
const D = dirsKey("/ws/a", [], true);
const base: DispatchFields = { dir: "/ws/a", task: "改个按钮", extraDirs: [], bg: true, provider: "claude", worktree: true, model: "", effort: "", permission: "", images: [] };

describe("谁来接（旧 workRoleSubmit / renderWorkRoleHint）", () => {
  test("点名 / 不用：原样发；自动：目录刚改先拦，按描述匹配的点名发、描述改了先拦、拿不准先拦", () => {
    expect(roleSubmit({ choice: "erp", preview: null, previewTask: "", previewDirs: "", dirs: D }, "x")).toEqual({ role: "erp" });
    expect(roleSubmit({ choice: "none", preview: null, previewTask: "", previewDirs: "", dirs: D }, "x")).toEqual({ role: "none" });
    expect(roleSubmit({ choice: "auto", preview: pv({ roleId: "own" }), previewTask: "", previewDirs: "old", dirs: D }, "x")).toEqual({ block: DIR_MATCHING_MSG });
    expect(roleSubmit({ choice: "auto", preview: pv({ roleId: "own" }), previewTask: "", previewDirs: D, dirs: D }, "x")).toEqual({ role: "auto" });
    const byTask = pv({ roleId: "ops", name: "运维", by: "task" });
    expect(roleSubmit({ choice: "auto", preview: byTask, previewTask: "x", previewDirs: D, dirs: D }, "x")).toEqual({ role: "ops" });
    expect(roleSubmit({ choice: "auto", preview: byTask, previewTask: "旧描述", previewDirs: D, dirs: D }, "x")).toEqual({ block: MATCHING_MSG });
    const unsure = pv({ by: "task", candidates: [{ id: "a", name: "A" }, { id: "b", name: "B" }] });
    expect(roleSubmit({ choice: "auto", preview: unsure, previewTask: "x", previewDirs: D, dirs: D }, "x")).toEqual({ block: PICK_MSG });
    expect(pickCandidates({ choice: "auto", preview: unsure }).map((c) => c.id)).toEqual(["a", "b"]);
    expect(pickCandidates({ choice: "a", preview: unsure })).toEqual([]);
    // 描述空：按描述匹配的预览不点名
    expect(roleSubmit({ choice: "auto", preview: byTask, previewTask: "", previewDirs: D, dirs: D }, "")).toEqual({ role: "auto" });
  });

  test("提示文案", () => {
    const roles = [{ id: "erp", name: "ERP", type: "project", origin: "auto" }];
    expect(roleHint({ choice: "none", preview: null }, roles, true).text).toBe("不带角色记忆，agent 从零了解项目");
    expect(roleHint({ choice: "erp", preview: null }, roles, true).text).toBe("由「ERP」接手 · 项目 Owner");
    expect(roleHint({ choice: "gone", preview: null }, roles, true)).toEqual({ text: "这个角色读不到了，刷新一下", tone: "warn" });
    expect(roleHint({ choice: "auto", preview: null }, roles, false).text).toBe("选好目录后自动匹配这个项目的 Owner");
    expect(roleHint({ choice: "auto", preview: null }, roles, true).text).toBe("正在匹配…");
    expect(roleHint({ choice: "auto", preview: pv({ roleId: "x", name: "运维", by: "task", why: "像运维的活" }) }, roles, true).text).toBe("由「运维」接手 · 按任务描述匹配（像运维的活）");
    expect(roleHint({ choice: "auto", preview: pv({ name: "a Owner", willCreate: true }) }, roles, true)).toEqual({ text: "将自动生成「a Owner」接手——这个项目还没有 Owner", tone: "new" });
    expect(roleHint({ choice: "auto", preview: pv({ candidates: [{ id: "a", name: "A" }], reason: "拿不准" }) }, roles, true)).toEqual({ text: "拿不准", tone: "warn" });
    expect(roleOptions([...roles, { id: "d", name: "D", origin: "domain", type: "lead" }, { id: "l", name: "L", type: "lead", origin: "" }, { id: "z", name: "Z", status: "archived" }]).map((g) => [g.label, g.roles.map((r) => r.id)]))
      .toEqual([["项目 Owner", ["erp"]], ["领域角色", ["d"]], ["跨项目角色", ["l"]]]);
  });
});

describe("提交（旧 #w-submit）", () => {
  test("校验：先目录、terminal 要描述、terminal 不带图 / 附加目录、深度要被模型支持", () => {
    expect(validateDispatch({ ...base, dir: " " }, [])).toBe("先选项目目录");
    expect(validateDispatch({ ...base, task: "", bg: false }, [])).toBe("terminal 模式必须写任务描述");
    expect(validateDispatch({ ...base, task: "" }, [])).toBe("");   // 后台：空描述开待命会话
    expect(validateDispatch({ ...base, bg: false, images: [{ media_type: "image/png", data: "x" }] }, [])).toBe("terminal 模式不支持图片——勾选「后台运行」");
    expect(validateDispatch({ ...base, bg: false, extraDirs: ["/ws/b"] }, [])).toBe("terminal 模式不支持附加目录——勾选「后台运行」");
    expect(validateDispatch({ ...base, effort: "ultra" }, ["low", "high"])).toBe("所选模型不支持这个思考深度，请重新选择");
  });
  test("请求体：字段齐、空值不发、附加目录去重并去掉主目录、空描述换成待命开场", () => {
    expect(dispatchBody({ ...base, extraDirs: ["/ws/b", "/ws/a", "/ws/b"], model: "opus", effort: "high", permission: "safe", images: [{ media_type: "image/png", data: "QQ==", size: 1 } as any], uploadScope: "draft-1" }, "erp"))
      .toEqual({ dir: "/ws/a", task: "改个按钮", bg: true, provider: "claude", worktree: true, model: "opus", effort: "high", permission: "safe", extraDirs: ["/ws/b"], images: [{ media_type: "image/png", data: "QQ==" }], uploadScope: "draft-1", role: "erp" });
    const b = dispatchBody({ ...base, task: "" }, "auto");
    expect(b.task).toBe(STANDBY_TASK);
    expect([b.model, b.effort, b.permission, b.extraDirs, b.images, b.uploadScope]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
  });
});
