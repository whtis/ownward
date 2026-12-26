import { expect, test } from "bun:test";
import type { CcSessionMeta } from "../types.ts";
import { observeRows } from "./model.ts";

const session = (id: string, extra: Partial<CcSessionMeta> = {}): CcSessionMeta => ({
  id, cwd: "/ws/x", project: "x", title: id, mtime: 1_000, active: false, ...extra,
});

test("旁观列表去掉已认领会话、与任务原话相同的会话和重复会话，保留引擎与运行状态标记", () => {
  const active = session("h/aaa", { active: true });
  const rows = observeRows([
    active,
    session("h/bbb", { firstUser: "修复登录页  闪退" }),
    session("h/ccc"),
    session("agy:claimed", { kind: "agy" }),
    active,
    session("cdx:home:x", { kind: "codex" }),
    session("agy:external", { kind: "agy" }),
  ], [{ task: "修复登录页 闪退" }, { ccSessionId: "ccc" }, { ccSessionId: "claimed" }]);

  expect(rows.map((row) => row.key)).toEqual(["cc:h/aaa", "cc:cdx:home:x", "cc:agy:external"]);
  expect(rows[0]).toMatchObject({ tone: "run", status: "正在写入", tag: "旁观 · Claude Code" });
  expect(rows[1]).toMatchObject({ tone: "", status: "外部会话，只读旁观", tag: "旁观 · codex" });
  expect(rows[2]?.tag).toBe("旁观 · agy");
});

test("Antigravity App 只读会话区分标签、空 cwd 展示名与只读状态文案", () => {
  const rows = observeRows([
    session("agy:app:no-cwd", { kind: "agy", source: "app", readOnly: true, cwd: "", project: "antigravity-app", title: "复刻坦克大战" }),
    session("agy:app:with-cwd", { kind: "agy", source: "app", readOnly: true, cwd: "/ws/game", project: "game", title: "修碰撞 bug", active: true }),
  ], []);

  expect(rows[0]).toMatchObject({
    key: "cc:agy:app:no-cwd",
    who: "Antigravity App",
    project: "antigravity-app",
    tag: "旁观 · Antigravity App",
    status: "桌面端会话，仅支持只读旁观",
    tone: "",
  });
  expect(rows[1]).toMatchObject({
    key: "cc:agy:app:with-cwd",
    who: "game",
    project: "game",
    tag: "旁观 · Antigravity App",
    status: "正在写入",
    tone: "run",
  });
});
