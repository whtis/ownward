// 上下文是本会话占用，额度是引擎账号或模型组的已用比例。
// ctx 窗口：优先使用 provider 回报的真实 ctxWindow（Claude / Antigravity / CodeBuddy / pi 均支持）；
// 未回报窗口时仅 Claude 按模型名估算（haiku 200k，其余 1M），其余引擎只展示绝对 token 不硬猜百分比。
import { createPortal } from "preact/compat";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { ENGINE_SHORT } from "../ActiveEnginePill.tsx";
import { trustedHostOrigin } from "../new/trusted-host.ts";
import { t } from "../i18n.ts";
import { formatTime } from "../time.ts";
import type { DevMessages, UsageResponse, UsageWindow } from "../types.ts";
import { agyGroup, hasAccountQuota, quotaWindows, useQuota } from "./quota-store.ts";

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

function windowLabel(label: string) {
  const days = /^(\d+)天$/.exec(label);
  return days ? t("{0}天", days[1]) : t(label);
}
function percent(p: number) {
  return (p > 0 && p < 1 ? "<1" : p > 99 && p < 100 ? ">99" : Math.round(p)) + "%";
}
function unavailable(u: UsageResponse | null | undefined, provider: string) {
  if (u === undefined) return t("加载中…");
  if (!u || u.ok === false) return t("额度刷新失败");
  switch (provider === "agy" && u.agy?.status) {
    case "failed": return t("额度刷新失败");
    case "sign_in": return t("请检查 agy 登录");
    case "rate_limited": return t("查询限频，稍后重试");
    case "unsupported": return t("请检查 agy 版本和登录方式");
    case "disabled": return t("未启用");
    default: return t("暂无额度数据");
  }
}

type Reading = { provider: string; windows: UsageWindow[]; updated: string; status: string; nonDefaultAccount?: boolean; canGuide?: boolean };
function useReading(provider: string): Reading {
  const data = useQuota(provider);
  const windows = quotaWindows(data, provider);
  const source = hasAccountQuota(provider) ? data?.[provider] : data?.agy;
  return {
    provider, windows, updated: formatTime(source?.fetchedAt, "short"), status: windows.length ? "" : unavailable(data, provider),
    nonDefaultAccount: provider === "codex" && data?.codex?.nonDefaultAccount,
    canGuide: data?.quotaGuidePage === "v1" && trustedHostOrigin(),
  };
}

function Details({ reading: { windows, updated, status } }: { reading: Reading }) {
  if (status) return <span class="nx-dim">{status}</span>;
  return <span class="nx-quota-detail">
    {[...new Set(windows.map(w => w.group))].map(group => (
      <span key={group || "account"} class="nx-quota-group">
        <span>{group && <b>{group} · </b>}{t("已用")}</span>
        {windows.filter(w => w.group === group).map((w, i) => (
          <span key={i} class="nx-quota-window">
            <span>{windowLabel(w.label)} <b>{percent(w.percent)}</b></span>
            {w.resetsAt && <span class="nx-dim">{t("{0} 重置", formatTime(w.resetsAt, "short"))}</span>}
            <span class="nx-quota-bar" aria-hidden="true"><i style={{ width: w.percent + "%" }} /></span>
          </span>
        ))}
      </span>
    ))}
    {updated && <span class="nx-dim">{t("{0} 更新", updated)}</span>}
  </span>;
}

export function UsagePill({ provider }: { provider: string }) {
  const reading = useReading(provider);
  return hasAccountQuota(provider) || provider === "agy" ? <Details reading={reading} /> : <span class="nx-dim">—</span>;
}

function QuotaPopup({ anchor, reading, close }: { anchor: HTMLButtonElement; reading: Reading; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const placeRef = useRef<() => void>(() => {});
  const [showGuide, setShowGuide] = useState(false);
  const [InfoView, setInfoView] = useState<typeof import("../new/HostInfoPage.tsx").HostInfoPage | null>(null);
  useEffect(() => {
    let alive = true;
    if (showGuide && !InfoView) {
      void import("../new/HostInfoPage.tsx").then((m) => { if (alive) setInfoView(() => m.HostInfoPage); });
    }
    return () => { alive = false; };
  }, [showGuide, InfoView]);
  useLayoutEffect(() => {
    const el = ref.current!;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const above = rect.top - el.offsetHeight - 6;
      el.style.left = Math.max(10, Math.min(rect.left, window.innerWidth - el.offsetWidth - 10)) + "px";
      el.style.top = Math.max(10, above >= 10 ? above : Math.min(rect.bottom + 6, window.innerHeight - el.offsetHeight - 10)) + "px";
    };
    placeRef.current = place;
    place();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    observer?.observe(el);
    observer?.observe(anchor);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor, showGuide, InfoView]);
  useEffect(() => {
    const away = (e: Event) => {
      if (!ref.current?.contains(e.target as Node) && !anchor.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (showGuide) { setShowGuide(false); return; }
        close();
        anchor.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("focusin", away);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("focusin", away);
      document.removeEventListener("keydown", key, true);
    };
  }, [anchor, close, showGuide]);
  const heading = ENGINE_SHORT[reading.provider] + " · " + t(reading.provider === "agy" ? "模型组额度" : "账号额度");
  return createPortal(<div ref={ref} class="nx-quota-pop" data-overlay="true" role="region" aria-label={heading}>
    <strong>{heading}</strong>
    {showGuide && reading.canGuide ? (
      InfoView
        ? <InfoView
          kind="quota-guide"
          provider={reading.provider}
          title={t("额度说明")}
          backLabel={t("返回额度概览")}
          onBack={() => setShowGuide(false)}
          onLayout={() => placeRef.current()}
        />
        : <>
          <button type="button" class="nx-btn" data-act="quota-guide-back" style={{ minHeight: 44 }} onClick={() => setShowGuide(false)}>{t("返回额度概览")}</button>
          <p role="status">{t("正在读取详情页…")}</p>
        </>
    ) : <>
      <Details reading={reading} />
      {reading.canGuide && (
        <button type="button" class="nx-btn sm ghost" data-act="quota-guide" style={{ minHeight: 44, marginTop: "6px" }} onClick={() => setShowGuide(true)}>
          {t("额度说明")}
        </button>
      )}
    </>}
  </div>, document.body);
}

function usedLabel(label: string) {
  return label === "周" ? t("周额度已用") : t("{0} 已用", windowLabel(label));
}

/** 每个环只对应紧邻它的已用比例。账号不一定同时有短时和周窗口。 */
function StartQuota({ windows }: { windows: UsageWindow[] }) {
  return <span class="nx-start-windows">
    {windows[0]?.group && <span>{windows[0].group}</span>}
    {windows.map((w, i) => <span class="nx-start-window" key={i}>
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="8" stroke="var(--border-strong)" />
        <circle cx="10" cy="10" r="8" pathLength="100" stroke-dasharray={w.percent + " 100"} transform="rotate(-90 10 10)" />
      </svg>
      <span>{usedLabel(w.label)} <b>{percent(w.percent)}</b></span>
    </span>)}
  </span>;
}

/** 紧跟模型选择，数字只取当前模型组。无法识别时仍能点开核对所有实际分组。 */
export function ComposerQuota({ provider, model = "", session = false, showProvider = false, startPage = false }: {
  provider: string; model?: string; session?: boolean; showProvider?: boolean; startPage?: boolean;
}) {
  const reading = useReading(provider);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  if (!hasAccountQuota(provider) && provider !== "agy") return null;
  if (!session && reading.nonDefaultAccount) return null;
  const group = provider === "agy" ? agyGroup(model) : undefined;
  const windows = reading.windows.filter(w => w.group === group);
  const values = windows.map(w => (startPage ? usedLabel(w.label) : windowLabel(w.label)) + " " + percent(w.percent));
  const summary = windows.length ? [group, !startPage && t("额度已用"), values.join(" · ")].filter(Boolean).join(" ")
    : reading.status || (group ? t("暂无额度数据") : t("模型组额度"));
  return <>
    <button type="button" class="nx-composer-quota" aria-label={ENGINE_SHORT[provider] + " · " + summary}
      aria-expanded={!!anchor} onClick={e => setAnchor(anchor ? null : e.currentTarget)}>
      {startPage ? (windows.length ? <StartQuota windows={windows} /> : <span>{summary}</span>) : <>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 15a8 8 0 1 1 14 0H3ZM10 12l4-5" /></svg>
        <span>{showProvider && ENGINE_SHORT[provider] + " · "}{summary}</span>
        <span class="nx-eng-chev" aria-hidden="true">▾</span>
      </>}
    </button>
    {anchor && <QuotaPopup anchor={anchor} reading={reading} close={() => setAnchor(null)} />}
  </>;
}
