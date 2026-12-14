import { describe, expect, test } from "bun:test";

describe("secureResponse 安全响应头", () => {
  const html = () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html; charset=utf-8" } });

  test("工作台与 API 响应统一 DENY 并禁止 iframe 内嵌", async () => {
    const { secureResponse } = await import("./server.ts");
    for (const p of ["/", "/index.html", "/api/state", "/notes"]) {
      const h = secureResponse(html(), p).headers;
      expect(h.get("X-Frame-Options")).toBe("DENY");
      expect(h.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
      expect(h.get("Content-Security-Policy")).toContain("frame-src 'self' http://127.0.0.1:* http://localhost:*");
    }
    const json = secureResponse(new Response("{}", { headers: { "Content-Type": "application/json" } }), "/api/state").headers;
    expect(json.get("X-Frame-Options")).toBe("DENY");
    expect(json.has("Content-Security-Policy")).toBe(false);
  });

  test("workbenchPublicOrigin 只提取合法 http(s) 源，忽略路径与非法协议", async () => {
    const { workbenchPublicOrigin } = await import("./server.ts");
    expect(workbenchPublicOrigin("https://own.example.com/sub?a=1")).toBe("https://own.example.com");
    expect(workbenchPublicOrigin("http://127.0.0.1:4517/")).toBe("http://127.0.0.1:4517");
    expect(workbenchPublicOrigin("javascript:alert(1)")).toBeUndefined();
    expect(workbenchPublicOrigin("")).toBeUndefined();
  });

  test("响应自带的安全头不被覆盖", async () => {
    const { secureResponse } = await import("./server.ts");
    const res = new Response("<p>", { headers: { "Content-Type": "text/html", "X-Frame-Options": "SAMEORIGIN", "Content-Security-Policy": "frame-ancestors 'self'" } });
    const h = secureResponse(res, "/custom").headers;
    expect(h.get("X-Frame-Options")).toBe("SAMEORIGIN");
    expect(h.get("Content-Security-Policy")).toBe("frame-ancestors 'self'");
  });
});
