#!/usr/bin/env bun
// 整套界面截图（W8-B6）：把工作台每一页在指定宽度下打开一遍、截图，再记一份 index.txt（页名 / 标题 / 首屏文字 / console 错误数）。
// 对拍设计、改前改后对照都用它；只发 GET（打开页面），不点任何会写数据的按钮——对着真实数据的预发布跑也安全。
//
//   bun scripts/web-shots.ts --base http://127.0.0.1:4519 --out /tmp/shots [--dark] [--en] [--widths 1440,1280,1024] [--only sources,settings]
//
// 页面清单一份：真实 daemon 与演示 daemon（scripts/dev-web.ts）共用。演示 daemon 有预置的几件事（DEMO 表）就多拍那几件；
// 真实 daemon 上「一件事」类页面按 /api/work/items 现取（第一条有结论 / 需要你 / PR），取不到就跳过，不硬写 id。
// 别和 ./verify.sh（或任何 web-build）同时跑：verify 第 6 步会重建 web/dist，被测 daemon 从磁盘现读 dist，并发时会拍到白页（W8-B 评审实撞）。
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { launchCdp } from "./cdp.ts";
const DEMO = { approval: "demo-approval", question: "demo-question", ask: "demo-ask", run: "demo-run", fail: "demo-fail", done: "demo-done", long: "demo-long" } as const;

export interface ShotPage {
  name: string; path: string; wait?: number;
  /** 导航前在当前页（同源）执行：写 localStorage（来源页的 tab 记在那里） */
  prep?: string;
  /** 打开后在页面里执行（按键），再等 1.5 秒拍 */
  after?: string;
}

const key = (k: string, code: string, kc: number, mods = 0) => `(()=>{for(const t of ["keydown","keyup"]) document.activeElement.dispatchEvent(new KeyboardEvent(t,{key:${JSON.stringify(k)},code:${JSON.stringify(code)},keyCode:${kc},which:${kc},bubbles:true,cancelable:true,metaKey:${!!(mods & 1)},shiftKey:${!!(mods & 2)}}));return 1})()`;
const srcTab = (tab: string) => `(()=>{try{localStorage.setItem("ownward-next-sources-tab",${JSON.stringify(tab)})}catch{};return 1})()`;
// 设置页分节（2026-11-09 重排后的 17 节，顺序同 web/src/settings/sections.ts SETTINGS_SECTIONS）
export const SETTINGS = ["general", "notify", "approvals", "models", "assistant", "dispatch", "pipeline", "automation", "connectors", "vault", "skills", "system", "status", "usage"];

type Item = { id: string; kind: string; column?: string };
async function getJSON<T>(url: string): Promise<T | null> { try { const r = await fetch(url); return r.ok ? await r.json() as T : null; } catch { return null; } }

/** 页面清单：fixture = 被测 daemon 上有演示预置（DEMO.approval 这件事存在） */
export async function shotPages(base: string): Promise<ShotPage[]> {
  const fixture = !!(await getJSON(`${base}/api/work/items/${DEMO.approval}`));
  const items = (await getJSON<{ items?: Item[] }>(`${base}/api/work/items`))?.items || [];
  const roles = (await getJSON<{ roles?: { id: string }[] }>(`${base}/api/roles`))?.roles || [];
  const it = (id?: string) => `/?tab=work&item=${encodeURIComponent(id || "")}`;
  const done = items.find((x) => x.kind === "task" && x.column === "done");
  const needs = items.find((x) => x.kind === "task" && x.column === "needs-you");
  const failed = items.find((x) => x.kind === "task" && x.column === "failed");
  const pr = items.find((x) => x.kind === "pr");
  const anyItem = done || needs || items[0];
  const pages: ShotPage[] = [{ name: "10-work-default", path: "/?tab=work", wait: 8000 }];
  if (fixture) {
    pages.push(
      { name: "11-approval-dock", path: it(DEMO.approval) }, { name: "12-question-dock", path: it(DEMO.question) },
      { name: "13-ask", path: it(DEMO.ask) }, { name: "14-running", path: it(DEMO.run) }, { name: "15-fail", path: it(DEMO.fail) },
      { name: "16-done", path: it(DEMO.done) }, { name: "17-done-changes", path: `${it(DEMO.done)}&drawer=changes` },
      { name: "16-collaboration", path: it(DEMO.done), after: "(()=>{const summary=document.querySelector('.nx-collaboration > summary');if(!summary)throw new Error('collaboration summary missing');summary.click();return 1})()" },
      { name: "18-long", path: it(DEMO.long) }, { name: "19-peek-approval", path: `${it(DEMO.approval)}&drawer=off`, after: key(" ", "Space", 32) },
    );
  } else {
    if (done) pages.push({ name: "11-work-done", path: it(done.id), wait: 8000 }, { name: "12-work-done-changes", path: `${it(done.id)}&drawer=changes` },
      { name: "13-work-done-task", path: `${it(done.id)}&drawer=task` }, { name: "14-work-done-checks", path: `${it(done.id)}&drawer=checks` });
    if (failed) pages.push({ name: "15-work-failed", path: it(failed.id) });
    if (needs) pages.push({ name: "16-work-needs-you", path: it(needs.id) }, { name: "17-work-peek", path: `${it(needs.id)}&drawer=off`, after: key(" ", "Space", 32) },
      { name: "18-work-byproject", path: `${it(needs.id)}&drawer=off`, after: key("g", "KeyG", 71, 1) });
  }
  pages.push(
    { name: "20-today", path: "/?tab=today", wait: 8000 },
    { name: "21-calendar-week", path: "/?tab=calendar", wait: 3000 },
    { name: "22-calendar-month", path: "/?tab=calendar&calendarView=month", wait: 3000 },
    { name: "30-sources-feed", path: "/?tab=sources", prep: srcTab("feed") },
    { name: "31-sources-lark", path: "/?tab=sources", prep: srcTab("lark") },
    { name: "40-notes", path: "/?tab=notes", wait: 8000 },
    ...SETTINGS.map((s) => ({ name: `60-settings-${s}`, path: `/?tab=settings&item=${s}` })),
    { name: "70-new-dir", path: it("new:dir") },
    { name: "72-assistant", path: it("assistant"), wait: 8000 }, { name: "73-roles", path: it("roles") },
  );
  if (roles[0]) pages.push({ name: "74-role", path: it(`role:${roles[0].id}`) });
  if (pr) pages.push({ name: "79-pr", path: it(pr.id), wait: 8000 });
  if (anyItem) pages.push(
    { name: "76-palette", path: `${it(anyItem.id)}&drawer=off`, after: key("k", "KeyK", 75, 1) },
    { name: "77-new-n", path: `${it(anyItem.id)}&drawer=off`, after: key("n", "KeyN", 78) },
    { name: "78-help", path: `${it(anyItem.id)}&drawer=off`, after: key("?", "Slash", 191, 2) },
  );
  return pages;
}

function args(argv: string[]) {
  const get = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  return {
    base: (get("--base") || "http://127.0.0.1:4519").replace(/\/+$/, ""),
    out: get("--out"),
    dark: argv.includes("--dark"), en: argv.includes("--en"),
    widths: (get("--widths") || "1440").split(",").map((x) => Number(x.trim())).filter((x) => x > 0),
    only: (get("--only") || "").split(",").map((x) => x.trim()).filter(Boolean),
  };
}

if (import.meta.main) {
  const a = args(process.argv.slice(2));
  if (!a.out) { console.error("用法：bun scripts/web-shots.ts --base <地址> --out <目录> [--dark] [--en] [--widths 1440,1280,1024] [--only 名字片段,…]"); process.exit(2); }
  mkdirSync(a.out, { recursive: true });
  let pages = await shotPages(a.base);
  if (a.only.length) pages = pages.filter((p) => a.only.some((o) => p.name.includes(o)));
  const cdp = await launchCdp({ lang: a.en ? "en-US" : "zh-CN" });
  const index: string[] = [];
  try {
    // 先落一次页，localStorage 才有 origin：主题 / 语言在这里定，之后每页导航都带着
    await cdp.open(`${a.base}/?tab=work`, { waitMs: 2500 });
    await cdp.ev(`(()=>{try{localStorage.setItem("ownward-theme",${JSON.stringify(a.dark ? "dark" : "light")});${a.dark ? `localStorage.setItem("ownward-skin-boot",JSON.stringify({mode:"dark"}))` : `localStorage.removeItem("ownward-skin-boot")`};${a.en ? `localStorage.setItem("ownward-lang","en")` : `localStorage.removeItem("ownward-lang")`}}catch{};return 1})()`);
    cdp.takeErrors();
    for (const w of a.widths) {
      const h = w >= 1440 ? 900 : w >= 1280 ? 800 : 768;
      for (const p of pages) {
        if (p.prep) await cdp.ev(p.prep);
        await cdp.open(`${a.base}${p.path}`, { width: w, height: h, waitMs: p.wait ?? 7000 });
        if (p.after) { await cdp.ev(p.after); await Bun.sleep(1500); }
        const file = `${p.name}${a.widths.length > 1 ? `@${w}` : ""}${a.dark ? "-dark" : ""}.png`;
        writeFileSync(join(a.out, file), await cdp.screenshot());
        const title = await cdp.ev<string>("document.title");
        const text = await cdp.ev<string>("(document.querySelector('main')||document.body).innerText.slice(0,160).replace(/\\s*\\n+\\s*/g,' | ')");
        const errs = cdp.takeErrors();
        const line = `${file}\t${title}\t${errs.length}\t${text}${errs.length ? `\n    ${errs.slice(0, 5).join("\n    ")}` : ""}`;
        index.push(line);
        console.log(line);
      }
    }
  } finally { await cdp.close(); }
  writeFileSync(join(a.out, "index.txt"), `# ${a.base} ${a.dark ? "dark" : "light"}${a.en ? " en" : ""} widths=${a.widths.join(",")}\n# 文件\t标题\tconsole 错误数\t首屏文字\n${index.join("\n")}\n`);
  console.log(`\n${index.length} 张 → ${a.out}/index.txt`);
}
