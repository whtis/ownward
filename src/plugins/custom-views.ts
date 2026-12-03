// 插件与用户自定义功能视图（Custom Views）注册表与持久化：
// - 支持三种标准视图类型：
//   1. `declarative`：纯 JSON 声明式数据看板（可绑定内部只读 API 如 `/api/portfolio` 或任意只读 MCP 工具，配指标卡、过滤表、券商/连接器授权栏）；
//   2. `iframe`：嵌入本地标准插件自带 Web 面板（如 Content Studio `http://127.0.0.1:4521` 或 `/api/plugins/<id>/...`）；
//   3. `sources`：内置「消息与外部会话」（原一级「来源」Tab 合并入插件中心，同样支持按需固定回左侧栏）。
// - 「资产总览（portfolio）」不再硬编码为内核一级路由，而是作为首个 `declarative` 种子视图提供，支持编辑定义、启停与一键固定到左侧导航栏。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { DATA } from "../util.ts";

export type CustomViewIcon = "chart" | "wallet" | "send" | "globe" | "layers" | "terminal" | "sparkles" | "table";
export type CustomViewKind = "declarative" | "iframe" | "sources";
export type CustomViewOrigin = "seed" | "plugin" | "user";

export interface ViewDataSource {
  type: "http" | "mcp";
  /** type === "http" 时必填，限定站内 `/api/...` 只读路径 */
  path?: string;
  /** type === "mcp" 时必填：远程连接器 appId（如 ibkr / longbridge）或 `"local"`（本地插件注册的 agent 工具） */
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
  icon: CustomViewIcon;
  kind: CustomViewKind;
  origin: CustomViewOrigin;
  pluginId?: string;
  enabled: boolean;
  pinned: boolean;
  iframeUrl?: string;
  connectors?: string[];
  dataSource?: ViewDataSource;
  metrics?: ViewMetricSpec[];
  sections?: ViewSectionSpec[];
}

export interface PinnedViewSummary {
  id: string;
  name: string;
  shortName: string;
  icon: CustomViewIcon;
}

interface StoredViewOverride {
  enabled?: boolean;
  pinned?: boolean;
  spec?: CustomViewSpec;
}

interface StoredViewsFile {
  overrides: Record<string, StoredViewOverride>;
  userViews: CustomViewSpec[];
}

const VIEW_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const RESERVED_VIEW_IDS = new Set(["installed", "views", "new"]);
const VALID_ICONS = new Set<CustomViewIcon>(["chart", "wallet", "send", "globe", "layers", "terminal", "sparkles", "table"]);

export const PORTFOLIO_SEED_VIEW: CustomViewSpec = {
  id: "portfolio",
  name: "资产总览",
  shortName: "资产",
  description: "聚合 IBKR 盈透证券与长桥证券双账户只读净值、多币种现金及跨券商股票/期权合并持仓。",
  icon: "wallet",
  kind: "declarative",
  origin: "seed",
  enabled: true,
  pinned: false,
  connectors: ["ibkr", "longbridge"],
  dataSource: {
    type: "http",
    path: "/api/portfolio",
  },
  metrics: [
    { id: "net-worth", label: "总净资产 (USD)", path: "totals.netWorthUsd", format: "usd" },
    { id: "market-val", label: "持仓总市值", path: "totals.marketValueUsd", format: "usd" },
    { id: "cash", label: "现金合计", path: "totals.cashUsd", format: "usd" },
    { id: "upnl", label: "未实现盈亏", path: "totals.unrealizedPnlUsd", format: "signedUsd" },
  ],
  sections: [
    {
      id: "accounts",
      title: "券商账户净值与现金构成",
      type: "account-cards",
      rowsPath: "accounts",
      emptyText: "尚未连接券商账户，请在上方点击「连接账户」完成只读 OAuth 授权。",
    },
    {
      id: "holdings",
      title: "跨券商合并持仓",
      type: "table",
      rowsPath: "groups",
      subRowsPath: "legs",
      emptyText: "当前已连接账户暂无股票或期权持仓",
      filters: [
        { key: "all", label: "全部" },
        { key: "us", label: "美股", field: "market", equals: "US" },
        { key: "hk", label: "港股", field: "market", equals: "HK" },
        { key: "options", label: "含期权", field: "hasOptions", equals: true },
      ],
      columns: [
        { key: "underlying", label: "标的", path: "underlying", subPath: "name", align: "left", format: "text" },
        { key: "brokers", label: "账户分布", path: "brokers", align: "left", format: "badges" },
        { key: "equityQty", label: "正股数量", path: "equityQuantity", align: "right", format: "number" },
        { key: "optQty", label: "期权合约(张)", path: "optionContracts", align: "right", format: "number" },
        { key: "mv", label: "合并市值 (USD)", path: "marketValueUsd", align: "right", format: "usd" },
        { key: "weight", label: "仓位占比", path: "weightPct", align: "right", format: "percent" },
        { key: "pnl", label: "未实现盈亏", path: "unrealizedPnlUsd", align: "right", format: "signedUsd" },
      ],
    },
  ],
};

export const SOURCES_SEED_VIEW: CustomViewSpec = {
  id: "sources",
  name: "消息与外部会话",
  shortName: "来源",
  description: "查看飞书消息流、追踪或接管本机 Claude / Codex / AGY 外部终端会话，以及检索系统通知流。",
  icon: "send",
  kind: "sources",
  origin: "seed",
  enabled: true,
  pinned: false,
};

const SEED_VIEWS: readonly CustomViewSpec[] = [PORTFOLIO_SEED_VIEW, SOURCES_SEED_VIEW];

function viewsFilePath(dataRoot = DATA): string {
  return join(dataRoot, "plugins", "custom-views.json");
}

function readStoredViews(dataRoot = DATA): StoredViewsFile {
  const f = viewsFilePath(dataRoot);
  if (!existsSync(f)) return { overrides: {}, userViews: [] };
  try {
    const raw = JSON.parse(readFileSync(f, "utf8"));
    const overrides = raw?.overrides && typeof raw.overrides === "object" && !Array.isArray(raw.overrides)
      ? raw.overrides as Record<string, StoredViewOverride>
      : {};
    const userViews = Array.isArray(raw?.userViews) ? raw.userViews as CustomViewSpec[] : [];
    return { overrides, userViews };
  } catch {
    return { overrides: {}, userViews: [] };
  }
}

function writeStoredViews(store: StoredViewsFile, dataRoot = DATA): void {
  const dir = join(dataRoot, "plugins");
  mkdirSync(dir, { recursive: true });
  const f = viewsFilePath(dataRoot);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n");
  renameSync(tmp, f);
}

function sanitizeIframeUrl(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) throw new Error("缺少页面地址 iframeUrl");
  if (s.startsWith("/api/plugins/")) return s;
  let parsed: URL;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error("页面地址必须是合法的 http(s) URL 或 /api/plugins/... 路径");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("页面地址仅允许 http 或 https 协议");
  }
  return parsed.toString();
}

function sanitizeDataSource(raw: unknown): ViewDataSource {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("声明式视图缺少 dataSource 配置");
  }
  const r = raw as Record<string, unknown>;
  if (r.type === "mcp") {
    const appId = typeof r.appId === "string" ? r.appId.trim() : "";
    const toolName = typeof r.toolName === "string" ? r.toolName.trim() : "";
    if (!appId || !toolName) throw new Error("MCP 数据源需填写 appId 与 toolName");
    const args = r.args && typeof r.args === "object" && !Array.isArray(r.args) ? r.args as Record<string, unknown> : undefined;
    return { type: "mcp", appId, toolName, ...(args ? { args } : {}) };
  }
  const path = typeof r.path === "string" ? r.path.trim() : "";
  if (!path.startsWith("/api/") || path.includes("..")) {
    throw new Error("HTTP 数据源路径必须以 /api/ 开头");
  }
  return { type: "http", path };
}

export function validateCustomViewInput(raw: Record<string, unknown>, origin: CustomViewOrigin = "user", pluginId?: string): CustomViewSpec {
  const id = String(raw.id || "").trim().toLowerCase();
  if (!VIEW_ID_RE.test(id)) {
    throw new Error("视图 ID 仅允许小写字母、数字与连字符（2–40 字符）");
  }
  if (RESERVED_VIEW_IDS.has(id)) {
    throw new Error(`视图 ID "${id}" 为系统保留名`);
  }
  const name = String(raw.name || "").trim().slice(0, 60);
  if (!name) throw new Error("缺少视图名称 name");
  const shortName = (typeof raw.shortName === "string" && raw.shortName.trim() ? raw.shortName.trim() : name).slice(0, 6);
  const description = typeof raw.description === "string" ? raw.description.trim().slice(0, 240) : "";
  const iconRaw = String(raw.icon || "layers") as CustomViewIcon;
  const icon: CustomViewIcon = VALID_ICONS.has(iconRaw) ? iconRaw : "layers";
  const kind: CustomViewKind = raw.kind === "iframe" ? "iframe" : raw.kind === "sources" ? "sources" : "declarative";
  const enabled = raw.enabled !== false;
  const pinned = raw.pinned === true;

  if (kind === "sources") {
    return { id, name, shortName, description, icon, kind, origin, ...(pluginId ? { pluginId } : {}), enabled, pinned };
  }
  if (kind === "iframe") {
    const iframeUrl = sanitizeIframeUrl(raw.iframeUrl);
    return { id, name, shortName, description, icon, kind, origin, ...(pluginId ? { pluginId } : {}), enabled, pinned, iframeUrl };
  }

  const dataSource = sanitizeDataSource(raw.dataSource);
  const connectors = Array.isArray(raw.connectors)
    ? [...new Set(raw.connectors.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim().toLowerCase()))]
    : undefined;
  const metrics: ViewMetricSpec[] = Array.isArray(raw.metrics)
    ? raw.metrics
        .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
        .slice(0, 12)
        .map((m, idx) => ({
          id: typeof m.id === "string" && m.id.trim() ? m.id.trim() : `m-${idx + 1}`,
          label: String(m.label || m.path || `指标 ${idx + 1}`).trim().slice(0, 40),
          path: String(m.path || "").trim(),
          ...(typeof m.subPath === "string" && m.subPath.trim() ? { subPath: m.subPath.trim() } : {}),
          ...(typeof m.format === "string" ? { format: m.format as ViewMetricSpec["format"] } : {}),
        }))
        .filter((m) => !!m.path)
    : [];

  const sections: ViewSectionSpec[] = Array.isArray(raw.sections)
    ? raw.sections
        .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
        .slice(0, 8)
        .map((s, idx) => {
          const type: ViewSectionSpec["type"] = s.type === "account-cards" ? "account-cards" : s.type === "json" ? "json" : "table";
          const columns: ViewColumnSpec[] | undefined = Array.isArray(s.columns)
            ? s.columns
                .filter((c): c is Record<string, unknown> => !!c && typeof c === "object" && typeof c.path === "string")
                .slice(0, 14)
                .map((c, cIdx) => ({
                  key: typeof c.key === "string" && c.key.trim() ? c.key.trim() : `col-${cIdx + 1}`,
                  label: String(c.label || c.path || "").trim().slice(0, 40),
                  path: String(c.path || "").trim(),
                  ...(typeof c.subPath === "string" && c.subPath.trim() ? { subPath: c.subPath.trim() } : {}),
                  ...(c.align === "right" ? { align: "right" as const } : { align: "left" as const }),
                  ...(typeof c.format === "string" ? { format: c.format as ViewColumnSpec["format"] } : {}),
                  ...(typeof c.currencyPath === "string" && c.currencyPath.trim() ? { currencyPath: c.currencyPath.trim() } : {}),
                }))
            : undefined;
          const filters: ViewFilterSpec[] | undefined = Array.isArray(s.filters)
            ? s.filters
                .filter((f): f is Record<string, unknown> => !!f && typeof f === "object" && typeof f.label === "string")
                .slice(0, 8)
                .map((f, fIdx) => ({
                  key: typeof f.key === "string" && f.key.trim() ? f.key.trim() : `f-${fIdx + 1}`,
                  label: String(f.label).trim().slice(0, 24),
                  ...(typeof f.field === "string" && f.field.trim() ? { field: f.field.trim() } : {}),
                  ...(f.equals !== undefined ? { equals: f.equals as string | number | boolean } : {}),
                  ...(typeof f.gt === "number" ? { gt: f.gt } : {}),
                }))
            : undefined;
          return {
            id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : `sec-${idx + 1}`,
            title: String(s.title || `区块 ${idx + 1}`).trim().slice(0, 60),
            type,
            rowsPath: typeof s.rowsPath === "string" ? s.rowsPath.trim() : "",
            ...(typeof s.subRowsPath === "string" && s.subRowsPath.trim() ? { subRowsPath: s.subRowsPath.trim() } : {}),
            ...(typeof s.emptyText === "string" && s.emptyText.trim() ? { emptyText: s.emptyText.trim().slice(0, 140) } : {}),
            ...(filters?.length ? { filters } : {}),
            ...(columns?.length ? { columns } : {}),
          };
        })
    : [];

  return {
    id,
    name,
    shortName,
    description,
    icon,
    kind: "declarative",
    origin,
    ...(pluginId ? { pluginId } : {}),
    enabled,
    pinned,
    ...(connectors?.length ? { connectors } : {}),
    dataSource,
    ...(metrics.length ? { metrics } : {}),
    ...(sections.length ? { sections } : {}),
  };
}

export function listCustomViews(
  pluginContributed: readonly CustomViewSpec[] = [],
  dataRoot = DATA,
): { views: CustomViewSpec[]; pinned: PinnedViewSummary[] } {
  const store = readStoredViews(dataRoot);
  const byId = new Map<string, CustomViewSpec>();

  for (const seed of SEED_VIEWS) {
    const ov = store.overrides[seed.id];
    const base = ov?.spec ? { ...ov.spec, id: seed.id, origin: "seed" as const } : structuredClone(seed);
    if (typeof ov?.enabled === "boolean") base.enabled = ov.enabled;
    if (typeof ov?.pinned === "boolean") base.pinned = ov.pinned;
    byId.set(seed.id, base);
  }

  for (const pv of pluginContributed) {
    if (byId.has(pv.id)) continue;
    const ov = store.overrides[pv.id];
    const merged: CustomViewSpec = {
      ...(ov?.spec ? { ...ov.spec, id: pv.id, origin: "plugin" as const, pluginId: pv.pluginId } : pv),
      enabled: typeof ov?.enabled === "boolean" ? ov.enabled : pv.enabled,
      pinned: typeof ov?.pinned === "boolean" ? ov.pinned : pv.pinned,
    };
    byId.set(pv.id, merged);
  }

  for (const uv of store.userViews) {
    if (!uv || typeof uv.id !== "string" || byId.has(uv.id)) continue;
    const ov = store.overrides[uv.id];
    byId.set(uv.id, {
      ...uv,
      origin: "user",
      enabled: typeof ov?.enabled === "boolean" ? ov.enabled : uv.enabled !== false,
      pinned: typeof ov?.pinned === "boolean" ? ov.pinned : uv.pinned === true,
    });
  }

  const views = [...byId.values()];
  const pinned: PinnedViewSummary[] = views
    .filter((v) => v.enabled && v.pinned)
    .map((v) => ({ id: v.id, name: v.name, shortName: v.shortName, icon: v.icon }));
  return { views, pinned };
}

export function upsertCustomView(
  raw: Record<string, unknown>,
  pluginContributed: readonly CustomViewSpec[] = [],
  dataRoot = DATA,
): { views: CustomViewSpec[]; pinned: PinnedViewSummary[]; saved: CustomViewSpec } {
  const store = readStoredViews(dataRoot);
  const id = String(raw.id || "").trim().toLowerCase();
  const seed = SEED_VIEWS.find((s) => s.id === id);
  const pluginView = pluginContributed.find((p) => p.id === id);

  if (seed || pluginView) {
    const prevOv = store.overrides[id] || {};
    const baseOrigin: CustomViewOrigin = seed ? "seed" : "plugin";
    const validated = validateCustomViewInput(
      { ...(seed || pluginView), ...prevOv.spec, ...raw, id },
      baseOrigin,
      pluginView?.pluginId,
    );
    store.overrides[id] = {
      enabled: validated.enabled,
      pinned: validated.pinned,
      spec: validated,
    };
    writeStoredViews(store, dataRoot);
    const next = listCustomViews(pluginContributed, dataRoot);
    return { ...next, saved: next.views.find((v) => v.id === id) || validated };
  }

  const idx = store.userViews.findIndex((u) => u.id === id);
  const existing = idx >= 0 ? store.userViews[idx] : undefined;
  const validated = validateCustomViewInput({ ...existing, ...raw, id }, "user");
  if (idx >= 0) store.userViews[idx] = validated;
  else store.userViews.push(validated);
  if (store.overrides[id]) {
    store.overrides[id] = { enabled: validated.enabled, pinned: validated.pinned };
  }
  writeStoredViews(store, dataRoot);
  const next = listCustomViews(pluginContributed, dataRoot);
  return { ...next, saved: next.views.find((v) => v.id === id) || validated };
}

export function setCustomViewPinned(
  id: string,
  pinned: boolean,
  pluginContributed: readonly CustomViewSpec[] = [],
  dataRoot = DATA,
): { views: CustomViewSpec[]; pinned: PinnedViewSummary[] } {
  const cleanId = id.trim().toLowerCase();
  const current = listCustomViews(pluginContributed, dataRoot).views.find((v) => v.id === cleanId);
  if (!current) throw new Error(`未找到自定义视图: ${cleanId}`);
  const store = readStoredViews(dataRoot);
  store.overrides[cleanId] = { ...(store.overrides[cleanId] || {}), pinned };
  const userIdx = store.userViews.findIndex((u) => u.id === cleanId);
  if (userIdx >= 0) store.userViews[userIdx] = { ...store.userViews[userIdx]!, pinned };
  writeStoredViews(store, dataRoot);
  return listCustomViews(pluginContributed, dataRoot);
}

export function setCustomViewEnabled(
  id: string,
  enabled: boolean,
  pluginContributed: readonly CustomViewSpec[] = [],
  dataRoot = DATA,
): { views: CustomViewSpec[]; pinned: PinnedViewSummary[] } {
  const cleanId = id.trim().toLowerCase();
  const current = listCustomViews(pluginContributed, dataRoot).views.find((v) => v.id === cleanId);
  if (!current) throw new Error(`未找到自定义视图: ${cleanId}`);
  const store = readStoredViews(dataRoot);
  store.overrides[cleanId] = { ...(store.overrides[cleanId] || {}), enabled };
  const userIdx = store.userViews.findIndex((u) => u.id === cleanId);
  if (userIdx >= 0) store.userViews[userIdx] = { ...store.userViews[userIdx]!, enabled };
  writeStoredViews(store, dataRoot);
  return listCustomViews(pluginContributed, dataRoot);
}

export function removeOrResetCustomView(
  id: string,
  pluginContributed: readonly CustomViewSpec[] = [],
  dataRoot = DATA,
): { ok: boolean; reset: boolean; views: CustomViewSpec[]; pinned: PinnedViewSummary[] } {
  const cleanId = id.trim().toLowerCase();
  const store = readStoredViews(dataRoot);
  const isBuiltin = SEED_VIEWS.some((s) => s.id === cleanId) || pluginContributed.some((p) => p.id === cleanId);
  if (isBuiltin) {
    delete store.overrides[cleanId];
    writeStoredViews(store, dataRoot);
    return { ok: true, reset: true, ...listCustomViews(pluginContributed, dataRoot) };
  }
  const before = store.userViews.length;
  store.userViews = store.userViews.filter((u) => u.id !== cleanId);
  delete store.overrides[cleanId];
  if (store.userViews.length === before) {
    return { ok: false, reset: false, ...listCustomViews(pluginContributed, dataRoot) };
  }
  writeStoredViews(store, dataRoot);
  return { ok: true, reset: false, ...listCustomViews(pluginContributed, dataRoot) };
}
