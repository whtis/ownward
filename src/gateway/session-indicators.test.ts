import { expect, test } from "bun:test";
import { expandCodexHome } from "../sessions/provider-home.ts";
import { forkUnavailableReason, quotaUnavailable } from "./session-indicators.ts";

const task = { engine: true, mode: "claude-bg" } as const;
const s = { providerId: "claude", nativeRef: "ref", source: "native" } as const;

test("分叉入口使用已绑定的引擎能力和当前开关，不能凭任务最初的引擎或可见历史判断", () => {
  for (const kind of ["role-main", "org-main"] as const)
    expect(forkUnavailableReason({ ...task, kind }, s, true)).toBe("main");
  expect(forkUnavailableReason({ ...task, mode: "terminal" }, s, true)).toBe("not_engine");
  expect(forkUnavailableReason({ ...task, engine: false }, s, true)).toBe("not_engine");
  expect(forkUnavailableReason(task, null, true)).toBe("read_only");
  expect(forkUnavailableReason(task, { ...s, source: "legacy" }, true)).toBe("read_only");
  expect(forkUnavailableReason(task, { ...s, nativeRef: null }, true)).toBe("no_history");
  expect(forkUnavailableReason(task, { ...s, pendingHistoryReset: { commandId: "reset", previousNativeRef: "ref", startedAt: "now" } }, true)).toBe("resetting");
  for (const providerId of ["agy", "codebuddy"] as const)
    expect(forkUnavailableReason(task, { ...s, providerId }, true)).toBe("unsupported");
  expect(forkUnavailableReason(task, { ...s, providerId: "codex" }, false)).toBe("disabled");
  for (const providerId of ["codex", "claude", "pi"] as const)
    expect(forkUnavailableReason(task, { ...s, providerId }, true)).toBeUndefined();
});

test("接管或分叉的 Codex 会话必须与额度账号目录一致", () => {
  const codex = { ...s, providerId: "codex" } as const;
  const home = expandCodexHome("codex");
  expect(quotaUnavailable(codex, home)).toBeFalse();
  expect(quotaUnavailable({ ...codex, providerHome: "codex" }, home)).toBeFalse();
  expect(quotaUnavailable({ ...codex, providerHome: "codex-alt" }, home)).toBeTrue();
  expect(quotaUnavailable(codex, expandCodexHome("codex-alt"))).toBeTrue();
  expect(quotaUnavailable(s, home)).toBeFalse();
  expect(quotaUnavailable(null, home)).toBeTrue();
});
