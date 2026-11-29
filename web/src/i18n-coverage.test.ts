// W5：英文词典覆盖前端全部界面中文串（100%，白名单除外）。抽取规则在 scripts/i18n-web.ts；缺了跑 `bun scripts/i18n-web.ts` 看清单补进 web/public/i18n-en.js
import { expect, test } from "bun:test";
import { writeFileSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { extractStrings, loadDict, pruneDict, scanWeb } from "../../scripts/i18n-web.ts";

/** 不上界面的中文：开发者日志 / 不可能出现的内部报错，和粗糙词法抽歪了的半截串（嵌套模板 / 注释里的反引号 / 拼 HTML 的模板头） */
const ALLOW = new Set([
  "#app 挂载点不存在",
  "[ownward-next] SSE {0} 帧不是 JSON",
  "/g, \"\"), style: \"bold\" });   // 粗体里的",
  "<li class=\"nt-task\"><input type=\"checkbox\" data-task=\"{0}\"{1} aria-label=\"待办\">",
  "<details class=\"nt-props\"><summary>属性 · {0}</summary><dl>${props.map(([k, v]) =>",
]);

test("前端界面中文串在英文词典里 100% 有译文（白名单除外）", async () => {
  const dict = loadDict(`${import.meta.dir}/../public/i18n-en.js`);
  const all = await scanWeb(import.meta.dir);
  expect(all.size).toBeGreaterThan(1200);
  const missing = [...all].filter(([k]) => !(k in dict) && !ALLOW.has(k)).map(([k, fs]) => `${k}  (${fs[0]})`);
  expect(missing).toEqual([]);
  // 白名单不许过期：里面的串要么还在源码里，要么删掉
  for (const k of ALLOW) expect(all.has(k)).toBe(true);
});

test("抽取器：字面量、模板占位、JSX 文本都抽；注释不抽", () => {
  const code = `// 注释里的中文\nconst a = t("你好"); const b = \`共 \${n} 件\`; /* 块注释中文 */ const c = <b>直接写的</b>;`;
  expect(extractStrings(code, true)).toEqual(["你好", "共 {0} 件", "直接写的"]);
});

test("词典里每条译文的 {N} 占位与原文一致（搬自 V2 旧 web 的 i18n.test.ts：前端 t() 与策略页 i18n.js 都按占位回填）", () => {
  const dict = loadDict(`${import.meta.dir}/../public/i18n-en.js`);
  const placeholders = (s: string) => (s.match(/\{\d+\}/g) || []).sort().join(",");
  expect(Object.entries(dict).filter(([zh, en]) => placeholders(zh) !== placeholders(en))).toEqual([]);
  expect(Object.keys(dict).length).toBeGreaterThan(1500);
});

/** 守门键（固定列表，不拿裁剪函数验裁剪结果）：服务端回给界面、前端 t(r.msg) 整串查的串。--prune 之后它们必须还在、译文不变 */
const GUARD_SERVER = [
  "已接管输入权", "已释放（回到只旁观）",
  "已解除沙箱，下一轮对话生效", "已切到全部放行，之后不再逐条询问",
  "Runner 不可用",
  "已加入队列，本轮结束自动发送",
  "今天没什么可总结的（或生成失败）", "请求超时", "登录认证失效",
  "实现", "修改",
];

test("--prune 守门：服务端回界面的串一条不少，译文不变", async () => {
  const dict = loadDict(`${import.meta.dir}/../public/i18n-en.js`);
  const { text, counts } = await pruneDict(`${import.meta.dir}/../..`);
  const dir = mkdtempSync(join(tmpdir(), "i18n-prune-")), f = join(dir, "i18n-en.js");
  let pruned: Record<string, string>;
  try { writeFileSync(f, text); pruned = loadDict(f); } finally { rmSync(dir, { recursive: true, force: true }); }
  expect(counts.every((n) => n > 0)).toBe(true);
  expect(text.startsWith('"use strict";')).toBe(true);
  for (const k of GUARD_SERVER) {
    expect({ k, has: typeof dict[k] === "string" && dict[k] !== "" }).toEqual({ k, has: true });
    expect({ k, v: pruned[k] }).toEqual({ k, v: dict[k] });
  }
  // 只删键不改译文
  for (const [k, v] of Object.entries(pruned)) expect(dict[k]).toBe(v);
});
