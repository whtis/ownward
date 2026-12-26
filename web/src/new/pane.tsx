// 中间栏里「不是一件事」的几种页：地址 item 的前缀决定画哪个（route-kinds.ts；W1a 的 Item 只认任务 / 线程 / PR 卡）。
//   new:role:<id>                   草稿态（Draft）                   new:chat | chat:<id>  随便问（QuickChat）
//   new:dir                        指定目录派任务（DispatchForm）    assistant | new:assistant | new:consult:<id> | as:<key>   主助手对话（AssistantView）
//   cc:<id>                        旁观外部会话（ObserveView）
//   pr:<repo>#<num>                PR 页（pr/PrPane，W4）            roles | role:<id>      角色列表 / 角色页（roles/RolesPane，W4）
// 全部是 import()（草稿态随 ＋ 选择器一起预取）：打包时拆成 chunk-*.js（src/release/web-build.ts --splitting），
// main.js 守住预算（verify.sh 第 6 步）。
// 加载失败（daemon 刚升级、旧 chunk 没了）照实说并给「重新载入页面」（lazy.tsx ChunkFailed：失败的动态 import 被浏览器缓存，重试无效）。
import { signal } from "@preact/signals";
import type { FunctionComponent } from "preact";
import { t } from "../i18n.ts";
import { ChunkFailed } from "../lazy.tsx";
import { paneKind, type PaneKind } from "./route-kinds.ts";

export { paneKind };

type Lazy = Exclude<PaneKind, "role-chat">;
type Pane = FunctionComponent<{ itemId: string }>;
const LOADERS: Record<Lazy, () => Promise<Pane>> = {
  draft: () => import("./Draft.tsx").then((m) => m.Draft),
  dir: () => import("./DispatchForm.tsx").then((m) => m.DispatchForm as Pane),
  assistant: () => import("../assistant/AssistantView.tsx").then((m) => m.AssistantView),
  cc: () => import("../observe/ObserveView.tsx").then((m) => m.ObserveView),
  pr: () => import("../pr/PrPane.tsx").then((m) => m.PrPane),
  roles: () => import("../roles/RolesPane.tsx").then((m) => m.RolesPane),
  room: () => import("../rooms/RoomPane.tsx").then((m) => m.RoomPane),
};
const loaded = signal<Partial<Record<Lazy, Pane>>>({});
const failed = signal<Partial<Record<Lazy, string>>>({});
const loading = new Map<Lazy, Promise<void>>();
function load(k: Lazy) {
  if (loaded.value[k] || loading.has(k)) return loading.get(k);
  failed.value = { ...failed.value, [k]: "" };
  const pending = LOADERS[k]().then((C) => { loaded.value = { ...loaded.value, [k]: C }; }, (e) => { failed.value = { ...failed.value, [k]: String((e as Error)?.message || e) }; }).finally(() => loading.delete(k));
  loading.set(k, pending);
  return pending;
}
export const preloadPickerPanes = () => Promise.all([load("draft"), load("dir")]);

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
