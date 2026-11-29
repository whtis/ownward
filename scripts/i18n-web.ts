// 前端（web/）界面中文串抽取（W5 词典覆盖用；web/src/i18n-coverage.test.ts 与 `bun scripts/i18n-web.ts` 共用，后者列出缺的词条）。
// `bun scripts/i18n-web.ts --prune`（W8）：按实际引用重写 web/public/i18n-en.js，删掉没人用的键，已有译文原样保留（见 pruneDict）。
// 抽两样：① 字符串字面量（"…" / '…' / `…`，模板的 ${} 记成 {N}）里带汉字的；② TSX 里标签之间直接写的带汉字文本。
// 注释不算；正则字面量不算（只做粗判：/ 前是 ( , = : [ ! & | ? { } ; 或行首）。不追求完整 JS 词法——漏抽的会在测试的白名单里显形。
import { readFileSync, writeFileSync } from "fs";
const CJK = /[㐀-鿿]/;

export function stripComments(code: string): string {
  let out = "", i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i]!, d = code[i + 1];
    if (c === "/" && d === "/") { while (i < n && code[i] !== "\n") i++; continue; }
    if (c === "/" && d === "*") { const e = code.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < n && code[j] !== c) { if (code[j] === "\\") j++; if (c !== "`" && code[j] === "\n") break; j++; }
      out += code.slice(i, j + 1); i = j + 1; continue;
    }
    out += c; i++;
  }
  return out;
}

export function extractStrings(code: string, tsx: boolean): string[] {
  const src = stripComments(code), out: string[] = [];
  for (const m of src.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)) {
    let s = m[1] ?? m[2] ?? m[3] ?? "";
    if (m[3] !== undefined) { let k = 0; s = s.replace(/\$\{[^}]*\}/g, () => `{${k++}}`); }
    s = s.replace(/\\n/g, "\n").replace(/\\(["'`\\])/g, "$1");
    if (CJK.test(s)) out.push(s);
  }
  if (tsx) {
    // JSX 文本：> 文本 <（不跨 { }）
    const noStr = src.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');
    for (const m of noStr.matchAll(/>([^<>{}]*)</g)) { const s = m[1]!.replace(/\s+/g, " ").trim(); if (CJK.test(s)) out.push(s); }
  }
  return out;
}

/** 这一串是不是「界面词」：去掉纯正则 / 数据匹配（全由汉字字符类、| 组成的）、多行 prompt */
export function isUiString(s: string): boolean {
  if (/\n/.test(s) || s.length > 240) return false;
  if (/^[\^$|()[\]\\.*+?㐀-鿿]+$/.test(s) && /[|^$\\[\]]/.test(s)) return false;
  return true;
}

export async function scanWeb(root: string): Promise<Map<string, string[]>> {
  const acc = new Map<string, string[]>();
  for (const f of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: root })) {
    if (/\.test\.tsx?$|\.d\.ts$/.test(f)) continue;
    const code = await Bun.file(`${root}/${f}`).text();
    for (const s of extractStrings(code, f.endsWith(".tsx"))) {
      if (!isUiString(s)) continue;
      const k = s.trim();
      if (!acc.has(k)) acc.set(k, []);
      acc.get(k)!.push(f);
    }
  }
  return acc;
}

export function loadDict(path: string): Record<string, string> {
  const win: { I18N_EN?: Record<string, string> } = {};
  new Function("window", readFileSync(path, "utf8"))(win);
  return win.I18N_EN || {};
}

/** 全部带汉字的引号字面量，含模板 `${…}` 里嵌着的（extractStrings 把 ${…} 整体记成 {N}、不看里面：
 *  `${ok ? "已纳入" : "已移出"}` 这种只有在这里才抽得到）。两路取并集：extractStrings 的结果 + 去注释后的源码里逐个 "…" / '…'
 *  （模板正文里的引号可能把这一路抽歪，所以再单独扫一遍每个 ${…} 的内容）。只求不漏，抽歪的半截串查不中词典、不会进结果。 */
export function extractAllLiterals(code: string): string[] {
  const src = stripComments(code), out = new Set(extractStrings(code, false));
  const quoted = (s: string) => { for (const m of s.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g)) { const v = (m[1] ?? m[2] ?? "").replace(/\\n/g, "\n").replace(/\\(["'`\\])/g, "$1"); if (CJK.test(v)) out.add(v); } };
  quoted(src);
  for (const m of src.matchAll(/`((?:[^`\\]|\\.)*)`/g)) for (const e of m[1]!.matchAll(/\$\{([^}]*)\}/g)) quoted(e[1]!);
  return [...out];
}

/** 服务端回给界面的串（第 ② 段，保守版）：src 下全部非测试 .ts 与 prompts/pipelines/*.js 里的中文字面量（extractAllLiterals）。前端 t(r.msg) / t(hint.text) /
 *  t(s.label) 这类按原文整串查词典，而服务端的串来路太多——三元、|| 兜底、先 const msg 再 json({ msg })、new Error("…") /
 *  KernelMutationError(code, "…") 经 sessionError 放进 msg——按字段名认只会漏，所以全收；只去掉一看就不上界面的：
 *  提示词 / markdown 模板（# 或 "- " 开头、含换行、长于 80 字）。正确性优先，宁多留几十 KB。 */
export async function scanServerStrings(repo: string): Promise<Set<string>> {
  const acc = new Set<string>();
  // 两处来源：src 下的 .ts，以及流水线脚本 prompts/pipelines/*.js（阶段名「实现」「修改」这类 label 由脚本给出、服务端原样投影给界面——
  // 只扫 src 会把它们裁掉，W8 预发布英文截图里就露过）
  const files = [
    ...[...new Bun.Glob("**/*.ts").scanSync({ cwd: `${repo}/src` })].filter((f) => !/\.test\.ts$|\.d\.ts$/.test(f)).map((f) => `${repo}/src/${f}`),
    ...[...new Bun.Glob("**/*.js").scanSync({ cwd: `${repo}/prompts/pipelines` })].map((f) => `${repo}/prompts/pipelines/${f}`),
  ];
  for (const file of files) {
    for (const s of extractAllLiterals(await Bun.file(file).text())) {
      const k = s.trim();
      if (!k || /\n/.test(k) || k.length > 80 || /^(#|- )/.test(k)) continue;
      acc.add(k);
    }
  }
  return acc;
}

export const PRUNE_SECTIONS = [
  "① 前端 web/src 引用的界面串（scripts/i18n-web.ts scanWeb 抽取；web/src/i18n-coverage.test.ts 守 100%）",
  "② 服务端回给界面、前端 t(r.msg) 这类按原文整串翻译的串（src 下非测试 .ts 的全部中文字面量，去掉提示词 / markdown 模板，scanServerStrings）",
] as const;

/** 按实际引用重写词典：键依次归入 ①② 段（先到先得），段内保持原词典顺序，译文原样；两段都没有的键删除。
 *  格式与原文件一致："use strict" + 头注释 + window.I18N_EN = { 一行一条 }；段之间用注释隔开（对象字面量里的注释，loadDict 照常能读）。 */
export async function pruneDict(repo: string): Promise<{ text: string; counts: number[]; dropped: string[] }> {
  const dict = loadDict(`${repo}/web/public/i18n-en.js`);
  const sets = [new Set((await scanWeb(`${repo}/web/src`)).keys()), await scanServerStrings(repo)];
  const buckets: string[][] = [[], []], dropped: string[] = [];
  for (const k of Object.keys(dict)) {
    const i = sets.findIndex((s) => s.has(k));
    if (i < 0) dropped.push(k); else buckets[i]!.push(k);
  }
  const line = (k: string) => `${JSON.stringify(k)}:${JSON.stringify(dict[k])},`;
  const text = [
    `"use strict";`,
    `/* 英文界面词典：键 = 中文原文（{N} 为占位）。新串由 scripts/i18n-web.ts 列缺口、web/src/i18n-coverage.test.ts 守 100%。`,
    ` * 前端 i18n.ts 读 window.I18N_EN（只做整串查表）。`,
    ` * 按段组织，\`bun scripts/i18n-web.ts --prune\` 按实际引用重写：两段都引用不到的键删除，已有译文原样保留；新键随手加在对应段末尾即可。 */`,
    `window.I18N_EN = {`,
    ...buckets.flatMap((ks, i) => [`/* ── ${PRUNE_SECTIONS[i]} ── */`, ...ks.map(line)]),
    `};`, ``,
  ].join("\n");
  return { text, counts: buckets.map((b) => b.length), dropped };
}

if (import.meta.main) {
  const repo = `${import.meta.dir}/..`, path = `${repo}/web/public/i18n-en.js`;
  if (process.argv.includes("--prune")) {
    const before = readFileSync(path).length, { text, counts, dropped } = await pruneDict(repo);
    writeFileSync(path, text);
    console.error(`i18n-en.js：${before} B → ${Buffer.byteLength(text)} B；保留 ${counts.join(" + ")} = ${counts.reduce((a, b) => a + b, 0)} 键，删除 ${dropped.length} 键`);
  } else {
    const dict = loadDict(path), all = await scanWeb(`${repo}/web/src`);
    const missing = [...all].filter(([k]) => !(k in dict));
    for (const [k, fs] of missing) console.log(`${JSON.stringify(k)}\t${fs[0]}`);
    console.error(`${missing.length} missing of ${all.size}`);
  }
}
