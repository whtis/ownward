// 评审 H2 的回归门：服务端 CSP 是 script-src 'self' 'unsafe-inline'，javascript: 链接拦不住——
// 所以 href 里出现的外部可控值必须先过 safeUrl。这里扫全部 TSX：href={...} 只许是 safeUrl(...)、站内相对地址的模板串，
// 或者下面登记过的局部变量（每一个都在同一文件里由 safeUrl / safeHref / safeTaskImageUrl 算出来，登记时人工核过）。
// 新加一个 href={x.url} 这种直接取字段的写法，这条测试就红。
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = import.meta.dir;
const VETTED: Record<string, string[]> = {
  "notify/NotifyHost.tsx": ["n.url"],                       // notify/model.ts：url: safeUrl(e.link)
  "today/TodayPage.tsx": ["doc", "r.joinUrl", "r.docUrl"],  // doc = safeUrl(...)；时间线行的两个 url 在 today/model.ts 里过 safe()
  "today/ActionCard.tsx": ["url", "prUrl"],
  "extensions/ExtensionsPage.tsx": ["cur.href", "href"],     // extensions/model.ts safeHref：只放行同源 /verticals/
  "pr/PrPane.tsx": ["url"],
  "work/bits.tsx": ["u"],                                    // safeTaskImageUrl 过滤后的图片
  "work/ChatView.tsx": ["prUrl"], "work/Item.tsx": ["prUrl"], "work/ConclusionView.tsx": ["prUrl", "url"],
  "settings/UsageSection.tsx": ["taskHref(x.taskId)"],     // taskHref = route.ts routeToSearch(mergeRoute(...))，只出 ?tab=work&item=<编码后的 id>
  "plugins/DeclarativeView.tsx": ["href", "routeHref"],     // safeInternalRoute(...) 仅放行 ?tab=<合法 tab>... 站内路由
  "sources/MailTab.tsx": ["href"], "sources/FeedTab.tsx": ["link"], "sources/LarkTab.tsx": ["go", "link", "href"],
};
function* tsx(dir: string): Generator<string> {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) yield* tsx(p); else if (p.endsWith(".tsx")) yield p;
  }
}
test("href={…} 只用 safeUrl / 站内模板串 / 登记过的已净化变量", () => {
  const bad: string[] = [];
  for (const f of tsx(ROOT)) {
    const rel = relative(ROOT, f).replace(/\\/g, "/"), src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/href=\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
      const e = m[1].trim();
      if (/^safeUrl\(/.test(e) || /^`[?/]/.test(e) || /^"[?/#]/.test(e)) continue;
      if (VETTED[rel]?.includes(e)) continue;
      bad.push(`${rel}: href={${e}}`);
    }
  }
  expect(bad).toEqual([]);
});
