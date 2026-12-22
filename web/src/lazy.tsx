// 按路由拆 chunk 的通用壳（W4）：整页（来源 / 笔记）和浮层（方案论证抽屉）都是 import()，打包时拆成 chunk-*.js，main.js 守预算。
// 和 new/pane.tsx、pages.tsx 同一套行为：载入中说载入中；载失败照实说，不留一块白。
// 失败只给「重新载入页面」，不给「重试」（评审 M4）：失败多半是 daemon 升级后旧 chunk 被删了，而失败的动态 import 会被浏览器
// 按模块地址缓存——同一个 import() 再调一次直接拿到同一个失败，重试永远不会好；只有整页刷新拿到新的 main.js 和新 chunk 名才行。
import { signal } from "@preact/signals";
import type { FunctionComponent } from "preact";
import { useEffect } from "preact/hooks";
import { t } from "./i18n.ts";
import { toast } from "./state/toast.ts";

/** 拆出去的那一块没载进来：原因 + 「重新载入页面」。reload 可替换只为测试（happy-dom 的 location.reload 不可写） */
export const chunkReload = { run: () => location.reload() };

/** 浏览器动态 import() 拉不到 chunk 时的典型报错（Chromium / WebKit / Firefox） */
export function isChunkLoadError(err: unknown): boolean {
  const msg = String((err as Error)?.message || err || "");
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS/i.test(msg);
}
export function formatImportError(err: unknown): string {
  return isChunkLoadError(err) ? t("多半是 Ownward 刚升级过，页面还是旧的：重新载入就好") : String((err as Error)?.message || err);
}
export function toastImportError(tpl: string, err: unknown) {
  toast(t(tpl, formatImportError(err)), "bad", isChunkLoadError(err) ? { label: t("重新载入页面"), run: () => chunkReload.run() } : undefined);
}
export function ChunkFailed({ err, compact }: { err: string; compact?: boolean }) {
  return (
    <>
      <div class="nx-state" data-state="error">{t(compact ? "没载进来：{0}" : "这一页没载进来：{0}", err)}</div>
      <div class="nx-dim">{t("多半是 Ownward 刚升级过，页面还是旧的：重新载入就好")}</div>
      <button type="button" class="nx-btn sm" data-act="reload" onClick={() => chunkReload.run()}>{t("重新载入页面")}</button>
    </>
  );
}

/** 弹层（dialog 模式）还没出来的那段：载入中 / 载失败都摆一个真弹层（aria-modal，页面级快捷键因此让路），
 *  Esc、点框外、「关闭」都调 close——载入中按 Esc 就是取消这次打开：开关一关，chunk 到了也不会再弹 */
function LazyDialogShell({ err, close }: { err: string; close: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } };
    addEventListener("keydown", k, true);
    return () => removeEventListener("keydown", k, true);
  }, []);
  return (
    <div class="nx-overlay" onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div class="nx-picker" role="dialog" aria-modal="true" aria-label={err ? t("没载进来：{0}", err) : t("正在载入…")}>
        <div class="nx-empty-inner">
          {err ? <ChunkFailed err={err} compact /> : <div class="nx-state" data-state="loading">{t("正在载入…")}</div>}
          <button type="button" class="nx-btn sm" data-act="close" onClick={close}>{t("关闭")}</button>
        </div>
      </div>
    </div>
  );
}

export type LazyComp<P> = FunctionComponent<P> & { preload: () => Promise<void> };
/** inline：载入中 / 载不进来就地画一行（页里的一块，如设置页的分节正文），不套整块的空态框；
 *  quiet：载入中不占位（浮层）；dialog：弹层（＋ 新建、快捷键表）——载入中 / 载不进来都先弹一个框（LazyDialogShell），Esc / 点框外 / 「关闭」调它 */
export function lazyPage<P extends object>(loader: () => Promise<FunctionComponent<P>>, opts: { quiet?: boolean; dialog?: () => void; inline?: boolean } = {}): LazyComp<P> {
  const comp = signal<FunctionComponent<P> | null>(null);
  const failed = signal<string | undefined>(undefined);
  let loading: Promise<void> | undefined;
  const load = () => {
    if (comp.value) return Promise.resolve();
    if (loading) return loading;
    failed.value = "";
    loading = loader().then((C) => { comp.value = C; }, (e) => { failed.value = String((e as Error)?.message || e); }).finally(() => { loading = undefined; });
    return loading;
  };
  const Lazy = function Lazy(props: P) {
    const C = comp.value;
    if (C) return <C {...props} />;
    const err = failed.value;
    if (err === undefined) queueMicrotask(load);
    if (opts.dialog) return <LazyDialogShell err={err || ""} close={opts.dialog} />;
    if (opts.inline) return err ? <div><ChunkFailed err={err} compact /></div> : <div class="nx-state" data-state="loading">{t("正在载入…")}</div>;
    // 浮层（quiet）载入中不占位：抽屉自己出来之前不画一块半透明的空壳
    if (opts.quiet && !err) return null;
    return (
      <section class="nx-item nx-empty"><div class="nx-empty-inner">
        {err ? <ChunkFailed err={err} /> : <div class="nx-state" data-state="loading">{t("正在载入…")}</div>}
      </div></section>
    );
  };
  // 首屏之后按相邻 tab 预取（app.tsx）：只是提前 import()，失败照旧落到上面的 ChunkFailed
  return Object.assign(Lazy, { preload: load });
}
