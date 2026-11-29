// 设置页各分节共用的小件：一块面板、一行键值、状态点。没有自己的状态。
import type { ComponentChildren } from "preact";
import { t } from "../i18n.ts";

export function Panel({ title, desc, actions, children, id }: { title: string; desc?: string; actions?: ComponentChildren; children: ComponentChildren; id?: string }) {
  return (
    <section class="nx-set-panel" id={id}>
      <header class="nx-set-panel-head"><div><h3>{t(title)}</h3>{desc && <p class="nx-dim">{t(desc)}</p>}</div>{actions && <div class="nx-set-panel-acts">{actions}</div>}</header>
      <div class="nx-set-panel-body">{children}</div>
    </section>
  );
}
export function KV({ k, children }: { k: string; children: ComponentChildren }) {
  return <div class="nx-set-kv"><span>{t(k)}</span><span class="nx-set-kv-v">{children}</span></div>;
}
export type DotTone = "ok" | "warn" | "bad" | "hollow";
export const Dot = ({ tone }: { tone: DotTone }) => <span class={`dot ${tone}`} aria-hidden="true" />;
export const Loading = ({ text = "加载中…" }: { text?: string }) => <div class="nx-state" data-state="loading">{t(text)}</div>;
export const Failed = ({ text, retry }: { text: string; retry?: () => void }) => (
  <div class="nx-state" data-state="error">{text}{retry && <> <button type="button" class="nx-btn sm" onClick={retry}>{t("重试")}</button></>}</div>
);
