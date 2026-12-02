// W3 的整页（今日 / 设置 / 扩展）和 ⌘K 面板都按需 import()：打包时各拆一个 chunk（src/release/web-build.ts --splitting），
// main.js 只带壳（「工作」页也是 chunk，见 app.tsx）。做法照 lazy.tsx：加载失败（daemon 刚升级、旧 chunk 没了）照实说并给「重新载入页面」，不留一块白。
import { signal } from "@preact/signals";
import type { FunctionComponent } from "preact";
import { t } from "./i18n.ts";
import { ChunkFailed } from "./lazy.tsx";
// 这几页的 CSS 在 styles.ts（唯一的样式清单，入口带出成 main.css），不跟着 chunk 走

export type LazyName = "today" | "plugins" | "settings" | "palette";
type C = FunctionComponent<Record<string, never>>;
const LOADERS: Record<LazyName, () => Promise<C>> = {
  today: () => import("./today/TodayPage.tsx").then((m) => m.TodayPage as C),
  plugins: () => import("./plugins/PluginsPage.tsx").then((m) => m.PluginsPage as C),
  settings: () => import("./settings/SettingsPage.tsx").then((m) => m.SettingsPage as C),
  palette: () => import("./palette/Palette.tsx").then((m) => m.Palette as C),
};
const loaded = signal<Partial<Record<LazyName, C>>>({});
const failed = signal<Partial<Record<LazyName, string>>>({});
const loading = new Set<LazyName>();
function load(k: LazyName) {
  if (loaded.value[k] || loading.has(k)) return;
  loading.add(k);
  failed.value = { ...failed.value, [k]: "" };
  LOADERS[k]().then((Comp) => { loaded.value = { ...loaded.value, [k]: Comp }; }, (e) => { failed.value = { ...failed.value, [k]: String((e as Error)?.message || e) }; }).finally(() => loading.delete(k));
}
export const preloadPage = (k: LazyName) => load(k);

export function LazyPage({ name }: { name: LazyName }) {
  const Comp = loaded.value[name];
  if (Comp) return <Comp />;
  const err = failed.value[name];
  if (err === undefined) queueMicrotask(() => load(name));
  if (name === "palette") return null;   // 面板第一次打开时等一下就出来，不画占位
  return (
    <main class="nx-main">{err ? <ChunkFailed err={err} /> : <div class="nx-state" data-state="loading">{t("正在载入…")}</div>}</main>
  );
}
