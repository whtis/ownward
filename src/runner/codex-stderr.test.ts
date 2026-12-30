import { expect, test } from "bun:test";
import { isCodexRateLimit, stripCodexToolRouter } from "./codex-stderr.ts";

test("Codex stderr 只认明确的限流提示或 HTTP 状态", () => {
  for (const text of [
    "2026-12-29T16:07:10.429671Z WARN transport: retrying",
    "elapsed=429 ms, line 429, request_id=14293", "HTTP 4290", "retry in 429 seconds",
    "rate_limit_remaining=429", "rate limit reset time updated", "x-ratelimit-remaining: 999",
    "rate_limit: null", "x-rate-limit: 1000", "status429", "HTTP/1.429",
  ]) expect(isCodexRateLimit(text)).toBe(false);
  for (const text of [
    "HTTP 429", "HTTP/1.1 429", "unexpected status 429", "status code: 429", '{"status":429}',
    "Too Many Requests", "rate limited", "rate limit reached", "rate_limit_exceeded", "Rate limit: try again later",
  ]) expect(isCodexRateLimit(text)).toBe(true);
});

test("工具命令中的限流和认证字样不参与判断，保留前后独立诊断", () => {
  const trace = "2026-12-29T16:07:10.429671Z ERROR codex_core::tools::router: error=exec_command failed: Rejected(HTTP 429, auth expired)";
  expect(stripCodexToolRouter(`before\r\n${trace}\r\n${trace}\nHTTP 429`)).toBe("before\r\nHTTP 429");
  expect(stripCodexToolRouter("HTTP 429 from codex_core::tools::router: test")).toBe("HTTP 429 from codex_core::tools::router: test");
});
