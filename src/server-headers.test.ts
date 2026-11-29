import { describe, expect, test } from "bun:test";

describe("secureResponse 安全响应头", () => {
  const html = () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html; charset=utf-8" } });

  test("工作台与 API 响应统一 DENY 并禁止 iframe 内嵌", async () => {
    const { secureResponse } = await import("./server.ts");
    for (const p of ["/", "/index.html", "/api/state", "/notes"]) {
      const h = secureResponse(html(), p).headers;
      expect(h.get("X-Frame-Options")).toBe("DENY");
      expect(h.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    }
    const json = secureResponse(new Response("{}", { headers: { "Content-Type": "application/json" } }), "/api/state").headers;
    expect(json.get("X-Frame-Options")).toBe("DENY");
    expect(json.has("Content-Security-Policy")).toBe(false);
  });

  test("响应自带的安全头不被覆盖", async () => {
    const { secureResponse } = await import("./server.ts");
    const res = new Response("<p>", { headers: { "Content-Type": "text/html", "X-Frame-Options": "SAMEORIGIN", "Content-Security-Policy": "frame-ancestors 'self'" } });
    const h = secureResponse(res, "/custom").headers;
    expect(h.get("X-Frame-Options")).toBe("SAMEORIGIN");
    expect(h.get("Content-Security-Policy")).toBe("frame-ancestors 'self'");
  });
});
