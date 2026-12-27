import { expect, test } from "bun:test";
import { sessionError } from "./workbench.ts";
import { routeSessionGateway } from "./gateway/routes.ts";

test("仅分叉开关关闭时引导用户去 Codex 设置", async () => {
  for (const code of ["SESSION_FORK_UNSUPPORTED", "PROVIDER_CAPABILITY_UNSUPPORTED", "SESSION_FORK_TIER_CHANGED", "SESSION_FORK_NATIVE_REF_REQUIRED"]) {
    const response = sessionError(Object.assign(new Error("test"), { code }));
    const body = await response.json() as { errorCode?: string; setting?: string };
    expect(body.errorCode).toBe(code);
    expect(body.setting).toBe(code === "SESSION_FORK_UNSUPPORTED" ? "/providers/codex/fork" : undefined);
  }
});

test("分叉拒绝未知档位，不静默开启或降级", async () => {
  const url = new URL("http://localhost/api/dev/fork");
  for (const inheritCodexServiceTier of [true, "fast", "auto", "", null]) {
    const req = new Request(url.href, { method: "POST", body: JSON.stringify({ id: "test", inheritCodexServiceTier }) });
    expect((await routeSessionGateway(req, url))?.status).toBe(400);
  }
});
