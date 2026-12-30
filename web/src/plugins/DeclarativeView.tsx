// 通用声明式自定义功能视图渲染器：
// 按 JSON `CustomViewSpec` 渲染：
// - 顶部参数分段控件（controls：如 7/14/30 天时间窗）与站内关联跳转（actions）；
// - 连接器 OAuth 授权条、KPI 指标卡、账户构成卡、堆叠趋势柱图（trend-bars）、横向分布条（bar-list）、键值卡（kv-cards）；
// - 可筛选、可排序、可展开明细表（table，支持 statusBadge / routeLink / tokens / durationMs / sizeKb 等通用格式）或原始 JSON。
// 「资产总览」与「运行洞察」均完全由本渲染器驱动。颜色与间距严格遵循 web/DESIGN.md。
import { Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  barPath,
  fmtAxisNum,
  fmtCompactNum,
  fmtInteger,
  shortDayLabel,
  showBarXLabel,
  stackedBarLayout,
} from "../charts/bar-layout.ts";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { navigate, parseRoute } from "../router.ts";
import { rawGet, rawPost } from "../settings/net.ts";
import { toast } from "../state/toast.ts";
import { ageText, formatTime } from "../time.ts";
import { RefreshIcon } from "./icons.tsx";

export type ViewValueFormat =
  | "usd"
  | "hkd"
  | "cny"
  | "signedUsd"
  | "money"
  | "signedMoney"
  | "percent"
  | "number"
  | "integer"
  | "decimal"
  | "tokens"
  | "durationMs"
  | "sizeKb"
  | "relativeTime"
  | "statusBadge"
  | "routeLink"
  | "badges"
  | "text";

export interface ViewStatusStyle {
  label: string;
  tone?: "ok" | "warn" | "bad" | "idle";
}

export interface ViewDataSource {
  type: "http" | "mcp";
  path?: string;
  appId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
}

export interface ViewControlSpec {
  id: string;
  param: string;
  label?: string;
  type: "segmented";
  defaultValue: string;
  options: { value: string; label: string }[];
}

export interface ViewActionLinkSpec {
  label: string;
  route: string;
}

export interface ViewMetricSpec {
  id: string;
  label: string;
  path: string;
  subPath?: string;
  tonePath?: string;
  format?: ViewValueFormat;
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
  format?: ViewValueFormat;
  currencyPath?: string;
  routePath?: string;
  sortable?: boolean;
  statusMap?: Record<string, ViewStatusStyle>;
}

export interface ViewTrendSeriesSpec {
  key: string;
  label: string;
  path: string;
  tone?: "chart-1" | "chart-2";
}

export interface ViewKvItemSpec {
  label: string;
  path: string;
  subPath?: string;
  format?: ViewValueFormat;
  tonePath?: string;
}

export interface ViewSectionSpec {
  id: string;
  title: string;
  description?: string;
  type: "account-cards" | "table" | "json" | "bar-list" | "trend-bars" | "kv-cards";
  rowsPath: string;
  span?: "full" | "half";
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  subRowsPath?: string;
  subColumns?: ViewColumnSpec[];
  emptyText?: string;
  filters?: ViewFilterSpec[];
  columns?: ViewColumnSpec[];
  maxRows?: number;
  defaultSortKey?: string;
  defaultSortDir?: "asc" | "desc";
  labelPath?: string;
  subLabelPath?: string;
  valuePath?: string;
  valueFormat?: ViewValueFormat;
  secondaryPath?: string;
  secondaryFormat?: ViewValueFormat;
  maxItems?: number;
  xPath?: string;
  series?: ViewTrendSeriesSpec[];
  tooltipSubPath?: string;
  items?: ViewKvItemSpec[];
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
  localOnly?: boolean;
  enabled: boolean;
  pinned: boolean;
  iframeUrl?: string;
  connectors?: string[];
  controls?: ViewControlSpec[];
  actions?: ViewActionLinkSpec[];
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

const INTERNAL_ROUTE_RE = /^\?tab=(?:work|today|roles|notes|plugins|settings)(?:&[a-zA-Z0-9_=%.:-]{1,120})*$/;

export function safeInternalRoute(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  return INTERNAL_ROUTE_RE.test(s) ? s : null;
}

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

function fmtDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec ? `${min}m ${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin ? `${hr}h ${remMin}m` : `${hr}h`;
}

function fmtSizeKb(kb: number): string {
  if (!Number.isFinite(kb) || kb < 0) return "—";
  if (kb === 0) return "0 MB";
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function fmtRelativeTime(val: unknown): string {
  if (val === null || val === undefined || val === "") return t("从未");
  const ms = typeof val === "number" ? val : Date.parse(String(val));
  if (!Number.isFinite(ms) || ms <= 0) return t("从未");
  return Date.now() - ms < 86_400_000
    ? (ageText(ms, Date.now(), t) || formatTime(ms, "short"))
    : formatTime(ms, "short");
}

function formatCellValue(
  val: unknown,
  format?: string,
  row?: Record<string, unknown>,
  currencyPath?: string,
): { text: string; tone?: "pos" | "neg" | "ok" | "warn" | "bad" } {
  if (format === "relativeTime") return { text: fmtRelativeTime(val) };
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
    return { text: `${n.toFixed(1)}%` };
  }
  if (format === "number") {
    const n = Number(val);
    if (!Number.isFinite(n)) return { text: String(val) };
    if (n === 0) return { text: "—" };
    return { text: n.toLocaleString("en-US", { maximumFractionDigits: 4 }) };
  }
  if (format === "integer") {
    const n = Number(val);
    return Number.isFinite(n) ? { text: fmtInteger(n) } : { text: String(val) };
  }
  if (format === "decimal") {
    const n = Number(val);
    return Number.isFinite(n) ? { text: n.toFixed(1) } : { text: String(val) };
  }
  if (format === "tokens") {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return { text: "—" };
    return { text: fmtCompactNum(n) };
  }
  if (format === "durationMs") {
    const n = Number(val);
    return Number.isFinite(n) ? { text: fmtDurationMs(n) } : { text: String(val) };
  }
  if (format === "sizeKb") {
    const n = Number(val);
    return Number.isFinite(n) ? { text: fmtSizeKb(n) } : { text: String(val) };
  }
  return { text: Array.isArray(val) ? val.join(", ") : String(val) };
}

function defaultControlState(controls?: ViewControlSpec[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of controls || []) {
    out[c.param] = c.defaultValue || c.options[0]?.value || "";
  }
  return out;
}

function useContainerWidth(fallback = 640) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sync = () => {
      const cw = el.clientWidth;
      if (cw > 0) setW(cw);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

function TrendBarsSection({ sec, rows }: { sec: ViewSectionSpec; rows: Record<string, any>[] }) {
  const [table, setTable] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const [plotRef, width] = useContainerWidth();

  const xPath = sec.xPath || "day";
  const series = (sec.series && sec.series.length > 0)
    ? sec.series.slice(0, 2)
    : [{ key: "v1", label: "数值", path: "value", tone: "chart-1" as const }];
  const s1 = series[0]!;
  const s2 = series[1];

  const barInputs = rows.map((r) => ({
    x: String(getByPath(r, xPath) ?? ""),
    s1: Number(getByPath(r, s1.path) ?? 0) || 0,
    s2: s2 ? (Number(getByPath(r, s2.path) ?? 0) || 0) : 0,
  }));
  const hasData = barInputs.some((b) => b.s1 > 0 || b.s2 > 0);
  const layout = stackedBarLayout(barInputs, { width, height: 196 });
  const hd = hover !== null ? rows[hover] : undefined;
  const hc = hover !== null ? layout.cols[hover] : undefined;
  const fmtVal = (v: number) => formatCellValue(v, sec.valueFormat || "integer").text;

  return (
    <section class={`nx-plg-card ${sec.span === "half" ? "nx-dv-span-half" : "nx-dv-span-full"}`} data-section-id={sec.id}>
      <header class="nx-plg-card-h">
        <div class="nx-dv-card-title">
          <h3>{t(sec.title)}</h3>
          {sec.description && <p class="nx-dv-card-desc">{t(sec.description)}</p>}
        </div>
        {hasData && (
          <button type="button" class="nx-btn sm ghost" aria-pressed={table} onClick={() => setTable((v) => !v)}>
            {table ? t("看图") : t("看表格")}
          </button>
        )}
      </header>
      {!rows.length || !hasData ? (
        <div class="nx-plg-empty">{t(sec.emptyText || "暂无趋势数据")}</div>
      ) : table ? (
        <div class="nx-dv-table-wrap">
          <table class="nx-dv-table">
            <thead>
              <tr>
                <th data-align="left">{t("日期")}</th>
                <th data-align="right">{t(s1.label)}</th>
                {s2 && <th data-align="right">{t(s2.label)}</th>}
                <th data-align="right">{t("合计")}</th>
              </tr>
            </thead>
            <tbody>
              {barInputs.map((b, idx) => (
                <tr key={b.x || idx}>
                  <td class="mono">{b.x}</td>
                  <td data-align="right">{fmtVal(b.s1)}</td>
                  {s2 && <td data-align="right">{fmtVal(b.s2)}</td>}
                  <td data-align="right">{fmtVal(b.s1 + b.s2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <>
          <div class="nx-dv-legend">
            <span><i class="nx-dv-sw" data-s="1" />{t(s1.label)}</span>
            {s2 && <span><i class="nx-dv-sw" data-s="2" />{t(s2.label)}</span>}
          </div>
          <div class="nx-dv-plot" ref={plotRef}>
            <svg
              class="nx-dv-svg"
              width={layout.width}
              height={layout.height}
              role="img"
              aria-label={t(sec.title)}
              data-hover={hover !== null ? "true" : undefined}
              onPointerLeave={() => setHover(null)}
            >
              {layout.ticks.map((tk) => (
                <g key={tk.v}>
                  <line class="nx-dv-grid-line" x1={layout.left} x2={layout.left + layout.plotW} y1={Math.round(tk.y) + 0.5} y2={Math.round(tk.y) + 0.5} />
                  <text class="nx-dv-axis" x={layout.left - 6} y={tk.y} dy="0.32em" text-anchor="end">{fmtAxisNum(tk.v)}</text>
                </g>
              ))}
              {layout.cols.map((c) => (
                <g key={c.xLabel || c.index} class="nx-dv-col" data-on={hover === c.index ? "true" : undefined}>
                  {c.segs.map((sg) => (
                    <path key={sg.series} class={sg.series === 1 ? "nx-dv-s1" : "nx-dv-s2"} d={barPath(c.x, sg.y, c.w, sg.h, sg.round)} />
                  ))}
                  {showBarXLabel(layout, c.index) && (
                    <text class="nx-dv-axis" x={c.cx} y={layout.baseY + 15} text-anchor="middle">{shortDayLabel(c.xLabel)}</text>
                  )}
                  <rect
                    class="nx-dv-hit"
                    x={c.slotX}
                    y={layout.top}
                    width={c.slotW}
                    height={layout.plotH}
                    tabIndex={0}
                    aria-label={`${c.xLabel}: ${t(s1.label)} ${fmtVal(barInputs[c.index]!.s1)}${s2 ? `, ${t(s2.label)} ${fmtVal(barInputs[c.index]!.s2)}` : ""}`}
                    onPointerEnter={() => setHover(c.index)}
                    onFocus={() => setHover(c.index)}
                    onBlur={() => setHover(null)}
                  />
                </g>
              ))}
              <line class="nx-dv-base" x1={layout.left} x2={layout.left + layout.plotW} y1={layout.baseY + 0.5} y2={layout.baseY + 0.5} />
            </svg>
            {hd && hc && (
              <div class="nx-dv-tip" aria-hidden="true" style={{ left: `${Math.min(Math.max(hc.cx, 92), layout.width - 92)}px` }}>
                <div class="nx-dv-tip-h mono">{hc.xLabel}</div>
                <div><i class="nx-dv-key" data-s="1" /><b>{fmtVal(barInputs[hc.index]!.s1)}</b> {t(s1.label)}</div>
                {s2 && <div><i class="nx-dv-key" data-s="2" /><b>{fmtVal(barInputs[hc.index]!.s2)}</b> {t(s2.label)}</div>}
                {sec.tooltipSubPath && getByPath(hd, sec.tooltipSubPath) && (
                  <div class="nx-dv-tip-sub">{String(getByPath(hd, sec.tooltipSubPath))}</div>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function BarListSection({ sec, rows }: { sec: ViewSectionSpec; rows: Record<string, any>[] }) {
  const [table, setTable] = useState(false);
  const [hover, setHover] = useState<string | null>(null);
  const labelPath = sec.labelPath || "label";
  const valuePath = sec.valuePath || "value";
  const maxItems = sec.maxItems || 10;
  const shown = rows.slice(0, maxItems);
  const maxVal = Math.max(1, ...shown.map((r) => Number(getByPath(r, valuePath) ?? 0) || 0));

  return (
    <section class={`nx-plg-card ${sec.span === "half" ? "nx-dv-span-half" : "nx-dv-span-full"}`} data-section-id={sec.id}>
      <header class="nx-plg-card-h">
        <div class="nx-dv-card-title">
          <h3>{t(sec.title)}</h3>
          {sec.description && <p class="nx-dv-card-desc">{t(sec.description)}</p>}
        </div>
        {shown.length > 0 && (
          <button type="button" class="nx-btn sm ghost" aria-pressed={table} onClick={() => setTable((v) => !v)}>
            {table ? t("看图") : t("看表格")}
          </button>
        )}
      </header>
      {shown.length === 0 ? (
        <div class="nx-plg-empty">{t(sec.emptyText || "暂无数据")}</div>
      ) : table ? (
        <div class="nx-dv-table-wrap">
          <table class="nx-dv-table">
            <thead>
              <tr>
                <th data-align="left">{t("项目")}</th>
                <th data-align="right">{t("数量")}</th>
                {sec.secondaryPath && <th data-align="right">{t("占比")}</th>}
              </tr>
            </thead>
            <tbody>
              {shown.map((r, idx) => {
                const key = String(r.key || r.id || idx);
                const lbl = String(getByPath(r, labelPath) ?? "—");
                const val = formatCellValue(getByPath(r, valuePath), sec.valueFormat || "integer", r).text;
                const sub = sec.secondaryPath ? formatCellValue(getByPath(r, sec.secondaryPath), sec.secondaryFormat || "percent", r).text : "";
                return (
                  <tr key={key}>
                    <td>{t(lbl)}</td>
                    <td data-align="right">{val}</td>
                    {sec.secondaryPath && <td data-align="right">{sub}</td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <ul class="nx-dv-bars">
          {shown.map((r, idx) => {
            const key = String(r.key || r.id || idx);
            const lbl = String(getByPath(r, labelPath) ?? "—");
            const numVal = Math.max(0, Number(getByPath(r, valuePath) ?? 0) || 0);
            const valText = formatCellValue(numVal, sec.valueFormat || "integer", r).text;
            const secText = sec.secondaryPath ? formatCellValue(getByPath(r, sec.secondaryPath), sec.secondaryFormat || "percent", r).text : "";
            const pctRatio = (numVal / maxVal).toFixed(4);
            return (
              <li
                key={key}
                class="nx-dv-bar-row"
                data-on={hover === key ? "true" : undefined}
                tabIndex={0}
                onPointerEnter={() => setHover(key)}
                onPointerLeave={() => setHover(null)}
                onFocus={() => setHover(key)}
                onBlur={() => setHover(null)}
              >
                <span class="nx-dv-bar-lbl" title={t(lbl)}>{t(lbl)}</span>
                <span class="nx-dv-bar-track">
                  <span class="nx-dv-bar-fill" style={{ width: `calc((100% - 92px) * ${pctRatio})` }} />
                  <span class="nx-dv-bar-val">
                    <b>{valText}</b>
                    {secText && <span class="nx-dim"> ({secText})</span>}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function KvCardsSection({ sec, payload }: { sec: ViewSectionSpec; payload: Record<string, any> }) {
  const base = sec.rowsPath ? (getByPath(payload, sec.rowsPath) as Record<string, any> | undefined) ?? payload : payload;
  const items = sec.items || [];
  return (
    <section class={`nx-plg-card ${sec.span === "half" ? "nx-dv-span-half" : "nx-dv-span-full"}`} data-section-id={sec.id}>
      <header class="nx-plg-card-h">
        <div class="nx-dv-card-title">
          <h3>{t(sec.title)}</h3>
          {sec.description && <p class="nx-dv-card-desc">{t(sec.description)}</p>}
        </div>
      </header>
      {items.length === 0 ? (
        <div class="nx-plg-empty">{t(sec.emptyText || "暂无数据")}</div>
      ) : (
        <div class="nx-dv-kv-grid">
          {items.map((it, idx) => {
            const val = getByPath(base, it.path);
            const sub = it.subPath ? getByPath(base, it.subPath) : undefined;
            const toneRaw = it.tonePath ? String(getByPath(base, it.tonePath) || "") : "";
            const fmt = formatCellValue(val, it.format, base);
            return (
              <div key={`${it.path}:${idx}`} class="nx-dv-kv-item">
                <span class="nx-dv-kpi-lbl">{t(it.label)}</span>
                <strong class="nx-dv-kv-val" data-tone={toneRaw || fmt.tone}>{fmt.text}</strong>
                {sub !== undefined && sub !== null && <span class="nx-dim">{String(sub)}</span>}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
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
  const [controlValues, setControlValues] = useState<Record<string, string>>(() => defaultControlState(spec.controls));
  const [payload, setPayload] = useState<Record<string, any> | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [authBusy, setAuthBusy] = useState("");
  const [manualCallbackFor, setManualCallbackFor] = useState("");
  const [manualUrl, setManualUrl] = useState("");
  const [filterMap, setFilterMap] = useState<Record<string, string>>({});
  const [sortMap, setSortMap] = useState<Record<string, { key: string; dir: "asc" | "desc" }>>({});
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});
  const [collapsedSecs, setCollapsedSecs] = useState<Record<string, boolean>>({});
  const seqRef = useRef(0);

  // 切换不同视图时重置控件与展开态
  useEffect(() => {
    setControlValues(defaultControlState(spec.controls));
    setPayload(null);
    setErr("");
    setFilterMap({});
    setSortMap({});
    setExpandedRows({});
    setExpandedTables({});
    const initCol: Record<string, boolean> = {};
    for (const s of spec.sections || []) {
      if (s.collapsible && s.defaultCollapsed) initCol[s.id] = true;
    }
    setCollapsedSecs(initCol);
  }, [spec.id]);

  const fetchViewData = async (forceRefresh = false, overrides?: Record<string, string>) => {
    const ds = spec.dataSource;
    if (!ds) {
      setPayload({});
      setLoading(false);
      return;
    }
    const reqId = ++seqRef.current;
    const params = overrides ?? controlValues;
    setLoading(true);
    if (ds.type === "mcp") {
      const mergedArgs: Record<string, unknown> = { ...(ds.args || {}) };
      for (const [k, v] of Object.entries(params)) {
        if (v === "") continue;
        mergedArgs[k] = /^\d+$/.test(v) ? Number(v) : v;
      }
      if (forceRefresh) mergedArgs.refresh = true;
      const r = await rawPost<{ ok: boolean; data?: unknown; msg?: string }>("/api/plugins/views/mcp-data", {
        appId: ds.appId,
        toolName: ds.toolName,
        args: mergedArgs,
      });
      if (reqId !== seqRef.current) return;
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
    const [pathname, existingQuery = ""] = basePath.split("?");
    const qs = new URLSearchParams(existingQuery);
    for (const [k, v] of Object.entries(params)) {
      if (v !== "") qs.set(k, v);
    }
    if (forceRefresh) qs.set("refresh", "1");
    const qStr = qs.toString();
    const url = qStr ? `${pathname}?${qStr}` : pathname!;
    const r = await rawGet<Record<string, any>>(url);
    if (reqId !== seqRef.current) return;
    setLoading(false);
    if (!r.ok || !r.body) {
      setErr(r.message || t("视图数据加载失败"));
      return;
    }
    setErr("");
    setPayload(r.body);
  };

  const controlKey = JSON.stringify(controlValues);
  useEffect(() => {
    void fetchViewData(false, controlValues);
  }, [spec.id, JSON.stringify(spec.dataSource), controlKey]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const ch = new BroadcastChannel("ownward-oauth");
    ch.onmessage = (ev) => {
      if (ev?.data?.type === "ownward-oauth-complete" && ev.data.ok && spec.connectors?.includes(ev.data.appId)) {
        setManualCallbackFor((id) => id === ev.data.appId ? "" : id);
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
  const rangeText = typeof payload?.from === "string" && typeof payload?.to === "string" && payload.from && payload.to
    ? t("{0} 至 {1}", payload.from, payload.to)
    : "";
  const allConnectorsOffline =
    boundConnectors.length > 0 &&
    boundConnectors.every((a) => a.status !== "connected") &&
    Number(payload?.totals?.connectedCount ?? 1) === 0;
  const cleanDesc = (spec.description || t("声明式自定义数据视图")).replace(/[。.]\s*$/, "");

  const toggleSort = (secId: string, colKey: string) => {
    setSortMap((prev) => {
      const cur = prev[secId];
      if (!cur || cur.key !== colKey) return { ...prev, [secId]: { key: colKey, dir: "desc" } };
      return { ...prev, [secId]: { key: colKey, dir: cur.dir === "desc" ? "asc" : "desc" } };
    });
  };

  const openInternal = (e: Event, href: string) => {
    e.preventDefault();
    e.stopPropagation();
    const target = parseRoute(href);
    navigate(target);
  };

  return (
    <div class="nx-dv">
      <div class="nx-dv-bar">
        <div class="nx-dv-meta">
          {spec.controls && spec.controls.length > 0 ? (
            <div class="nx-dv-controls">
              {spec.controls.map((ctl) => {
                const cur = controlValues[ctl.param] ?? ctl.defaultValue;
                return (
                  <div key={ctl.id} class="nx-segctl" role="group" aria-label={t(ctl.label || ctl.param)}>
                    {ctl.options.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={cur === opt.value}
                        data-on={cur === opt.value ? "true" : undefined}
                        data-control={ctl.param}
                        data-value={opt.value}
                        onClick={() => setControlValues((prev) => ({ ...prev, [ctl.param]: opt.value }))}
                      >
                        {t(opt.label)}
                      </button>
                    ))}
                  </div>
                );
              })}
              {rangeText && <span class="nx-dim mono">{rangeText}</span>}
            </div>
          ) : (
            <span>{cleanDesc}</span>
          )}
        </div>
        <div class="nx-dv-bar-r">
          {spec.actions && spec.actions.length > 0 && (
            <div class="nx-dv-actions">
              {spec.actions.map((act) => {
                const href = safeInternalRoute(act.route);
                if (!href) return null;
                return (
                  <a
                    key={act.route}
                    class="nx-btn sm ghost nx-dv-act-link"
                    href={href}
                    onClick={(e) => openInternal(e, href)}
                  >
                    {t(act.label)} ›
                  </a>
                );
              })}
            </div>
          )}
          {updatedAt && <span class="nx-dim">{t("更新于")} {ageText(updatedAt, Date.now(), t) || formatTime(updatedAt)}</span>}
          <button type="button" class="nx-btn sm ghost" disabled={loading} onClick={() => void fetchViewData(true)}>
            <RefreshIcon spin={loading} />
            <span>{loading ? t("刷新中…") : t("刷新数据")}</span>
          </button>
        </div>
      </div>

      {spec.controls && spec.controls.length > 0 && cleanDesc && (
        <p class="nx-dv-subdesc">{cleanDesc}</p>
      )}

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
        <div class="nx-dv-body" data-stale={loading ? "true" : undefined} aria-busy={loading ? "true" : undefined}>
          {Array.isArray(spec.metrics) && spec.metrics.length > 0 && (
            <section class="nx-dv-kpis">
              {spec.metrics.map((m) => {
                const rawVal = getByPath(payload, m.path);
                const formatted = allConnectorsOffline && Number(rawVal || 0) === 0
                  ? { text: "—" }
                  : formatCellValue(rawVal, m.format, payload);
                const sub = m.subPath ? getByPath(payload, m.subPath) : undefined;
                const tone = m.tonePath ? String(getByPath(payload, m.tonePath) || "") : formatted.tone;
                return (
                  <div key={m.id} class="nx-dv-kpi" data-metric-id={m.id}>
                    <span class="nx-dv-kpi-lbl">{t(m.label)}</span>
                    <strong class="nx-dv-kpi-val" data-tone={tone || undefined}>{formatted.text}</strong>
                    {sub !== undefined && sub !== null && String(sub) !== "" && <span class="nx-dv-kpi-sub">{String(sub)}</span>}
                  </div>
                );
              })}
            </section>
          )}

          <div class="nx-dv-grid">
            {(spec.sections || []).map((sec) => {
              const rawRows = getByPath(payload, sec.rowsPath);
              const spanClass = sec.span === "half" ? "nx-dv-span-half" : "nx-dv-span-full";
              const isCollapsed = !!collapsedSecs[sec.id];

              if (sec.type === "json") {
                return (
                  <section key={sec.id} class={`nx-plg-card ${spanClass}`} data-section-id={sec.id}>
                    <header class="nx-plg-card-h">
                      <div class="nx-dv-card-title">
                        <h3>{t(sec.title)}</h3>
                        {sec.description && <p class="nx-dv-card-desc">{t(sec.description)}</p>}
                      </div>
                    </header>
                    <pre class="nx-dv-json">{JSON.stringify(rawRows ?? payload, null, 2)}</pre>
                  </section>
                );
              }

              if (sec.type === "kv-cards") {
                return <KvCardsSection key={sec.id} sec={sec} payload={payload} />;
              }

              const rows = Array.isArray(rawRows) ? rawRows as Record<string, any>[] : [];

              if (sec.type === "trend-bars") {
                return <TrendBarsSection key={sec.id} sec={sec} rows={rows} />;
              }

              if (sec.type === "bar-list") {
                return <BarListSection key={sec.id} sec={sec} rows={rows} />;
              }

              if (sec.type === "account-cards") {
                return (
                  <section key={sec.id} class={`nx-plg-card ${spanClass}`} data-section-id={sec.id}>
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

              // table 区块（支持筛选、列排序、展开子行、折叠截断）
              const curFilterKey = filterMap[sec.id] || sec.filters?.[0]?.key || "all";
              const activeFilter = sec.filters?.find((f) => f.key === curFilterKey);
              let filteredRows = rows.filter((row) => {
                if (!activeFilter || (!activeFilter.field && activeFilter.equals === undefined && activeFilter.gt === undefined)) return true;
                const v = getByPath(row, activeFilter.field);
                if (activeFilter.equals !== undefined && v !== activeFilter.equals) return false;
                if (activeFilter.gt !== undefined && !(Number(v) > activeFilter.gt)) return false;
                return true;
              });

              const cols = sec.columns || [];
              const sortState = sortMap[sec.id] ?? (sec.defaultSortKey ? { key: sec.defaultSortKey, dir: sec.defaultSortDir || "desc" } : undefined);
              if (sortState) {
                const sortCol = cols.find((c) => c.key === sortState.key);
                if (sortCol) {
                  const dir = sortState.dir === "asc" ? 1 : -1;
                  filteredRows = [...filteredRows].sort((a, b) => {
                    const av = getByPath(a, sortCol.path);
                    const bv = getByPath(b, sortCol.path);
                    if (av == null && bv == null) return 0;
                    if (av == null) return 1;
                    if (bv == null) return -1;
                    if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
                    return String(av).localeCompare(String(bv)) * dir;
                  });
                }
              }

              const limit = sec.maxRows && !expandedTables[sec.id] ? sec.maxRows : filteredRows.length;
              const visibleRows = filteredRows.slice(0, limit);
              const hiddenCount = filteredRows.length - visibleRows.length;

              return (
                <section key={sec.id} class={`nx-plg-card ${spanClass}`} data-section-id={sec.id}>
                  <header class="nx-plg-card-h">
                    <div class="nx-dv-card-title">
                      <h3>{t(sec.title)}</h3>
                      {sec.description && <p class="nx-dv-card-desc">{t(sec.description)}</p>}
                    </div>
                    <div class="nx-dv-card-acts">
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
                      {sec.collapsible && (
                        <button
                          type="button"
                          class="nx-btn sm ghost"
                          aria-expanded={!isCollapsed}
                          onClick={() => setCollapsedSecs({ ...collapsedSecs, [sec.id]: !isCollapsed })}
                        >
                          {isCollapsed ? t("展开") : t("收起")}
                        </button>
                      )}
                    </div>
                  </header>
                  {!isCollapsed && (
                    filteredRows.length === 0 ? (
                      <div class="nx-plg-empty">
                        {allConnectorsOffline ? t("连接上方券商账户后自动同步实时持仓明细") : t(sec.emptyText || "暂无记录")}
                      </div>
                    ) : (
                      <>
                        <div class="nx-dv-table-wrap">
                          <table class="nx-dv-table">
                            <thead>
                              <tr>
                                {cols.map((c) => {
                                  const activeSort = sortState?.key === c.key ? sortState.dir : undefined;
                                  return (
                                    <th
                                      key={c.key}
                                      data-align={c.align || "left"}
                                      aria-sort={activeSort ? (activeSort === "asc" ? "ascending" : "descending") : undefined}
                                    >
                                      {c.sortable ? (
                                        <button
                                          type="button"
                                          class="nx-dv-sort-btn"
                                          data-active={activeSort ? "true" : undefined}
                                          onClick={() => toggleSort(sec.id, c.key)}
                                        >
                                          <span>{t(c.label)}</span>
                                          <span class="nx-dv-sort-ind" aria-hidden="true">
                                            {activeSort === "asc" ? "↑" : activeSort === "desc" ? "↓" : "↕"}
                                          </span>
                                        </button>
                                      ) : (
                                        t(c.label)
                                      )}
                                    </th>
                                  );
                                })}
                              </tr>
                            </thead>
                            <tbody>
                              {visibleRows.map((row, rIdx) => {
                                const rowKey = `${sec.id}:${String(row.underlying || row.symbol || row.taskId || row.roleId || row.jobId || row.name || row.key || row.id || rIdx)}`;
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
                                        if (c.format === "statusBadge") {
                                          const stKey = String(raw ?? "");
                                          const mapped = c.statusMap?.[stKey];
                                          const label = mapped ? t(mapped.label) : (stKey || "—");
                                          const tone = mapped?.tone || "idle";
                                          return (
                                            <td key={c.key} data-align={c.align || "left"}>
                                              <span class="nx-plg-status" data-tone={tone}>
                                                <i />
                                                {label}
                                              </span>
                                            </td>
                                          );
                                        }
                                        const cell = formatCellValue(raw, c.format, row, c.currencyPath);
                                        const routeHref = c.format === "routeLink" && c.routePath
                                          ? safeInternalRoute(getByPath(row, c.routePath))
                                          : null;
                                        return (
                                          <td key={c.key} data-align={c.align || "left"} data-tone={cell.tone}>
                                            <div class="nx-dv-cell-main">
                                              {cIdx === 0 && expandable && <span class="nx-dv-caret" aria-hidden="true">{open ? "▾" : "▸"}</span>}
                                              {routeHref ? (
                                                <a class="nx-dv-link" href={routeHref} onClick={(e) => openInternal(e, routeHref)}>
                                                  {cell.text}
                                                </a>
                                              ) : (
                                                <span>{cell.text}</span>
                                              )}
                                            </div>
                                            {sub !== undefined && sub !== null && String(sub) !== "" && String(sub) !== String(raw) && (
                                              <div class="nx-dv-cell-sub">{String(sub)}</div>
                                            )}
                                          </td>
                                        );
                                      })}
                                    </tr>
                                    {expandable && open && (subRows as Record<string, any>[]).map((leg, lIdx) => (
                                      <tr key={`${rowKey}:leg:${lIdx}`} class="nx-dv-subrow">
                                        <td colSpan={Math.max(1, cols.length)}>
                                          {sec.subColumns && sec.subColumns.length > 0 ? (
                                            <div class="nx-dv-leg">
                                              {sec.subColumns.map((sc) => {
                                                const v = formatCellValue(getByPath(leg, sc.path), sc.format, leg, sc.currencyPath);
                                                return (
                                                  <span key={sc.key} data-tone={v.tone}>
                                                    <span class="nx-dim">{t(sc.label)}</span> {v.text}
                                                  </span>
                                                );
                                              })}
                                            </div>
                                          ) : (
                                            <div class="nx-dv-leg">
                                              <span class="nx-plg-chip">{String(leg.brokerName || leg.brokerId || "")}</span>
                                              <b>{String(leg.displaySymbol || leg.symbol || "")}</b>
                                              <span class="nx-dim">{leg.assetClass === "option" ? t("期权") : leg.assetClass === "fund" ? t("基金") : t("正股")} · {t("数量")} {Number(leg.quantity || 0)}</span>
                                              <span class="nx-dim">{t("成本")} {fmtMoney(Number(leg.avgCost || 0), String(leg.currency || "USD"))}</span>
                                              <span class="nx-dim">{t("现价")} {fmtMoney(Number(leg.marketPrice || 0), String(leg.currency || "USD"))}</span>
                                              <span>{t("市值")} {fmtMoney(Number(leg.marketValueUsd || 0), "USD")}</span>
                                              <span data-tone={Number(leg.unrealizedPnlUsd || 0) > 0.004 ? "pos" : Number(leg.unrealizedPnlUsd || 0) < -0.004 ? "neg" : undefined}>
                                                {fmtMoney(Number(leg.unrealizedPnlUsd || 0), "USD", true)}
                                              </span>
                                            </div>
                                          )}
                                        </td>
                                      </tr>
                                    ))}
                                  </Fragment>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                        {(hiddenCount > 0 || (sec.maxRows && expandedTables[sec.id] && filteredRows.length > sec.maxRows)) && (
                          <div class="nx-dv-table-foot">
                            <button
                              type="button"
                              class="nx-btn sm ghost"
                              onClick={() => setExpandedTables({ ...expandedTables, [sec.id]: !expandedTables[sec.id] })}
                            >
                              {hiddenCount > 0 ? t("展开其余 {0} 项", hiddenCount) : t("收起列表")}
                            </button>
                          </div>
                        )}
                      </>
                    )
                  )}
                </section>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
