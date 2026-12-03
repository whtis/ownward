// 通用声明式自定义功能视图渲染器：
// 按 JSON `CustomViewSpec` 渲染连接器状态条、KPI 指标卡、券商/账户构成卡、可筛选可展开明细表或原始 JSON。
// 「资产总览」本身即完全由本渲染器驱动，零业务硬编码。
import { Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { rawGet, rawPost } from "../settings/net.ts";
import { toast } from "../state/toast.ts";
import { ageText, formatTime } from "../time.ts";
import { RefreshIcon } from "./icons.tsx";

export interface ViewDataSource {
  type: "http" | "mcp";
  path?: string;
  appId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
}

export interface ViewMetricSpec {
  id: string;
  label: string;
  path: string;
  subPath?: string;
  format?: "usd" | "hkd" | "cny" | "signedUsd" | "percent" | "number" | "text";
}

export interface ViewFilterSpec {
  key: string;
  label: string;
  field?: string;
  equals?: string | number | boolean;
  gt?: number;
}

export interface ViewColumnSpec {
  key: string;
  label: string;
  path: string;
  subPath?: string;
  align?: "left" | "right";
  format?: "usd" | "signedUsd" | "money" | "signedMoney" | "percent" | "number" | "badges" | "text";
  currencyPath?: string;
}

export interface ViewSectionSpec {
  id: string;
  title: string;
  type: "account-cards" | "table" | "json";
  rowsPath: string;
  subRowsPath?: string;
  emptyText?: string;
  filters?: ViewFilterSpec[];
  columns?: ViewColumnSpec[];
}

export interface CustomViewSpec {
  id: string;
  name: string;
  shortName: string;
  description: string;
  icon: string;
  kind: "declarative" | "iframe" | "sources";
  origin: "seed" | "plugin" | "user";
  pluginId?: string;
  enabled: boolean;
  pinned: boolean;
  iframeUrl?: string;
  connectors?: string[];
  dataSource?: ViewDataSource;
  metrics?: ViewMetricSpec[];
  sections?: ViewSectionSpec[];
}

export interface RemoteAppStatus {
  id: string;
  name: string;
  description: string;
  category: string;
  mcpUrl: string;
  manageUrl?: string;
  builtin: boolean;
  readOnly: boolean;
  status: "connected" | "expired" | "disconnected" | "attention";
  connectedAt?: string;
  expiresAt?: string;
  hasRefreshToken: boolean;
  lastError?: string;
}

const CURRENCY_SIGN: Record<string, string> = {
  USD: "$",
  HKD: "HK$",
  CNY: "¥",
  CNH: "¥",
  EUR: "€",
  GBP: "£",
  SGD: "S$",
};

function getByPath(obj: unknown, path?: string): unknown {
  if (!path || obj == null) return path ? undefined : obj;
  const parts = path.split(".").filter(Boolean);
  let cur: any = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[p];
  }
  return cur;
}

function fmtMoney(val: number, currency = "USD", signed = false): string {
  const abs = Math.abs(val);
  const sym = CURRENCY_SIGN[currency] || `${currency} `;
  const body = abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (signed) {
    if (val > 0.004) return `+${sym}${body}`;
    if (val < -0.004) return `-${sym}${body}`;
    return `${sym}0.00`;
  }
  return val < -0.004 ? `-${sym}${body}` : `${sym}${body}`;
}

function formatCellValue(val: unknown, format?: string, row?: Record<string, unknown>, currencyPath?: string): { text: string; tone?: "pos" | "neg" } {
  if (val === null || val === undefined || val === "") return { text: "—" };
  const currency = currencyPath && row ? String(getByPath(row, currencyPath) || "USD") : "USD";
  if (format === "usd") {
    const n = Number(val);
    return Number.isFinite(n) ? { text: fmtMoney(n, "USD", false) } : { text: String(val) };
  }
  if (format === "hkd") {
    const n = Number(val);
    return Number.isFinite(n) ? { text: fmtMoney(n, "HKD", false) } : { text: String(val) };
  }
  if (format === "cny") {
    const n = Number(val);
    return Number.isFinite(n) ? { text: fmtMoney(n, "CNY", false) } : { text: String(val) };
  }
  if (format === "signedUsd") {
    const n = Number(val);
    if (!Number.isFinite(n)) return { text: String(val) };
    return { text: fmtMoney(n, "USD", true), tone: n > 0.004 ? "pos" : n < -0.004 ? "neg" : undefined };
  }
  if (format === "money") {
    const n = Number(val);
    return Number.isFinite(n) ? { text: fmtMoney(n, currency, false) } : { text: String(val) };
  }
  if (format === "signedMoney") {
    const n = Number(val);
    if (!Number.isFinite(n)) return { text: String(val) };
    return { text: fmtMoney(n, currency, true), tone: n > 0.004 ? "pos" : n < -0.004 ? "neg" : undefined };
  }
  if (format === "percent") {
    const n = Number(val);
    if (!Number.isFinite(n)) return { text: String(val) };
    const pct = Math.abs(n) <= 1.5 && n !== 0 && !Number.isInteger(n) && Math.abs(n) < 1 ? n * 100 : n;
    return { text: `${pct.toFixed(1)}%` };
  }
  if (format === "number") {
    const n = Number(val);
    if (!Number.isFinite(n)) return { text: String(val) };
    if (n === 0) return { text: "—" };
    return { text: n.toLocaleString("en-US", { maximumFractionDigits: 4 }) };
  }
  return { text: Array.isArray(val) ? val.join(", ") : String(val) };
}

export function DeclarativeView({
  spec,
  apps,
  onReloadApps,
}: {
  spec: CustomViewSpec;
  apps: RemoteAppStatus[];
  onReloadApps: () => Promise<void>;
}) {
  const [payload, setPayload] = useState<Record<string, any> | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [authBusy, setAuthBusy] = useState("");
  const [manualCallbackFor, setManualCallbackFor] = useState("");
  const [manualUrl, setManualUrl] = useState("");
  const [filterMap, setFilterMap] = useState<Record<string, string>>({});
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});

  const fetchViewData = async (forceRefresh = false) => {
    const ds = spec.dataSource;
    if (!ds) {
      setPayload({});
      setLoading(false);
      return;
    }
    setLoading(true);
    if (ds.type === "mcp") {
      const r = await rawPost<{ ok: boolean; data?: unknown; msg?: string }>("/api/plugins/views/mcp-data", {
        appId: ds.appId,
        toolName: ds.toolName,
        args: ds.args || {},
      });
      setLoading(false);
      if (!r.ok) {
        setErr(r.message || r.body?.msg || t("MCP 数据源拉取失败"));
        return;
      }
      setErr("");
      const d = r.body?.data;
      setPayload(d && typeof d === "object" && !Array.isArray(d) ? d as Record<string, any> : { items: Array.isArray(d) ? d : [d] });
      return;
    }
    const basePath = ds.path || "/api/portfolio";
    const sep = basePath.includes("?") ? "&" : "?";
    const url = forceRefresh ? `${basePath}${sep}refresh=1` : basePath;
    const r = await rawGet<Record<string, any>>(url);
    setLoading(false);
    if (!r.ok || !r.body) {
      setErr(r.message || t("视图数据加载失败"));
      return;
    }
    setErr("");
    setPayload(r.body);
  };

  useEffect(() => {
    void fetchViewData(false);
  }, [spec.id, JSON.stringify(spec.dataSource)]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const ch = new BroadcastChannel("ownward-oauth");
    ch.onmessage = (ev) => {
      if (ev?.data?.type === "ownward-mcp-oauth" && ev.data.ok) {
        toast(t("账户授权已完成，正在同步数据…"));
        void onReloadApps();
        void fetchViewData(true);
      }
    };
    return () => ch.close();
  }, [spec.id]);

  const startOAuth = async (appId: string) => {
    setAuthBusy(appId);
    const r = await rawPost<{ ok: boolean; authorizationUrl?: string; msg?: string }>("/api/plugins/oauth/start", { appId });
    setAuthBusy("");
    const href = safeUrl(r.body?.authorizationUrl);
    if (!r.ok || !href) {
      toast(r.message || r.body?.msg || t("发起授权失败"), "bad");
      return;
    }
    window.open(href, "_blank", "noopener,noreferrer");
    setManualCallbackFor(appId);
    toast(t("已在浏览器打开授权页，批准后自动同步"));
  };

  const submitManualCallback = async () => {
    if (!manualUrl.trim()) return;
    setAuthBusy("manual");
    const r = await rawPost<{ ok: boolean; msg?: string }>("/api/plugins/oauth/complete", { callbackUrl: manualUrl.trim() });
    setAuthBusy("");
    if (!r.ok) {
      toast(r.message || r.body?.msg || t("回调完成失败"), "bad");
      return;
    }
    setManualUrl("");
    setManualCallbackFor("");
    toast(t("授权绑定成功"));
    await onReloadApps();
    await fetchViewData(true);
  };

  const boundConnectors = (spec.connectors || [])
    .map((id) => apps.find((a) => a.id === id))
    .filter((x): x is RemoteAppStatus => !!x);

  const updatedAt = typeof payload?.updatedAt === "string" ? payload.updatedAt : "";
  const allConnectorsOffline =
    boundConnectors.length > 0 &&
    boundConnectors.every((a) => a.status !== "connected") &&
    Number(payload?.totals?.connectedCount ?? 1) === 0;
  const cleanDesc = (spec.description || t("声明式自定义数据视图")).replace(/[。.]\s*$/, "");

  return (
    <div class="nx-dv">
      <div class="nx-dv-bar">
        <div class="nx-dv-meta">
          <span>{cleanDesc}</span>
        </div>
        <div class="nx-dv-bar-r">
          {updatedAt && <span class="nx-dim">{t("更新于")} {ageText(updatedAt, Date.now(), t) || formatTime(updatedAt)}</span>}
          <button type="button" class="nx-btn sm ghost" disabled={loading} onClick={() => void fetchViewData(true)}>
            <RefreshIcon spin={loading} />
            <span>{loading ? t("刷新中…") : t("刷新数据")}</span>
          </button>
        </div>
      </div>

      {boundConnectors.length > 0 && (
        <div class="nx-dv-conns">
          {boundConnectors.map((app) => {
            const ok = app.status === "connected";
            return (
              <div key={app.id} class="nx-dv-conn-pill" data-status={app.status}>
                <span class="nx-plg-status" data-tone={ok ? "ok" : app.status === "expired" ? "warn" : "idle"}>
                  <i />
                </span>
                <b>{app.name}</b>
                <span class="nx-dim">{ok ? t("已连接") : app.status === "expired" ? t("授权过期") : t("未连接")}</span>
                <button
                  type="button"
                  class={`nx-btn sm ${ok ? "ghost" : "nx-plg-connect"}`}
                  disabled={authBusy === app.id}
                  onClick={() => void startOAuth(app.id)}
                >
                  {authBusy === app.id ? t("请求中…") : ok ? t("重连") : t("连接账户")}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {manualCallbackFor && (
        <div class="nx-plg-callback-box">
          <span class="nx-plg-callback-hint">{t("若远程浏览器授权后未自动跳回本机，可将地址栏回调 URL 粘贴于此：")}</span>
          <div class="nx-plg-callback-row">
            <input
              type="url"
              class="nx-plg-input nx-plg-grow"
              placeholder="http://localhost:4517/api/plugins/oauth/callback?code=...&state=..."
              value={manualUrl}
              onInput={(e) => setManualUrl((e.currentTarget as HTMLInputElement).value)}
            />
            <button type="button" class="nx-btn sm primary" disabled={authBusy === "manual" || !manualUrl.trim()} onClick={() => void submitManualCallback()}>
              {t("完成绑定")}
            </button>
            <button type="button" class="nx-btn sm ghost" onClick={() => { setManualCallbackFor(""); setManualUrl(""); }}>
              {t("收起")}
            </button>
          </div>
        </div>
      )}

      {err && <div class="nx-state" data-state="error">{err}</div>}
      {!err && loading && !payload && <div class="nx-state" data-state="loading">{t("正在拉取视图数据…")}</div>}

      {payload && (
        <>
          {Array.isArray(spec.metrics) && spec.metrics.length > 0 && (
            <section class="nx-dv-kpis">
              {spec.metrics.map((m) => {
                const rawVal = getByPath(payload, m.path);
                const formatted = allConnectorsOffline && Number(rawVal || 0) === 0
                  ? { text: "—" }
                  : formatCellValue(rawVal, m.format, payload);
                const sub = m.subPath ? getByPath(payload, m.subPath) : undefined;
                return (
                  <div key={m.id} class="nx-dv-kpi">
                    <span class="nx-dv-kpi-lbl">{t(m.label)}</span>
                    <strong class="nx-dv-kpi-val" data-tone={formatted.tone}>{formatted.text}</strong>
                    {sub !== undefined && sub !== null && <span class="nx-dim">{String(sub)}</span>}
                  </div>
                );
              })}
            </section>
          )}

          {(spec.sections || []).map((sec) => {
            const rawRows = getByPath(payload, sec.rowsPath);
            if (sec.type === "json") {
              return (
                <section key={sec.id} class="nx-plg-card">
                  <header class="nx-plg-card-h"><h3>{t(sec.title)}</h3></header>
                  <pre class="nx-dv-json">{JSON.stringify(rawRows ?? payload, null, 2)}</pre>
                </section>
              );
            }

            const rows = Array.isArray(rawRows) ? rawRows as Record<string, any>[] : [];

            if (sec.type === "account-cards") {
              return (
                <section key={sec.id} class="nx-plg-card">
                  <header class="nx-plg-card-h"><h3>{t(sec.title)}</h3></header>
                  {rows.length === 0 || allConnectorsOffline ? (
                    <div class="nx-plg-empty">
                      {allConnectorsOffline ? t("尚未连接券商账户，请在上方点击「连接账户」完成只读 OAuth 授权") : t(sec.emptyText || "暂无账户数据")}
                    </div>
                  ) : (
                    <div class="nx-dv-acc-grid">
                      {rows.map((acc, idx) => {
                        const accStatus = String(acc.status || "disconnected");
                        const cashList = Array.isArray(acc.cashByCurrency) ? acc.cashByCurrency : [];
                        return (
                          <div key={String(acc.id || idx)} class="nx-dv-acc-card" data-status={accStatus}>
                            <div class="nx-dv-acc-top">
                              <div class="nx-dv-acc-title">
                                <span class="nx-plg-status" data-tone={accStatus === "connected" ? "ok" : accStatus === "expired" ? "warn" : "idle"}><i /></span>
                                <b>{String(acc.name || acc.id || "")}</b>
                                {acc.fromSnapshot && <span class="nx-tag" data-tone="ask">{t("快照回退")}</span>}
                              </div>
                              <span class="nx-dim">{Number(acc.positionsCount || 0)} {t("笔持仓")}</span>
                            </div>
                            <div class="nx-dv-acc-nums">
                              <div>
                                <span class="nx-dim">{t("账户净值")}</span>
                                <strong>{fmtMoney(Number(acc.netWorthUsd || 0), "USD")}</strong>
                              </div>
                              <div>
                                <span class="nx-dim">{t("现金折算")}</span>
                                <strong>{fmtMoney(Number(acc.cashUsd || 0), "USD")}</strong>
                              </div>
                              <div>
                                <span class="nx-dim">{t("浮动盈亏")}</span>
                                <strong data-tone={Number(acc.unrealizedPnlUsd || 0) > 0.004 ? "pos" : Number(acc.unrealizedPnlUsd || 0) < -0.004 ? "neg" : undefined}>
                                  {fmtMoney(Number(acc.unrealizedPnlUsd || 0), "USD", true)}
                                </strong>
                              </div>
                            </div>
                            {cashList.length > 0 && (
                              <div class="nx-dv-cash-tags">
                                {cashList.map((c: any) => (
                                  <span key={String(c.currency)} class="nx-plg-chip mono">
                                    {String(c.currency)} {Number(c.amount || 0).toLocaleString("en-US", { maximumFractionDigits: 2 })}
                                  </span>
                                ))}
                              </div>
                            )}
                            {acc.error && <p class="nx-plg-row-err">{String(acc.error)}</p>}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            }

            const curFilterKey = filterMap[sec.id] || sec.filters?.[0]?.key || "all";
            const activeFilter = sec.filters?.find((f) => f.key === curFilterKey);
            const filteredRows = rows.filter((row) => {
              if (!activeFilter || (!activeFilter.field && activeFilter.equals === undefined && activeFilter.gt === undefined)) return true;
              const v = getByPath(row, activeFilter.field);
              if (activeFilter.equals !== undefined && v !== activeFilter.equals) return false;
              if (activeFilter.gt !== undefined && !(Number(v) > activeFilter.gt)) return false;
              return true;
            });
            const cols = sec.columns || [];

            return (
              <section key={sec.id} class="nx-plg-card">
                <header class="nx-plg-card-h">
                  <h3>{t(sec.title)}</h3>
                  {sec.filters && sec.filters.length > 1 && (
                    <div class="nx-segctl" role="tablist">
                      {sec.filters.map((f) => (
                        <button
                          key={f.key}
                          type="button"
                          role="tab"
                          aria-selected={curFilterKey === f.key}
                          data-on={curFilterKey === f.key ? "true" : undefined}
                          onClick={() => setFilterMap({ ...filterMap, [sec.id]: f.key })}
                        >
                          {t(f.label)}
                        </button>
                      ))}
                    </div>
                  )}
                </header>
                {filteredRows.length === 0 ? (
                  <div class="nx-plg-empty">
                    {allConnectorsOffline ? t("连接上方券商账户后自动同步实时持仓明细") : t(sec.emptyText || "暂无记录")}
                  </div>
                ) : (
                  <div class="nx-dv-table-wrap">
                    <table class="nx-dv-table">
                      <thead>
                        <tr>
                          {cols.map((c) => (
                            <th key={c.key} data-align={c.align || "left"}>{t(c.label)}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {filteredRows.map((row, rIdx) => {
                          const rowKey = `${sec.id}:${String(row.underlying || row.symbol || row.id || rIdx)}`;
                          const subRows = sec.subRowsPath ? getByPath(row, sec.subRowsPath) : undefined;
                          const expandable = Array.isArray(subRows) && subRows.length > 0;
                          const open = !!expandedRows[rowKey];
                          return (
                            <Fragment key={rowKey}>
                              <tr
                                class={expandable ? "nx-dv-row-expandable" : undefined}
                                onClick={expandable ? () => setExpandedRows({ ...expandedRows, [rowKey]: !open }) : undefined}
                              >
                                {cols.map((c, cIdx) => {
                                  const raw = getByPath(row, c.path);
                                  const sub = c.subPath ? getByPath(row, c.subPath) : undefined;
                                  if (c.format === "badges" && Array.isArray(raw)) {
                                    return (
                                      <td key={c.key} data-align={c.align || "left"}>
                                        <div class="nx-dv-badges">
                                          {raw.map((b) => <span key={String(b)} class="nx-plg-chip mono">{String(b).toUpperCase()}</span>)}
                                        </div>
                                      </td>
                                    );
                                  }
                                  const cell = formatCellValue(raw, c.format, row, c.currencyPath);
                                  return (
                                    <td key={c.key} data-align={c.align || "left"} data-tone={cell.tone}>
                                      <div class="nx-dv-cell-main">
                                        {cIdx === 0 && expandable && <span class="nx-dv-caret" aria-hidden="true">{open ? "▾" : "▸"}</span>}
                                        <span>{cell.text}</span>
                                      </div>
                                      {sub !== undefined && sub !== null && String(sub) !== String(raw) && (
                                        <div class="nx-dv-cell-sub">{String(sub)}</div>
                                      )}
                                    </td>
                                  );
                                })}
                              </tr>
                              {expandable && open && (subRows as Record<string, any>[]).map((leg, lIdx) => (
                                <tr key={`${rowKey}:leg:${lIdx}`} class="nx-dv-subrow">
                                  <td colSpan={Math.max(1, cols.length)}>
                                    <div class="nx-dv-leg">
                                      <span class="nx-plg-chip">{String(leg.brokerName || leg.brokerId || "")}</span>
                                      <b>{String(leg.displaySymbol || leg.symbol || "")}</b>
                                      <span class="nx-dim">{leg.assetClass === "option" ? t("期权") : t("正股")} · {t("数量")} {Number(leg.quantity || 0)}</span>
                                      <span class="nx-dim">{t("成本")} {fmtMoney(Number(leg.avgCost || 0), String(leg.currency || "USD"))}</span>
                                      <span class="nx-dim">{t("现价")} {fmtMoney(Number(leg.marketPrice || 0), String(leg.currency || "USD"))}</span>
                                      <span>{t("市值")} {fmtMoney(Number(leg.marketValueUsd || 0), "USD")}</span>
                                      <span data-tone={Number(leg.unrealizedPnlUsd || 0) > 0.004 ? "pos" : Number(leg.unrealizedPnlUsd || 0) < -0.004 ? "neg" : undefined}>
                                        {fmtMoney(Number(leg.unrealizedPnlUsd || 0), "USD", true)}
                                      </span>
                                    </div>
                                  </td>
                                </tr>
                              ))}
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            );
          })}
        </>
      )}
    </div>
  );
}
