// 上下文占用贴着输入框。账号额度按引擎读取，侧栏跟随派发默认值，任务抽屉跟随该会话。
// ctx 窗口：优先使用 provider 回报的真实 ctxWindow（Claude / Antigravity / CodeBuddy / pi 均支持）；
// 未回报窗口时仅 Claude 按模型名估算（haiku 200k，其余 1M），其余引擎只展示绝对 token 不硬猜百分比。
import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { getJSON } from "../api.ts";
import { afterFirstScreen } from "../first-screen.ts";
import { t } from "../i18n.ts";
import { formatTime } from "../time.ts";
import type { DevMessages, UsageResponse, UsageWindow } from "../types.ts";

// undefined 表示首次加载，null 表示本次获取失败，不沿用上次的读数。
export const usage = signal<UsageResponse | null | undefined>(undefined);
let usageTimer: ReturnType<typeof setInterval> | undefined;
export function startUsage() {
  if (usageTimer) return;
  const load = async () => {
    if (document.hidden) return;
    try {
      usage.value = await getJSON<UsageResponse>("/api/usage", { signal: AbortSignal.timeout(30_000) });
    } catch {
      usage.value = null;
    }
  };
  // /api/usage 要打外网读窗口，慢：等首屏主数据先走（first-screen.ts）
  afterFirstScreen(load);
  usageTimer = setInterval(load, 60_000);
}

export function ctxInfo(dev: Pick<DevMessages, "ctxTokens" | "ctxWindow" | "model" | "backend">): { text: string; tone: "" | "warn" | "bad"; title: string } | null {
  if (!dev?.ctxTokens) return null;
  const kb = `ctx ${(dev.ctxTokens / 1000).toFixed(0)}k`;
  const reportedWin = dev.ctxWindow && dev.ctxWindow > 0 ? dev.ctxWindow : 0;
  if (!reportedWin && dev.backend && dev.backend !== "claude") {
    return { text: kb, tone: "", title: "上下文占用（当前引擎未回报窗口大小）" };
  }
  const win = reportedWin || (/haiku/i.test(dev.model || "") ? 200_000 : 1_000_000);
  const pct = Math.round((dev.ctxTokens / win) * 100);
  return { text: `${kb} · ${pct}%`, tone: pct >= 90 ? "bad" : pct >= 70 ? "warn" : "", title: t("上下文占用（窗口 {0}k{1}，超阈值会自动压缩）", Math.round(win / 1000), reportedWin ? "" : t("，按模型估算")) };
}

export function CtxPill({ dev, quiet }: { dev: DevMessages; quiet?: boolean }) {
  const c = ctxInfo(dev);
  return c ? <span class="nx-meter mono" data-tone={c.tone || undefined} title={t(c.title)}>{c.text}</span> : quiet ? null : <span class="nx-dim">—</span>;
}

/** 距重置多久（5h:46%(3h10m) 的括号里那段） */
function eta(iso?: string): string {
  const ms = Date.parse(iso || "") - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const m = Math.round(ms / 60000), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  return d ? `${d}d${h ? `${h}h` : ""}` : h ? `${h}h${mm ? `${mm}m` : ""}` : `${mm}m`;
}

function hasAccountQuota(provider: string): provider is "claude" | "codex" {
  return provider === "claude" || provider === "codex";
}

/** 两家账号级额度。AGY 按模型组单独展示。自动、未接入或无数据时不借用另一家的窗口。 */
export function quotaWindows(u: UsageResponse | null | undefined, provider: string): UsageWindow[] {
  if (!u || u.ok === false || !hasAccountQuota(provider)) return [];
  const windows = u[provider]?.windows;
  if (!Array.isArray(windows)) return [];
  return windows.filter((w) => typeof w?.label === "string" && w.label.trim()
    && Number.isFinite(w.percent) && w.percent >= 0 && w.percent <= 100).slice(0, 2);
}

function windowLabel(label: string) {
  const days = /^(\d+)天$/.exec(label);
  return days ? t("{0}天", days[1]) : t(label);
}

type AgyQuotaComp = typeof import("./AgyQuota.tsx").AgyQuota;
const agyQuotaComp = signal<AgyQuotaComp | null>(null);
const agyQuotaErr = signal(false);
let agyQuotaLoading: Promise<void> | undefined;

function loadAgyQuota() {
  if (agyQuotaComp.value || agyQuotaLoading) return;
  agyQuotaErr.value = false;
  agyQuotaLoading = import("./AgyQuota.tsx")
    .then((m) => { agyQuotaComp.value = m.AgyQuota; })
    .catch(() => { agyQuotaErr.value = true; })
    .finally(() => { agyQuotaLoading = undefined; });
}

function LazyAgyQuota({ sidebar = false }: { sidebar?: boolean }) {
  useEffect(() => { if (!agyQuotaComp.value) loadAgyQuota(); }, []);
  const Comp = agyQuotaComp.value;
  if (Comp) return <Comp sidebar={sidebar} />;
  if (agyQuotaErr.value) return <span class="nx-dim">{t("额度刷新失败")}</span>;
  return <span class="nx-dim">{t("加载中…")}</span>;
}

export function UsagePill({ provider, quiet }: { provider: string; quiet?: boolean }) {
  if (provider === "agy") return <LazyAgyQuota />;
  const ws = quotaWindows(usage.value, provider);
  if (!ws.length) return quiet ? null : <span class="nx-dim">—</span>;
  const worst = Math.max(...ws.map((w) => w.percent));
  const text = ws.map((w) => { const e = eta(w.resetsAt); return `${windowLabel(w.label)} ${w.percent}%${e ? `(${e})` : ""}`; }).join(" · ");
  const title = ws.map((w) => `${windowLabel(w.label)} ${w.percent}%${w.resetsAt ? ` · ${formatTime(w.resetsAt, "short")}` : ""}`).join("；");
  return <span class="nx-meter mono" data-tone={worst >= 90 ? "bad" : worst >= 70 ? "warn" : undefined} title={title}>{t("已用")} {text}</span>;
}

export function QuotaBars({ provider }: { provider: string }) {
  if (!provider) return <span>{t("跟随角色")}</span>;
  if (provider === "agy") return <LazyAgyQuota sidebar />;
  if (!hasAccountQuota(provider)) return <span>{t("暂无额度数据")}</span>;
  const u = usage.value;
  const ws = quotaWindows(u, provider);
  return (
    <>
      <span class="nx-quota-label">{t("账号额度")}{ws.length > 0 && <span>{t("已用")}</span>}</span>
      {!ws.length ? <span>{u === undefined ? t("加载中…") : t("暂无数据")}</span> :
        <span class="nx-quota-values">
          {ws.map((w) => {
            const reset = formatTime(w.resetsAt, "short");
            return (
              <span key={w.label} class="nx-quota-window" title={reset ? t("{0} 重置", reset) : undefined}>
                <span>{windowLabel(w.label)}</span> <b>{w.percent}%</b>
                <span class="nx-quota-bar" aria-hidden="true"><i style={{ width: `${w.percent}%` }} /></span>
              </span>
            );
          })}
        </span>}
    </>
  );
}
