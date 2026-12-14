// 样式只从入口带出（styles.ts 是唯一清单）：组件里 import 的 CSS 一旦落进按需 chunk，Bun 会把它拆成 chunk-*.css，
// 壳只 <link> main.css，那份样式就没人加载（2026-11-04 dock.css 实撞）。这里守两条：别处不许 import CSS；web/src 下每个 .css 都在清单里。
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const dir = import.meta.dir;
const IMPORT_CSS = /^\s*import\s+["']([^"']+\.css)["']/gm;
const listed = [...readFileSync(`${dir}/styles.ts`, "utf8").matchAll(IMPORT_CSS)].map((m) => m[1]!.replace(/^\.\//, ""));

test("只有 styles.ts 引 CSS（组件里引的 CSS 进了 chunk 就没人加载）", () => {
  const offenders: string[] = [];
  for (const raw of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: dir })) {
    const f = raw.replace(/\\/g, "/");
    if (f === "styles.ts") continue;
    for (const m of readFileSync(`${dir}/${f}`, "utf8").matchAll(IMPORT_CSS)) offenders.push(`${f} → ${m[1]}`);
  }
  expect(offenders).toEqual([]);
});

test("web/src 下每个 .css 都在 styles.ts 里，清单里没有不存在的文件、没有重复", () => {
  const all = [...new Bun.Glob("**/*.css").scanSync({ cwd: dir })].map((f) => f.replace(/\\/g, "/")).sort();
  expect([...listed].sort()).toEqual(all);
  expect(new Set(listed).size).toBe(listed.length);
});

test("入口 main.tsx 第一个 import 就是样式清单（main.css 只从这里带出）", () => {
  const first = readFileSync(`${dir}/main.tsx`, "utf8").match(/^import\s+["']([^"']+)["']/m)?.[1];
  expect(first).toBe("./styles.ts");
});
