// /api/vault/list 的按需 gzip（W8-B2 评审）：Accept-Encoding 的 q 值要认——gzip;q=0 是明确不收。
import { expect, test } from "bun:test";
import { acceptsGzip, etagMatches, jsonWithEtag } from "./workbench.ts";

test("acceptsGzip：q > 0 才算收；q=0、没写、只有 identity 都不压；* 按它自己的 q", () => {
  expect(acceptsGzip("gzip, deflate, br")).toBe(true);
  expect(acceptsGzip("br;q=1.0, gzip;q=0.8")).toBe(true);
  expect(acceptsGzip("gzip;q=0")).toBe(false);
  expect(acceptsGzip("GZIP ; q=0.0, *")).toBe(false);   // 明说了 gzip 不要，* 不覆盖它
  expect(acceptsGzip("identity")).toBe(false);
  expect(acceptsGzip("*")).toBe(true);
  expect(acceptsGzip("*;q=0")).toBe(false);
  expect(acceptsGzip(null)).toBe(false);
  expect(acceptsGzip("xgzip")).toBe(false);
});

test("etagMatches：弱等价、列表与通配符", () => {
  expect(etagMatches('W/"abc-12"', 'W/"abc-12"')).toBe(true);
  expect(etagMatches('"abc-12"', 'W/"abc-12"')).toBe(true);
  expect(etagMatches('"other", W/"abc-12"', 'W/"abc-12"')).toBe(true);
  expect(etagMatches("*", 'W/"abc-12"')).toBe(true);
  expect(etagMatches('W/"other"', 'W/"abc-12"')).toBe(false);
  expect(etagMatches(null, 'W/"abc-12"')).toBe(false);
});

test("jsonWithEtag：首次回 200+ETag，带 If-None-Match 命中回 304，大包按需 gzip", async () => {
  const payload = { ok: true, messages: Array.from({ length: 200 }, (_, i) => ({ role: "assistant", text: `line-${i}-${"x".repeat(50)}` })) };
  const r1 = jsonWithEtag(new Request("http://localhost/api/dev/messages?id=t1"), payload);
  expect(r1.status).toBe(200);
  const etag = r1.headers.get("etag");
  expect(etag).toMatch(/^W\/"[0-9a-z]+-\d+"$/);
  expect(r1.headers.get("content-encoding")).toBeNull();
  expect(await r1.json()).toEqual(payload);

  const r2 = jsonWithEtag(new Request("http://localhost/api/dev/messages?id=t1", { headers: { "if-none-match": etag! } }), payload);
  expect(r2.status).toBe(304);
  expect(r2.headers.get("etag")).toBe(etag);
  expect(await r2.text()).toBe("");

  const r3 = jsonWithEtag(new Request("http://localhost/api/dev/messages?id=t1", { headers: { "accept-encoding": "gzip" } }), payload);
  expect(r3.status).toBe(200);
  expect(r3.headers.get("content-encoding")).toBe("gzip");
  expect(r3.headers.get("etag")).toBe(etag);

  const r4 = jsonWithEtag(new Request("http://localhost/api/dev/messages?id=t1", { headers: { "if-none-match": etag! } }), { ...payload, turn: "running" });
  expect(r4.status).toBe(200);
  expect(r4.headers.get("etag")).not.toBe(etag);
});
