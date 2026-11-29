// 主助手 / 行动项派任务的权限档：跟随派发默认值（和网页「新建」表单一样），不再永远 safe（2026-11-05 用户点名）
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DISPATCH_TASK_CAPABILITIES, adoptAccess, defaultDispatchPermission, dispatchTask } from "./dispatch.ts";
import { scopedTasks } from "./dev-routes.ts";
import { cfg } from "./util.ts";

describe("defaultDispatchPermission", () => {
  test("默认全放开（需 allowFullAccess=true）；显式 safe 才走审批；关闭全局授权返回 undefined", () => {
    expect(defaultDispatchPermission({ dispatch: { defaults: { permission: "bypass" } }, architecture: { allowFullAccess: true } })).toBe("bypass");
    expect(defaultDispatchPermission({ dispatch: { defaults: {} }, architecture: { allowFullAccess: true } })).toBe("bypass");
    expect(defaultDispatchPermission({ dispatch: { defaults: { permission: "" } }, architecture: { allowFullAccess: true } })).toBe("bypass");
    expect(defaultDispatchPermission({ dispatch: { defaults: { permission: "bypass" } }, architecture: { allowFullAccess: false } })).toBeUndefined();
    expect(defaultDispatchPermission({ dispatch: { defaults: { permission: "safe" } }, architecture: { allowFullAccess: true } })).toBe("safe");
    expect(defaultDispatchPermission({ dispatch: { defaults: {} } })).toBeUndefined();
    expect(defaultDispatchPermission({})).toBeUndefined();
  });
});

// 2026-11-05 回归：纯函数给了 bypass，但 dispatchTask 调 scopedTasks 时没带 capability，
// 那道「Vertical capability 与 allowFullAccess 必须同时授权」的闸一律拒——上面那条只测纯函数，没走到闸。
describe("dispatchTask 走完整派发闸", () => {
  test("派发默认值 bypass + allowFullAccess 开着 → 过权限闸（这里用越界目录让它停在目录闸，不真起任务）", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-dispatch-perm-"));
    const prev = { arch: cfg.architecture, dispatch: cfg.dispatch };
    try {
      cfg.architecture = { ...(cfg.architecture || {}), allowFullAccess: true, allowedRoots: [root] };
      cfg.dispatch = { ...(cfg.dispatch || {}), defaults: { permission: "bypass" } };
      const err: any = await dispatchTask({ dir: tmpdir(), prompt: "must not run" }).then(() => null, (e) => e);
      expect(err?.code).toBe("VERTICAL_CWD_NOT_GRANTED");
      expect(String(err?.message)).not.toContain("SESSION_ACCESS_NOT_GRANTED");
    } finally {
      cfg.architecture = prev.arch; cfg.dispatch = prev.dispatch;
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("capability 只有内部派发拿 full-access：外部 scopedTasks 缺省仍被拒", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-dispatch-perm-"));
    const prev = cfg.architecture;
    try {
      cfg.architecture = { ...(cfg.architecture || {}), allowFullAccess: true };
      await expect(scopedTasks([root]).startWork({ dir: root, task: "must not run", permission: "bypass" } as any)).rejects.toThrow("SESSION_ACCESS_NOT_GRANTED");
      expect([...DISPATCH_TASK_CAPABILITIES]).toEqual(["tasks", "tasks:full-access"]);
    } finally { cfg.architecture = prev; rmSync(root, { recursive: true, force: true }); }
  });
});

describe("adoptAccess（接管会话的权限档）", () => {
  test("和派发同口径：未显式 safe 且 allowFullAccess 开着 → full-access；否则 workspace", () => {
    expect(adoptAccess({ dispatch: { defaults: { permission: "bypass" } }, architecture: { allowFullAccess: true } })).toBe("full-access");
    expect(adoptAccess({ dispatch: { defaults: {} }, architecture: { allowFullAccess: true } })).toBe("full-access");
    expect(adoptAccess({ dispatch: { defaults: { permission: "safe" } }, architecture: { allowFullAccess: true } })).toBe("workspace");
    expect(adoptAccess({ dispatch: { defaults: { permission: "bypass" } }, architecture: {} })).toBe("workspace");
  });
});
