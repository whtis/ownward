// 不和 Claude/Codex 轮询绑在一起。侧栏、任务抽屉、运行页中至少一处展示时才读本机 CLI。
import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { getJSON } from "../api.ts";
import { afterFirstScreen } from "../first-screen.ts";
import { lang, t } from "../i18n.ts";
import { formatTime } from "../time.ts";
import type { UsageResponse, UsageWindow } from "../types.ts";

type Agy = UsageResponse["agy"];
const snapshot = signal<Agy | null>(undefined);
let views = 0;
let active: AbortController | undefined;
let timer: ReturnType<typeof setInterval>;

async function refresh() {
  if (!views || document.hidden || active) return;
  const request = active = new AbortController();
  const timeout = setTimeout(() => request.abort(), 24_000);
  try {
    const reply = await getJSON<UsageResponse>("/api/usage?provider=agy", { signal: request.signal });
    if (request !== active) return;
    snapshot.value = reply.ok === false ? null : reply.agy ?? { status: "unavailable", windows: [] };
  } catch {
    if (request === active) snapshot.value = null;
  } finally {
    clearTimeout(timeout);
    if (request === active) active = undefined;
  }
}

function clearSnapshot() {
  active?.abort();
  active = undefined;
  snapshot.value = undefined;
}

function onVisibility() {
  if (document.hidden) clearSnapshot();
  else void refresh();
}

function watch() {
  if (++views === 1) {
    afterFirstScreen(refresh);
    timer = setInterval(refresh, 60_000);
    document.addEventListener("visibilitychange", onVisibility);
  }
  return () => {
    if (--views) return;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibility);
    clearSnapshot();
  };
}

function agyWindows(data: Agy | null) {
  if (data?.status !== "ok" || !Array.isArray(data.windows)) return [];
  return data.windows.filter(w => (w?.group === "Gemini" || w?.group === "Claude/GPT")
    && (w.label === "5h" || w.label === "周") && Number.isFinite(w.percent) && w.percent >= 0 && w.percent <= 100
    && (!w.resetsAt || Date.parse(w.resetsAt) > Date.now()));
}

function message(data: Agy | null) {
  if (data === undefined) return t("加载中…");
  if (data === null || data.status === "failed") return t("额度刷新失败");
  if (data.status === "sign_in") return t("请检查 agy 登录");
  if (data.status === "rate_limited") return t("查询限频，稍后重试");
  if (data.status === "unsupported") return t("请检查 agy 版本和登录方式");
  if (data.status === "disabled") return t("未启用");
  return t("暂无额度数据");
}

function reading(w: UsageWindow) {
  const p = w.percent;
  const pct = p > 0 && p < 1 ? "<1" : p > 99 && p < 100 ? ">99" : Math.round(p);
  const reset = formatTime(w.resetsAt, "short");
  return { label: t(w.label), percent: `${pct}%`, reset: reset ? t("{0} 重置", reset) : "" };
}

export function AgyQuota({ sidebar = false }: { sidebar?: boolean }) {
  useEffect(watch, []);
  const data = snapshot.value;
  const windows = agyWindows(data);
  if (!windows.length) return <span class="nx-dim">{message(data)}</span>;
  const updated = formatTime(data?.fetchedAt, "short");
  return <>
    <span class="nx-quota-label" title={updated ? t("{0} 更新", updated) : undefined}><span>{t("模型组额度")}</span> <span>{t("已用")}</span></span>
    <span class={sidebar ? "nx-agy-groups" : "nx-agy-detail"}>
      {[...new Set(windows.map(w => w.group))].map(group => (
        <span key={group} class="nx-agy-group">
          <span>{group === "Claude/GPT" ? <>Claude/<wbr />GPT</> : group}</span>
          {windows.filter(w => w.group === group).map(w => {
            const { label, percent, reset } = reading(w);
            return sidebar ? (
              <span key={label} class="nx-quota-window" title={[group, label, t("已用"), percent, reset].filter(Boolean).join(" ")}>
                <span>{lang === "en" && w.label === "周" ? "wk" : label}</span> <b>{percent}</b>
                <span class="nx-quota-bar" aria-hidden="true"><i style={{ width: `${w.percent}%` }} /></span>
              </span>
            ) : (
              <span key={label}>{label} <b>{percent}</b>{reset && <span class="nx-dim"> · {reset}</span>}</span>
            );
          })}
        </span>
      ))}
      {!sidebar && updated && <span class="nx-dim">{t("{0} 更新", updated)}</span>}
    </span>
  </>;
}
