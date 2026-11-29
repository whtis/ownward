// 中间栏里「不是一件事」的几种页：地址 item 的前缀决定画哪个（route-kinds.ts；W1a 的 Item 只认任务 / 线程 / PR 卡）。
//   new:assistant | new:role:<id>  草稿态（Draft）                   new:chat | chat:<id>  随便问（QuickChat）
//   new:dir                        指定目录派任务（DispatchForm）    assistant | as:<key>   主助手对话（AssistantView）
//   cc:<id>                        旁观外部会话（ObserveView）
//   pr:<repo>#<num>                PR 页（pr/PrPane，W4）            roles | role:<id>      角色列表 / 角色页（roles/RolesPane，W4）
// 全部是 import()（W8 起草稿态也是：它只在 ＋ 新建之后出现，＋ 选择器打开时预取）：打包时拆成 chunk-*.js（src/release/web-build.ts --splitting），
// main.js 守住预算（verify.sh 第 6 步）。
// 加载失败（daemon 刚升级、旧 chunk 没了）照实说并给「重新载入页面」（lazy.tsx ChunkFailed：失败的动态 import 被浏览器缓存，重试无效）。
import { effect, signal } from "@preact/signals";
import type { FunctionComponent } from "preact";
import { t } from "../i18n.ts";
import { ChunkFailed } from "../lazy.tsx";
import { paneKind, type PaneKind } from "./route-kinds.ts";
import { pickerOpen } from "./picker-open.ts";

export { paneKind };

type Lazy = Exclude<PaneKind, "role-chat">;
type Pane = FunctionComponent<{ itemId: string }>;
const LOADERS: Record<Lazy, () => Promise<Pane>> = {
  library: () => import("../work/WorkLibrary.tsx").then((m) => m.WorkLibrary),
  draft: () => import("./Draft.tsx").then((m) => m.Draft),
  dir: () => import("./DispatchForm.tsx").then((m) => m.DispatchForm as Pane),
  assistant: () => import("../assistant/AssistantView.tsx").then((m) => m.AssistantView),
  cc: () => import("../observe/ObserveView.tsx").then((m) => m.ObserveView),
  pr: () => import("../pr/PrPane.tsx").then((m) => m.PrPane),
  roles: () => import("../roles/RolesPane.tsx").then((m) => m.RolesPane),
};
const loaded = signal<Partial<Record<Lazy, Pane>>>({});
const failed = signal<Partial<Record<Lazy, string>>>({});
const loading = new Set<Lazy>();
function load(k: Lazy) {
  if (loaded.value[k] || loading.has(k)) return;
  loading.add(k);
  failed.value = { ...failed.value, [k]: "" };
  LOADERS[k]().then((C) => { loaded.value = { ...loaded.value, [k]: C }; }, (e) => { failed.value = { ...failed.value, [k]: String((e as Error)?.message || e) }; }).finally(() => loading.delete(k));
}
/** 提前拉：＋ 选择器一打开就预热派发表单那一块（点「指定目录」时不用再等） */
export const preloadPane = (k: Lazy) => { if (!loaded.value[k]) load(k); };
// ＋ 选择器打开 → 预热「指定目录」的派发表单、选完要进的草稿态。由这里订阅而不是 picker-state 来调：
// picker-state 在壳里，静态引 pane.tsx 会把它连同主助手 / 随便问共用的输入框一起拽进 main.js
effect(() => { if (pickerOpen.value) { preloadPane("dir"); preloadPane("draft"); } });

export function SpecialPane({ item }: { item: string }) {
  const k = paneKind(item);
  if (!k || k === "role-chat") return null;
  const C = loaded.value[k];
  if (!C) {
    const err = failed.value[k];
    if (err === undefined) queueMicrotask(() => load(k));
    return (
      <section class="nx-item nx-empty"><div class="nx-empty-inner">
        {err ? <ChunkFailed err={err} /> : <div class="nx-state" data-state="loading">{t("正在载入…")}</div>}
      </div></section>
    );
  }
  // key = 地址：换了一个对象就是一个新页面（草稿、滚动、轮询都归位）；随便问新对话落盘时 new:chat → chat:<id> 是同一页，不换 key
  return <C key={k === "assistant" || k === "dir" ? k : item} itemId={item} />;
}
