// 两个读数：上下文占用（ctx）与订阅额度。ctx 贴着输入框底栏；额度（W6 起）画在左轨底部两条 3px 的条（QuotaBars），抽屉任务页仍有文字版。
// 额度 60s 拉一次（/api/usage 要打外网读窗口），拿不到就不画：空着比错数字好。
// ctx 窗口：优先 provider 回报的 ctxWindow；没有时按模型名估（haiku 200k，其余 1M）——同旧 web ctxWindowOf；codex 不换算百分比。
import { signal } from "@preact/signals";
import { getJSON } from "../api.ts";
import { afterFirstScreen } from "../first-screen.ts";
import { t } from "../i18n.ts";
import { formatTime } from "../time.ts";
import type { DevMessages, UsageResponse, UsageWindow } from "../types.ts";

export const usage = signal<UsageResponse | null>(null);
let usageTimer: ReturnType<typeof setInterval> | undefined;
export function startUsage() {
  if (usageTimer) return;
  const load = () => { if (!document.hidden) getJSON<UsageResponse>("/api/usage").then((u) => { usage.value = u; }, () => { /* 拿不到就不画 */ }); };
  // /api/usage 要打外网读窗口，慢：等首屏主数据先走（first-screen.ts）
  afterFirstScreen(load);
  usageTimer = setInterval(load, 60_000);
}

export function ctxInfo(dev: Pick<DevMessages, "ctxTokens" | "ctxWindow" | "model" | "backend">): { text: string; tone: "" | "warn" | "bad"; title: string } | null {
  if (!dev?.ctxTokens) return null;
  const kb = `ctx ${(dev.ctxTokens / 1000).toFixed(0)}k`;
  if (dev.backend && dev.backend !== "claude") return { text: kb, tone: "", title: "上下文占用（codex 窗口不换算）" };
  const win = dev.ctxWindow && dev.ctxWindow > 0 ? dev.ctxWindow : /haiku/i.test(dev.model || "") ? 200_000 : 1_000_000;
  const pct = Math.round((dev.ctxTokens / win) * 100);
  return { text: `${kb} · ${pct}%`, tone: pct >= 90 ? "bad" : pct >= 70 ? "warn" : "", title: t("上下文占用（窗口 {0}k{1}，超阈值会自动压缩）", win / 1000, dev.ctxWindow ? "" : t("，按模型估算")) };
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
/** quiet：拿不到就什么都不画（输入框底栏）；抽屉里画一个「—」表示「没有读数」 */
export function UsagePill({ provider, quiet }: { provider: string; quiet?: boolean }) {
  const u = provider === "claude" || provider === "codex" ? usage.value?.[provider] : null;
  if (!u?.windows?.length) return quiet ? null : <span class="nx-dim">—</span>;
  const worst = Math.max(...u.windows.map((w) => Number(w.percent) || 0));
  const text = u.windows.map((w) => { const e = eta(w.resetsAt); return `${w.label} ${Math.round(w.percent)}%${e ? `(${e})` : ""}`; }).join(" · ");
  const title = u.windows.map((w) => `${w.label} ${Math.round(w.percent)}%${w.resetsAt ? ` · ${formatTime(w.resetsAt, "short")}` : ""}`).join("；");
  return <span class="nx-meter mono" data-tone={worst >= 90 ? "bad" : worst >= 70 ? "warn" : undefined} title={title}>{t("额度")} {text}</span>;
}

/** 轨底那两条额度条取哪家的窗口：有 Claude 读数用 Claude（5h / 周），否则 Codex；最多两条 */
export function quotaWindows(u: UsageResponse | null | undefined): UsageWindow[] {
  const p = u?.claude?.windows?.length ? u.claude : u?.codex?.windows?.length ? u.codex : null;
  return (p?.windows || []).slice(0, 2);
}
/** 左轨底部两条 3px 额度条（DESIGN §6 轨）：`--text-tertiary` 填充、不上色不报警，详情在 title 里；拿不到读数就什么都不画 */
export function QuotaBars() {
  const ws = quotaWindows(usage.value);
  if (!ws.length) return null;
  const title = ws.map((w) => { const e = eta(w.resetsAt); return `${w.label} ${Math.round(w.percent)}%${e ? `（${e}）` : ""}`; }).join(" · ");
  return (
    <div class="nx-quota" title={t("额度：{0}", title)} aria-label={t("额度：{0}", title)} role="img">
      {ws.map((w) => <div key={w.label} class="nx-quota-bar"><i style={`width:${Math.max(0, Math.min(100, Math.round(Number(w.percent) || 0)))}%`} /></div>)}
    </div>
  );
}
