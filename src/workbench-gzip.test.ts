// /api/vault/list 的按需 gzip（W8-B2 评审）：Accept-Encoding 的 q 值要认——gzip;q=0 是明确不收。
import { expect, test } from "bun:test";
import { acceptsGzip } from "./workbench.ts";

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
