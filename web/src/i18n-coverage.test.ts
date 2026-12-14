// W5：英文词典覆盖前端全部界面中文串（100%，白名单除外）。抽取规则在 scripts/i18n-web.ts；缺了跑 `bun scripts/i18n-web.ts` 看清单补进 web/public/i18n-en.js
import { expect, test } from "bun:test";
import { writeFileSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { extractStrings, loadDict, pruneDict, scanWeb } from "../../scripts/i18n-web.ts";

/** 不上界面的中文：开发者日志 / 不可能出现的内部报错，以及 notes/model.ts 与 test/web-notes-cases.ts 共用契约的原生 HTML 模板 */
const ALLOW = new Set([
  "#app 挂载点不存在",
  "[ownward-next] SSE {0} 帧不是 JSON",
  "<button type=\"button\" class=\"nt-img\" data-image-viewer=\"{0}\" aria-label=\"查看图片\"><img src=\"{1}\" alt=\"{2}\" loading=\"lazy\"{3}{4}></button>",
  "<a href=\"#\" class=\"nt-link\" data-missing=\"true\" data-target=\"{0}\" title=\"还没有这篇笔记，点一下新建\">{1}</a>",
  "<li class=\"nt-task\"><input type=\"checkbox\" data-task=\"{0}\"{1} aria-label=\"待办\">",
  "<details class=\"nt-props\"><summary>属性 · {0}</summary><dl>{1}</dl></details>",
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

test("抽取器：字面量、模板占位、嵌套动态键、正则反引号/斜杠后动态键、JSX 文本都抽；注释不抽", () => {
  const code = [
    "// 注释里的中文",
    "const clean = raw.replace(/[*_`~]/g, \"\").replace(/^https:\\/\\//, \"\");",
    "let statusLabel = \"待运行\"; if (done) statusLabel = \"今日已完成\";",
    "const tpl = `共 ${n} 件 · ${ok ? t(\"已纳入\") : t(\"已移出\")}`;",
    "/* 块注释中文 */ const c = <b>直接写的</b>;",
  ].join("\n");
  expect(extractStrings(code, true)).toEqual(["待运行", "今日已完成", "已纳入", "已移出", "共 {0} 件 · {1}", "直接写的"]);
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
  "请求超时", "登录认证失效",
];

/** 动态状态/标签守门键（由 model 生成字段再交由 t(r.statusLabel) 等动态渲染）：scanWeb 与 --prune 都不得漏掉 */
const GUARD_DYNAMIC_WEB = [
  "待运行", "运行中", "执行失败", "今日已完成", "上次成功", "单次定时", "指定日期",
  "链接", "有效期至", "永久有效", "笔记库", "未检出", "查看 PR",
];

test("--prune 守门：前端动态键与服务端回界面的串一条不少，译文不变", async () => {
  const dict = loadDict(`${import.meta.dir}/../public/i18n-en.js`);
  const webAll = await scanWeb(import.meta.dir);
  for (const k of GUARD_DYNAMIC_WEB) {
    expect({ k, scanned: webAll.has(k) }).toEqual({ k, scanned: true });
  }
  const { text, counts } = await pruneDict(`${import.meta.dir}/../..`);
  const dir = mkdtempSync(join(tmpdir(), "i18n-prune-")), f = join(dir, "i18n-en.js");
  let pruned: Record<string, string>;
  try { writeFileSync(f, text); pruned = loadDict(f); } finally { rmSync(dir, { recursive: true, force: true }); }
  expect(counts.every((n) => n > 0)).toBe(true);
  expect(text.startsWith('"use strict";')).toBe(true);
  for (const k of [...GUARD_DYNAMIC_WEB, ...GUARD_SERVER]) {
    expect({ k, has: typeof dict[k] === "string" && dict[k] !== "" }).toEqual({ k, has: true });
    expect({ k, v: pruned[k] }).toEqual({ k, v: dict[k] });
  }
  // 只删键不改译文
  for (const [k, v] of Object.entries(pruned)) expect(dict[k]).toBe(v);
});
