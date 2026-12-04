// IBKR + 长桥（Longbridge）双账户只读资产聚合层：
// 1. 并发调用已授权的远程 MCP 连接器（`ibkr`、`longbridge`），在代码层确定性完成：
//    - 多币种折算（USD 基准 + HKD / CNY / SGD / EUR / GBP / JPY，优先采用柜台返回的汇率，兜底内置参考汇率）
//    - 股票与期权合约归一化（统一美股代码、港股 5 位代码、OCC 与长桥期权符号，提取底层正股 `underlying`）
//    - 跨券商同标的合并敞口（正股股数、期权张数、合并市值、总净值占比、未实现盈亏）
// 2. 单边容错与快照降级：任一券商未连接或令牌过期时绝不拖垮整页，展示另一家实时数据并标注过期账户的上次快照时间。
// 3. 自动将双账户持仓标的写入 `data/portfolio/held-symbols.json`，供 `ownup` 盘中信号扫描同时覆盖 IBKR 与长桥持仓。

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { AGENT_SESSION_KINDS, registerAgentTool } from "../agent-tool-registry.ts";
import { callRemoteMcpTool, listRemoteMcpAppStatuses, listRemoteMcpTools } from "../plugins/mcp-oauth.ts";
import type { McpToolSchema } from "../plugins/stdio-mcp.ts";
import { DATA, log } from "../util.ts";

export type BrokerId = "ibkr" | "longbridge";

export interface OptionContractMeta {
  expiry: string;
  right: "CALL" | "PUT";
  strike: number;
  multiplier: number;
}

export interface NormalizedPositionLeg {
  brokerId: BrokerId;
  brokerName: string;
  symbol: string;
  displaySymbol: string;
  underlying: string;
  ownupSymbol?: string;
  name: string;
  market: "US" | "HK" | "CN" | "OTHER";
  assetClass: "equity" | "option" | "fund";
  currency: string;
  quantity: number;
  avgCost: number;
  marketPrice: number;
  marketValue: number;
  marketValueUsd: number;
  unrealizedPnl: number;
  unrealizedPnlUsd: number;
  option?: OptionContractMeta;
}

export interface CashBreakdown {
  currency: string;
  amount: number;
  usdValue: number;
}

export interface BrokerSnapshot {
  id: BrokerId;
  name: string;
  currency: string;
  netWorth: number;
  netWorthUsd: number;
  cash: number;
  cashUsd: number;
  buyingPower?: number;
  marketValueUsd: number;
  unrealizedPnlUsd: number;
  cashByCurrency: CashBreakdown[];
  legs: NormalizedPositionLeg[];
  fetchedAt: string;
}

export interface BrokerAccountSummary {
  id: BrokerId;
  name: string;
  status: "connected" | "expired" | "disconnected" | "error";
  fromSnapshot: boolean;
  snapshotAt?: string;
  error?: string;
  currency: string;
  netWorth: number;
  netWorthUsd: number;
  cash: number;
  cashUsd: number;
  buyingPower?: number;
  marketValueUsd: number;
  unrealizedPnlUsd: number;
  cashByCurrency: CashBreakdown[];
  positionsCount: number;
}

export interface MergedUnderlyingGroup {
  underlying: string;
  name: string;
  market: "US" | "HK" | "CN" | "OTHER";
  marketValueUsd: number;
  weightPct: number;
  unrealizedPnlUsd: number;
  equityQuantity: number;
  optionContracts: number;
  hasOptions: boolean;
  brokers: BrokerId[];
  legs: NormalizedPositionLeg[];
}

export interface PortfolioOverview {
  ok: true;
  updatedAt: string;
  baseCurrency: "USD";
  fxRatesToUsd: Record<string, number>;
  totals: {
    netWorthUsd: number;
    cashUsd: number;
    marketValueUsd: number;
    unrealizedPnlUsd: number;
    connectedCount: number;
    totalBrokers: number;
  };
  accounts: BrokerAccountSummary[];
  groups: MergedUnderlyingGroup[];
  heldSymbols: string[];
}

export const DEFAULT_FX_TO_USD: Readonly<Record<string, number>> = {
  USD: 1,
  HKD: 1 / 7.78,
  CNY: 1 / 7.20,
  CNH: 1 / 7.20,
  SGD: 0.745,
  EUR: 1.06,
  GBP: 1.27,
  JPY: 1 / 152,
  CAD: 0.72,
  AUD: 0.65,
};

const BROKER_META: readonly { id: BrokerId; name: string }[] = [
  { id: "ibkr", name: "IBKR 盈透证券" },
  { id: "longbridge", name: "长桥证券 Longbridge" },
];

function num(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const cleaned = v.replace(/,/g, "").trim();
    if (!cleaned) return 0;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

const MONTH_MAP: Readonly<Record<string, string>> = {
  JAN: "01",
  FEB: "02",
  MAR: "03",
  APR: "04",
  MAY: "05",
  JUN: "06",
  JUL: "07",
  AUG: "08",
  SEP: "09",
  OCT: "10",
  NOV: "11",
  DEC: "12",
};

function normalizeCurrencyCode(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const code = v.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : undefined;
}

export function toUsd(amount: number, currency: string, fx: Record<string, number> = { ...DEFAULT_FX_TO_USD }): number {
  const code = (currency || "USD").toUpperCase().trim();
  const rate = fx[code] ?? DEFAULT_FX_TO_USD[code] ?? 1;
  return amount * rate;
}

function formatExpiry(yymmddOrYyyymmdd: string): string {
  const d = yymmddOrYyyymmdd.replace(/\D/g, "");
  if (d.length === 8) return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
  if (d.length === 6) return `20${d.slice(0, 2)}-${d.slice(2, 4)}-${d.slice(4, 6)}`;
  return yymmddOrYyyymmdd;
}

function normalizeUsEquitySymbol(raw: string): string {
  return raw.trim().toUpperCase().replace(/\.US$/, "").replace(/^([A-Z]{1,5})\s+([A-Z])$/, "$1.$2");
}

interface ParsedOptionDescriptor {
  rawUnderlying: string;
  expiry: string;
  right: "CALL" | "PUT";
  strike: number;
  multiplier?: number;
  forceUs?: boolean;
}

function parseIbkrOptionPrefix(text: string): ParsedOptionDescriptor | null {
  const s = text.trim().toUpperCase();
  if (!s) return null;

  const tail = /^(.+?)\s+(\d+(?:\.\d+)?)\s+(C|P|CALL|PUT)$/.exec(s);
  if (!tail) return null;
  const beforeStrike = tail[1]!.trim();
  const strike = Number(tail[2]);
  const right: "CALL" | "PUT" = tail[3]!.startsWith("P") ? "PUT" : "CALL";
  if (!Number.isFinite(strike) || strike <= 0) return null;

  // 1) `DEC18'26` / `DEC 18 '26` / `DEC18'2026`
  let m = /^(.+?)\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s*(\d{1,2})\s*'\s*(\d{2}|\d{4})$/.exec(beforeStrike);
  if (m) {
    const yr = m[4]!.length === 2 ? `20${m[4]}` : m[4]!;
    return { rawUnderlying: m[1]!.trim(), expiry: `${yr}-${MONTH_MAP[m[2]!]}-${m[3]!.padStart(2, "0")}`, right, strike };
  }
  // 2) `18DEC26` / `18DEC2026` / `18 DEC 26` / `18 DEC 2026`
  m = /^(.+?)\s+(\d{1,2})\s*(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s*(\d{2}|\d{4})$/.exec(beforeStrike);
  if (m) {
    const yr = m[4]!.length === 2 ? `20${m[4]}` : m[4]!;
    return { rawUnderlying: m[1]!.trim(), expiry: `${yr}-${MONTH_MAP[m[3]!]}-${m[2]!.padStart(2, "0")}`, right, strike };
  }
  // 3) `DEC182026` 或 `DEC 18 2026`
  m = /^(.+?)\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(?:(\d{2})(\d{4})|\s+(\d{1,2})\s+(\d{4}))$/.exec(beforeStrike);
  if (m) {
    const dd = (m[3] ?? m[5]!).padStart(2, "0");
    const yr = m[4] ?? m[6]!;
    return { rawUnderlying: m[1]!.trim(), expiry: `${yr}-${MONTH_MAP[m[2]!]}-${dd}`, right, strike };
  }
  // 4) `DEC2026` / `MAR2027` / `JAN2028`（IBKR MCP 常见前缀；精确到期日由方括号 OCC 补齐）
  m = /^(.+?)\s+(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s*(\d{4})$/.exec(beforeStrike);
  if (m) {
    return { rawUnderlying: m[1]!.trim(), expiry: `${m[3]}-${MONTH_MAP[m[2]!]}`, right, strike };
  }
  // 5) `2026-12-18` / `20261218` / `261218`
  m = /^(.+?)\s+(\d{4}-\d{2}-\d{2}|\d{8}|\d{6})$/.exec(beforeStrike);
  if (m) {
    return { rawUnderlying: m[1]!.trim(), expiry: formatExpiry(m[2]!), right, strike };
  }
  return null;
}

function parseOptionSymbol(raw: string): ParsedOptionDescriptor | null {
  // 1) IBKR 官方远程 MCP 带方括号 OCC 格式：`BRK B  MAR2027 440 P [BRKB  270319P00440000 100]`
  const ibkrBracket = /^(.*?)\s*\[\s*([A-Z0-9.-]{1,6})\s*(\d{6})([CP])(\d{8})(?:\s+(\d+(?:\.\d+)?))?\s*\]$/.exec(raw);
  if (ibkrBracket) {
    const [, prefix, occRoot, yymmdd, cp, strike8, multRaw] = ibkrBracket;
    const parsedPrefix = prefix ? parseIbkrOptionPrefix(prefix) : null;
    const trimmedPrefix = (prefix || "").trim();
    const classMatch = /^([A-Z]{1,5})\s+([A-Z])(?:\s|$)/.exec(trimmedPrefix);
    const fallbackRoot = classMatch && `${classMatch[1]}${classMatch[2]}` === occRoot
      ? `${classMatch[1]}.${classMatch[2]}`
      : (trimmedPrefix && !/\s{2,}/.test(trimmedPrefix) && /^[A-Z0-9.]+(?:\s+[A-Z])?$/.test(trimmedPrefix) ? trimmedPrefix : occRoot!);
    return {
      rawUnderlying: parsedPrefix?.rawUnderlying || fallbackRoot,
      expiry: formatExpiry(yymmdd!),
      right: cp === "P" ? "PUT" : "CALL",
      strike: Number(strike8) / 1000,
      multiplier: multRaw ? num(multRaw) || 100 : 100,
    };
  }

  // 2) 长桥美股期权格式：`NVDA261218C150000.US`（strike × 1000）
  const lbOpt = /^([A-Z]{1,6}(?:\.[A-Z])?)(\d{6})([CP])(\d+)\.US$/.exec(raw);
  if (lbOpt) {
    const [, root, yymmdd, cp, strikeRaw] = lbOpt;
    return {
      rawUnderlying: root!,
      expiry: formatExpiry(yymmdd!),
      right: cp === "P" ? "PUT" : "CALL",
      strike: Number(strikeRaw) / 1000,
      multiplier: 100,
      forceUs: true,
    };
  }

  // 3) 标准 OCC 期权格式：`NVDA  261218C00150000` 或 `NVDA261218C00150000`
  const occOpt = /^([A-Z]{1,6})\s*(\d{6})([CP])(\d{8})$/.exec(raw);
  if (occOpt) {
    const [, root, yymmdd, cp, strike8] = occOpt;
    return {
      rawUnderlying: root!,
      expiry: formatExpiry(yymmdd!),
      right: cp === "P" ? "PUT" : "CALL",
      strike: Number(strike8) / 1000,
      multiplier: 100,
      forceUs: true,
    };
  }

  // 4) 无方括号 IBKR 期权描述：`NVDA   DEC18'26 166 C` / `BRK B  MAR2027 440 P`
  return parseIbkrOptionPrefix(raw);
}

/** 归一化 IBKR / 长桥的股票与期权符号，提取统一的底层正股 `underlying` 与给 `ownup` 用的长桥格式代码。 */
export function normalizeInstrument(input: {
  rawSymbol: string;
  currency?: string;
  market?: string;
  assetClass?: string;
  expiry?: string;
  right?: string;
  strike?: number;
  multiplier?: number;
}): {
  displaySymbol: string;
  underlying: string;
  ownupSymbol?: string;
  market: "US" | "HK" | "CN" | "OTHER";
  assetClass: "equity" | "option" | "fund";
  option?: OptionContractMeta;
} {
  const raw = input.rawSymbol.trim().toUpperCase();
  const ccy = (input.currency || "USD").toUpperCase().trim();
  const mktHint = (input.market || "").toUpperCase();
  const assetHint = (input.assetClass || "").toUpperCase();

  // 1) 期权合约：兼容 IBKR MCP `contract_description`（含 `[OCC mult]` 或无方括号描述）、长桥期权、OCC 及显式 OPT 元数据
  const parsedOpt = parseOptionSymbol(raw);
  const isExplicitOpt = assetHint === "OPT" || assetHint === "OPTION" || assetHint === "FOP"
    || Boolean(input.strike !== undefined && input.right && input.expiry);
  if (parsedOpt || isExplicitOpt) {
    const baseRaw = (parsedOpt?.rawUnderlying || raw).trim().toUpperCase();
    const isHk = !parsedOpt?.forceUs && (ccy === "HKD" || mktHint.includes("HK") || mktHint.includes("SEHK") || /\.HK$/.test(baseRaw));
    const right: "CALL" | "PUT" = input.right
      ? (/^P/i.test(String(input.right)) ? "PUT" : "CALL")
      : (parsedOpt?.right ?? "CALL");
    const expiry = input.expiry ? formatExpiry(String(input.expiry)) : (parsedOpt?.expiry ?? "");
    const strike = input.strike !== undefined && num(input.strike) > 0
      ? num(input.strike)
      : (parsedOpt?.strike ?? num(input.strike));
    const multiplier = num(input.multiplier) || parsedOpt?.multiplier || 100;

    let underlying: string;
    let ownupSymbol: string | undefined;
    if (isHk) {
      const cleanHk = baseRaw.replace(/\.HK$/, "").split(/\s+/)[0]!;
      if (/^\d{1,5}$/.test(cleanHk)) {
        const digits = cleanHk.replace(/^0+/, "") || "0";
        underlying = `${digits.padStart(5, "0")}.HK`;
        ownupSymbol = `${digits}.HK`;
      } else {
        underlying = `${cleanHk}.HK`;
        ownupSymbol = `${cleanHk}.HK`;
      }
    } else {
      const cleanUs = normalizeUsEquitySymbol(baseRaw.replace(/\.(US|HK|SH|SZ)$/, ""));
      const baseTicker = parsedOpt || /^[A-Z][A-Z0-9.-]{0,7}$/.test(cleanUs)
        ? cleanUs
        : normalizeUsEquitySymbol(cleanUs.split(/\s+/)[0]!);
      underlying = baseTicker;
      ownupSymbol = /^[A-Z][A-Z0-9.-]{0,7}$/.test(baseTicker) ? `${baseTicker}.US` : undefined;
    }

    const cp = right === "CALL" ? "C" : "P";
    const metaParts = [expiry, strike > 0 || expiry ? `${strike}${cp}` : ""].filter(Boolean);
    return {
      displaySymbol: metaParts.length ? `${underlying} ${metaParts.join(" ")}` : underlying,
      underlying,
      ...(ownupSymbol ? { ownupSymbol } : {}),
      market: isHk ? "HK" : "US",
      assetClass: "option",
      option: { expiry, right, strike, multiplier },
    };
  }

  // 2) 港股：`700.HK` / `00700.HK` / 纯数字 + HKD
  const hkMatch = /^0*(\d{1,5})\.HK$/.exec(raw) || ((ccy === "HKD" || mktHint === "HK" || mktHint.includes("SEHK")) ? /^0*(\d{1,5})$/.exec(raw) : null);
  if (hkMatch) {
    const digits = hkMatch[1]!;
    const padded = digits.padStart(5, "0");
    return {
      displaySymbol: `${padded}.HK`,
      underlying: `${padded}.HK`,
      ownupSymbol: `${digits}.HK`,
      market: "HK",
      assetClass: assetHint === "FUND" ? "fund" : "equity",
    };
  }

  // 3) A 股：`600519.SH` / `000001.SZ`
  const cnMatch = /^(\d{6})\.(SH|SZ)$/.exec(raw);
  if (cnMatch) {
    return {
      displaySymbol: raw,
      underlying: raw,
      ownupSymbol: raw,
      market: "CN",
      assetClass: "equity",
    };
  }

  // 4) 场外基金 / 货币基金（如长桥 `UT/FD/HK0000384492`）：不误判为美股、不写入 stock 扫描符号
  if (assetHint === "FUND") {
    const market = raw.endsWith(".US") ? "US" : raw.endsWith(".HK") ? "HK" : /\.(SH|SZ)$/.test(raw) ? "CN" : "OTHER";
    return {
      displaySymbol: raw,
      underlying: raw,
      market,
      assetClass: "fund",
    };
  }

  // 5) 美股正股 / ETF：`NVDA.US`、`NVDA` 或 IBKR 空格类别股 `BRK B` → `BRK.B`
  const usClean = normalizeUsEquitySymbol(raw);
  const isUs = raw.endsWith(".US") || ccy === "USD" || mktHint === "US" || /^[A-Z][A-Z0-9.-]{0,7}$/.test(usClean);
  return {
    displaySymbol: usClean,
    underlying: usClean,
    ...(isUs && /^[A-Z][A-Z0-9.-]{0,7}$/.test(usClean) ? { ownupSymbol: `${usClean}.US` } : {}),
    market: isUs ? "US" : "OTHER",
    assetClass: "equity",
  };
}

function firstNonEmpty(...vals: unknown[]): unknown {
  for (const v of vals) {
    if (v !== undefined && v !== null && String(v).trim() !== "") return v;
  }
  return undefined;
}

/** 兼容长桥官方 MCP `list[].stock_info[]` / `fund_info[]`、美股账户 `us.option_list` 与 OpenAPI `channels[]` 嵌套结构。 */
function extractLongbridgeRawPositions(positionsRaw: any, fundPositionsRaw?: any): any[] {
  const out: any[] = [];
  const pushItem = (item: any, defaultAssetClass?: string) => {
    if (!item || typeof item !== "object") return;
    const hasAssetClass = Boolean(item.asset_class || item.assetClass || item.instrument_type || item.instrumentType);
    out.push(defaultAssetClass && !hasAssetClass ? { ...item, asset_class: defaultAssetClass } : item);
  };
  const pushContainer = (arr: unknown, defaultAssetClass?: string) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      let unwrapped = false;
      if (Array.isArray(rec.stock_info)) {
        for (const sub of rec.stock_info) pushItem(sub, defaultAssetClass);
        unwrapped = true;
      }
      if (Array.isArray(rec.positions)) {
        for (const sub of rec.positions) pushItem(sub, defaultAssetClass);
        unwrapped = true;
      }
      if (Array.isArray(rec.fund_info)) {
        for (const sub of rec.fund_info) pushItem(sub, "FUND");
        unwrapped = true;
      }
      if (!unwrapped) {
        pushItem(rec, defaultAssetClass);
      }
    }
  };
  const ingest = (raw: any, defaultAssetClass?: string) => {
    if (!raw) return;
    if (Array.isArray(raw)) {
      pushContainer(raw, defaultAssetClass);
      return;
    }
    if (typeof raw !== "object") return;
    pushContainer(raw.channels, defaultAssetClass);
    pushContainer(raw.list, defaultAssetClass);
    pushContainer(raw.positions, defaultAssetClass);
    pushContainer(raw.stock_info, defaultAssetClass);
    pushContainer(raw.fund_info, "FUND");
    if (raw.us && typeof raw.us === "object") {
      pushContainer(raw.us.option_list, "OPT");
      pushContainer(raw.us.crypto_list, defaultAssetClass);
    }
  };
  ingest(positionsRaw);
  ingest(fundPositionsRaw, "FUND");
  return out;
}

/** 纯函数：根据长桥返回的余额、持仓与补充实时行情拼出归一化快照。 */
export function parseLongbridgeData(
  balanceRaw: any,
  positionsRaw: any,
  quotesMap: Record<string, { lastDone?: number; name?: string }> = {},
  fx: Record<string, number> = { ...DEFAULT_FX_TO_USD },
  nowIso = new Date().toISOString(),
  fundPositionsRaw?: any,
): BrokerSnapshot {
  const balList = Array.isArray(balanceRaw)
    ? balanceRaw
    : Array.isArray(balanceRaw?.list)
      ? balanceRaw.list
      : Array.isArray(balanceRaw?.balances)
        ? balanceRaw.balances
        : balanceRaw && typeof balanceRaw === "object"
          ? [balanceRaw]
          : [];

  let primaryCurrency = "USD";
  let netWorth = 0;
  let totalCash = 0;
  let buyingPower = 0;
  const cashMap = new Map<string, number>();

  for (const acc of balList) {
    if (!acc || typeof acc !== "object") continue;
    const ccy = String(acc.currency || "HKD").toUpperCase();
    primaryCurrency = balList.length === 1 ? ccy : "USD";
    const accNet = num(acc.net_assets ?? acc.netAssets ?? acc.total_assets ?? acc.net_liquidation);
    const accCash = num(acc.total_cash ?? acc.totalCash ?? acc.cash);
    const accBp = num(acc.buy_power ?? acc.buying_power ?? acc.buyPower);
    if (balList.length === 1) {
      netWorth += accNet;
      totalCash += accCash;
      buyingPower += accBp;
    } else {
      netWorth += toUsd(accNet, ccy, fx);
      totalCash += toUsd(accCash, ccy, fx);
      buyingPower += toUsd(accBp, ccy, fx);
    }
    const cashInfos = Array.isArray(acc.cash_infos ?? acc.cashInfos) ? (acc.cash_infos ?? acc.cashInfos) : [];
    if (cashInfos.length) {
      for (const ci of cashInfos) {
        const ic = String(ci.currency || ccy).toUpperCase();
        const amt = num(ci.available_cash ?? ci.availableCash ?? ci.withdraw_cash ?? ci.cash) + num(ci.frozen_cash ?? ci.frozenCash);
        cashMap.set(ic, (cashMap.get(ic) || 0) + amt);
      }
    } else if (accCash) {
      cashMap.set(ccy, (cashMap.get(ccy) || 0) + accCash);
    }
  }

  const rawPos = extractLongbridgeRawPositions(positionsRaw, fundPositionsRaw);

  const legs: NormalizedPositionLeg[] = [];
  for (const p of rawPos) {
    if (!p || typeof p !== "object") continue;
    let qty = num(firstNonEmpty(p.quantity, p.position, p.qty, p.holding_units, p.holdingUnits));
    if (qty > 0 && /^short$/i.test(String(p.position_side ?? p.positionSide ?? "").trim())) {
      qty = -qty;
    }
    if (!qty) continue;
    const rawSym = String(firstNonEmpty(p.symbol, p.ticker, p.counter_id, p.counterId) ?? "").trim();
    if (!rawSym) continue;
    const ccy = normalizeCurrencyCode(p.currency)
      ?? (rawSym.toUpperCase().endsWith(".HK") ? "HKD" : /\.(SH|SZ)$/i.test(rawSym) ? "CNY" : "USD");
    const explicitExpiry = firstNonEmpty(p.expiry, p.expiry_date, p.expiration_date);
    const explicitRight = firstNonEmpty(p.put_or_call, p.putOrCall, p.right);
    const explicitStrikeRaw = firstNonEmpty(p.strike, p.strike_price);
    const explicitMult = num(p.multiplier);
    const norm = normalizeInstrument({
      rawSymbol: rawSym,
      currency: ccy,
      market: String(p.market || ""),
      assetClass: String(p.asset_class || p.assetClass || p.instrument_type || p.instrumentType || ""),
      ...(explicitExpiry !== undefined ? { expiry: String(explicitExpiry) } : {}),
      ...(explicitRight !== undefined ? { right: String(explicitRight) } : {}),
      ...(explicitStrikeRaw !== undefined ? { strike: num(explicitStrikeRaw) } : {}),
      ...(explicitMult > 0 ? { multiplier: explicitMult } : {}),
    });
    const avgCost = num(firstNonEmpty(
      p.cost_price,
      p.avg_cost,
      p.average_cost,
      p.costPrice,
      p.cost_net_asset_value,
      p.costNetAssetValue,
    ));
    const quoteHit = quotesMap[rawSym.toUpperCase()] || (norm.ownupSymbol ? quotesMap[norm.ownupSymbol.toUpperCase()] : undefined);
    const directMktRaw = firstNonEmpty(
      p.market_price,
      p.marketPrice,
      p.last_done,
      p.lastDone,
      p.current_price,
      p.currentPrice,
      p.current_net_asset_value,
      p.currentNetAssetValue,
    );
    const directMktPrice = directMktRaw !== undefined ? num(directMktRaw) : 0;
    const marketPrice = directMktPrice > 0
      ? directMktPrice
      : (quoteHit?.lastDone && quoteHit.lastDone > 0 ? quoteHit.lastDone : avgCost);
    const mult = norm.option?.multiplier ?? (explicitMult > 0 ? explicitMult : 1);
    const rawMktVal = firstNonEmpty(p.market_value, p.marketValue);
    const marketValue = rawMktVal !== undefined ? num(rawMktVal) : qty * marketPrice * mult;
    const rawUnrealized = firstNonEmpty(p.unrealized_pnl, p.unrealizedPnl, p.unrealized_pl, p.unrealizedPl);
    const unrealizedPnl = rawUnrealized !== undefined
      ? num(rawUnrealized)
      : avgCost > 0 ? (marketPrice - avgCost) * qty * mult : 0;

    legs.push({
      brokerId: "longbridge",
      brokerName: "长桥",
      symbol: rawSym,
      displaySymbol: norm.displaySymbol,
      underlying: norm.underlying,
      ...(norm.ownupSymbol ? { ownupSymbol: norm.ownupSymbol } : {}),
      name: String(p.symbol_name || p.name || quoteHit?.name || norm.displaySymbol).trim(),
      market: norm.market,
      assetClass: norm.assetClass,
      currency: ccy,
      quantity: qty,
      avgCost: round2(avgCost),
      marketPrice: round2(marketPrice),
      marketValue: round2(marketValue),
      marketValueUsd: round2(toUsd(marketValue, ccy, fx)),
      unrealizedPnl: round2(unrealizedPnl),
      unrealizedPnlUsd: round2(toUsd(unrealizedPnl, ccy, fx)),
      ...(norm.option ? { option: norm.option } : {}),
    });
  }

  const marketValueUsd = round2(legs.reduce((s, l) => s + l.marketValueUsd, 0));
  const unrealizedPnlUsd = round2(legs.reduce((s, l) => s + l.unrealizedPnlUsd, 0));
  const cashByCurrency: CashBreakdown[] = [...cashMap.entries()]
    .filter(([, amt]) => Math.abs(amt) >= 0.01)
    .map(([currency, amount]) => ({ currency, amount: round2(amount), usdValue: round2(toUsd(amount, currency, fx)) }));
  const computedCashUsd = cashByCurrency.length
    ? round2(cashByCurrency.reduce((s, c) => s + c.usdValue, 0))
    : round2(toUsd(totalCash, primaryCurrency, fx));
  const netWorthUsd = netWorth > 0
    ? round2(toUsd(netWorth, primaryCurrency, fx))
    : round2(computedCashUsd + marketValueUsd);

  return {
    id: "longbridge",
    name: "长桥证券 Longbridge",
    currency: primaryCurrency,
    netWorth: round2(netWorth || netWorthUsd),
    netWorthUsd,
    cash: round2(totalCash || computedCashUsd),
    cashUsd: computedCashUsd,
    ...(buyingPower > 0 ? { buyingPower: round2(buyingPower) } : {}),
    marketValueUsd,
    unrealizedPnlUsd,
    cashByCurrency,
    legs,
    fetchedAt: nowIso,
  };
}

/** 纯函数：解析 IBKR 官方远程 MCP 返回的账户余额、摘要与持仓结构。 */
export function parseIbkrData(
  balanceRaw: any,
  positionsRaw: any,
  fx: Record<string, number> = { ...DEFAULT_FX_TO_USD },
  nowIso = new Date().toISOString(),
  summaryRaw?: any,
): BrokerSnapshot {
  let primaryCurrency = "USD";
  let netWorth = 0;
  let hasNetWorth = false;
  let totalCash = 0;
  let hasCash = false;
  let buyingPower = 0;
  const cashMap = new Map<string, number>();

  const getVal = (obj: any, keys: string[]): { found: boolean; value: number } => {
    for (const k of keys) {
      const v = obj?.[k];
      if (v && typeof v === "object" && "amount" in v) return { found: true, value: num(v.amount) };
      if (v && typeof v === "object" && "value" in v) return { found: true, value: num(v.value) };
      if (v !== undefined && v !== null) return { found: true, value: num(v) };
    }
    return { found: false, value: 0 };
  };

  const applyFlatSummary = (obj: any) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    const rawCcy = String(obj.currency || obj.baseCurrency || obj.base_currency || obj.NetLiquidation?.currency || "").toUpperCase();
    if (rawCcy && rawCcy !== "BASE" && /^[A-Z]{3}$/.test(rawCcy) && !hasNetWorth) {
      primaryCurrency = rawCcy;
    }
    const nw = getVal(obj, [
      "netLiquidation", "NetLiquidation", "net_liquidation", "net_liquidation_value",
      "netLiquidationValue", "netliquidationvalue", "equityWithLoanValue", "equity_with_loan_value",
      "total", "netWorth", "net_worth",
    ]);
    if (nw.found && !hasNetWorth) {
      netWorth = nw.value;
      hasNetWorth = true;
    }
    const tc = getVal(obj, [
      "totalCashValue", "TotalCashValue", "total_cash_value",
      "cashBalance", "cash_balance", "cashbalance",
      "settledCash", "settled_cash", "settledcash", "cash",
    ]);
    if (tc.found && !hasCash) {
      totalCash = tc.value;
      hasCash = true;
    }
    const bp = getVal(obj, ["buyingPower", "BuyingPower", "buying_power", "availableFunds", "AvailableFunds", "available_funds"]);
    if (bp.found && !buyingPower) {
      buyingPower = bp.value;
    }
    const cbList = Array.isArray(obj.cashBalances) ? obj.cashBalances : Array.isArray(obj.cash_balances) ? obj.cash_balances : null;
    if (cbList && !cashMap.size) {
      for (const cb of cbList) {
        if (!cb || typeof cb !== "object") continue;
        const ic = String(cb.currency || primaryCurrency).toUpperCase();
        const amt = num(cb.balance ?? cb.amount ?? cb.cash ?? cb.cash_balance);
        if (amt !== 0) cashMap.set(ic, (cashMap.get(ic) || 0) + amt);
      }
    }
  };

  const applyCurrencyExchangeRates = (rows: { ccy: string; exRate: number }[]): void => {
    // 非 USD 基准账户先用 USD 行汇率反推基准币种折 USD 汇率，始终保持 fx.USD === 1
    if (primaryCurrency !== "USD") {
      const usdRow = rows.find((r) => r.ccy === "USD" && r.exRate > 0);
      if (usdRow) fx[primaryCurrency] = 1 / usdRow.exRate;
    }
    const baseToUsd = primaryCurrency === "USD" ? 1 : (fx[primaryCurrency] ?? DEFAULT_FX_TO_USD[primaryCurrency] ?? 1);
    for (const r of rows) {
      if (r.exRate > 0 && r.ccy !== "USD" && r.ccy !== primaryCurrency) {
        fx[r.ccy] = r.exRate * baseToUsd;
      }
    }
  };

  const embeddedSummary = balanceRaw && typeof balanceRaw === "object" && !Array.isArray(balanceRaw)
    && balanceRaw.summary && typeof balanceRaw.summary === "object" && !Array.isArray(balanceRaw.summary)
    ? balanceRaw.summary
    : undefined;
  const effectiveSummary = summaryRaw ?? embeddedSummary;
  const summaryCurrency = effectiveSummary && typeof effectiveSummary === "object" && !Array.isArray(effectiveSummary)
    ? normalizeCurrencyCode(effectiveSummary.currency ?? effectiveSummary.baseCurrency ?? effectiveSummary.base_currency ?? effectiveSummary.NetLiquidation?.currency)
    : undefined;

  const balList = Array.isArray(balanceRaw)
    ? balanceRaw
    : Array.isArray(balanceRaw?.balances)
      ? balanceRaw.balances
      : null;

  if (balList && balList.length > 0) {
    // 1) IBKR 官方远程 MCP `get_account_balances` 形状：`{ balances: [{ currency: "BASE", net_liquidation_value, cash_balance, exchange_rate }, { currency: "USD", ... }] }`
    const rows = balList.filter((r: any) => r && typeof r === "object");
    const baseRow = rows.find((r: any) => String(r.currency || "").toUpperCase() === "BASE");
    const currencyRows = rows.filter((r: any) => /^[A-Z]{3}$/.test(String(r.currency || "").toUpperCase()));
    const unitRow = currencyRows.find((r: any) => Math.abs(num(r.exchange_rate ?? r.exchangeRate ?? r.exchangerate) - 1) < 1e-6);
    const inferredCcy =
      normalizeCurrencyCode(baseRow?.base_currency ?? baseRow?.baseCurrency)
      ?? summaryCurrency
      ?? normalizeCurrencyCode(unitRow?.currency)
      ?? (currencyRows.length === 1 ? normalizeCurrencyCode(currencyRows[0]?.currency) : undefined);
    if (inferredCcy) primaryCurrency = inferredCcy;

    applyCurrencyExchangeRates(
      currencyRows.map((row: any) => ({
        ccy: String(row.currency).toUpperCase(),
        exRate: num(row.exchange_rate ?? row.exchangeRate ?? row.exchangerate),
      })),
    );

    const primaryRow = baseRow ?? (rows.length === 1 ? rows[0] : unitRow ?? rows[0]);
    if (primaryRow) {
      const nw = getVal(primaryRow, ["net_liquidation_value", "netliquidationvalue", "net_liquidation", "netLiquidation", "NetLiquidation", "netLiquidationValue", "netWorth"]);
      if (nw.found) {
        netWorth = nw.value;
        hasNetWorth = true;
      }
      const tc = getVal(primaryRow, ["cash_balance", "cashbalance", "total_cash_value", "totalcashvalue", "totalCashValue", "settled_cash", "settledcash", "cash"]);
      if (tc.found) {
        totalCash = tc.value;
        hasCash = true;
      }
      const bp = getVal(primaryRow, ["buying_power", "buyingPower", "BuyingPower", "available_funds", "availableFunds"]);
      if (bp.found) buyingPower = bp.value;
    }

    for (const row of currencyRows) {
      const ccy = String(row.currency).toUpperCase();
      const amtVal = getVal(row, ["cash_balance", "cashbalance", "settled_cash", "settledcash", "total_cash_value", "totalCashValue", "balance", "amount", "cash"]);
      if (amtVal.found && amtVal.value !== 0) {
        cashMap.set(ccy, (cashMap.get(ccy) || 0) + amtVal.value);
      }
    }
  } else {
    const balObj = balanceRaw?.balances || balanceRaw?.summary || balanceRaw;
    if (balObj && typeof balObj === "object") {
      // 2) IBKR Client Portal Ledger 映射形状：`{ BASE: { netliquidationvalue, cashbalance, exchangerate }, USD: {...}, HKD: {...} }`
      if (balObj.BASE && typeof balObj.BASE === "object") {
        const ccyEntries: { ccy: string; ledger: Record<string, any> }[] = [];
        for (const [k, ledger] of Object.entries(balObj as Record<string, any>)) {
          if (!ledger || typeof ledger !== "object" || k === "BASE") continue;
          const ccy = normalizeCurrencyCode(k);
          if (ccy) ccyEntries.push({ ccy, ledger });
        }
        const baseLedger = balObj.BASE;
        const inferredPrimary =
          normalizeCurrencyCode(baseLedger.currency ?? baseLedger.baseCurrency ?? baseLedger.base_currency)
          ?? summaryCurrency
          ?? ccyEntries.find(({ ledger }) => Math.abs(num(ledger.exchangerate ?? ledger.exchange_rate ?? ledger.exchangeRate) - 1) < 1e-6)?.ccy;
        if (inferredPrimary) primaryCurrency = inferredPrimary;

        applyCurrencyExchangeRates(
          ccyEntries.map(({ ccy, ledger }) => ({
            ccy,
            exRate: num(ledger.exchangerate ?? ledger.exchange_rate ?? ledger.exchangeRate),
          })),
        );

        const nw = getVal(baseLedger, ["netliquidationvalue", "net_liquidation_value", "netLiquidation", "net_liquidation"]);
        if (nw.found) {
          netWorth = nw.value;
          hasNetWorth = true;
        }
        const tc = getVal(baseLedger, ["cashbalance", "cash_balance", "totalcashvalue", "total_cash_value"]);
        if (tc.found) {
          totalCash = tc.value;
          hasCash = true;
        }
        const bp = getVal(baseLedger, ["buying_power", "buyingPower", "BuyingPower", "available_funds", "availableFunds"]);
        if (bp.found && !buyingPower) buyingPower = bp.value;

        for (const { ccy, ledger } of ccyEntries) {
          const amt = num(ledger.cashbalance ?? ledger.cash_balance ?? ledger.settledcash ?? ledger.settled_cash);
          if (amt !== 0) cashMap.set(ccy, amt);
        }
      } else {
        // 3) 扁平摘要形状（`get_account_summary` 或旧兼容对象）
        applyFlatSummary(balObj);
      }
    }
  }

  // 若并发拉到了 `get_account_summary`（或 balanceRaw 内嵌 summary），补齐 buyingPower（以及余额工具缺失时的净值/现金兜底）
  if (effectiveSummary) {
    const sumObj = Array.isArray(effectiveSummary) ? effectiveSummary[0] : (effectiveSummary?.summary || effectiveSummary);
    applyFlatSummary(sumObj);
  }
  if (!cashMap.size && totalCash !== 0) {
    cashMap.set(primaryCurrency, totalCash);
  }

  const rawPos: any[] = Array.isArray(positionsRaw)
    ? positionsRaw
    : Array.isArray(positionsRaw?.positions)
      ? positionsRaw.positions
      : Array.isArray(positionsRaw?.results)
        ? positionsRaw.results
        : Array.isArray(positionsRaw?.items)
          ? positionsRaw.items
          : [];

  const legs: NormalizedPositionLeg[] = [];
  for (const p of rawPos) {
    if (!p || typeof p !== "object") continue;
    const assetHint = String(p.asset_class ?? p.assetClass ?? p.secType ?? p.sec_type ?? p.instrumentType ?? p.instrument_type ?? "").toUpperCase();
    if (assetHint === "CASH" || assetHint === "FX") continue;
    const qty = num(p.position ?? p.quantity ?? p.pos ?? p.qty);
    if (!qty) continue;
    const explicitExpiry = p.expiry ?? p.expiry_date ?? p.expiration_date ?? p.lastTradeDateOrContractMonth ?? p.last_trade_date ?? p.maturityDate ?? p.maturity_date;
    const explicitRight = p.putOrCall ?? p.put_or_call ?? p.right;
    const explicitStrikeRaw = p.strike ?? p.strike_price;
    const explicitStrike = explicitStrikeRaw !== undefined && explicitStrikeRaw !== null ? num(explicitStrikeRaw) : undefined;
    const descSym = String(p.contractDesc ?? p.contract_description ?? p.localSymbol ?? p.local_symbol ?? "").trim();
    const primarySym = String(p.ticker ?? p.symbol ?? "").trim();
    const isOptHint = assetHint === "OPT" || assetHint === "OPTION" || assetHint === "FOP";
    // 期权若缺少显式合约要素，优先采用携带 `[OCC mult]` 的 contract_description / local_symbol
    const rawSym = (isOptHint && (!explicitExpiry || !explicitRight || !explicitStrike) && descSym)
      ? descSym
      : (primarySym || descSym);
    if (!rawSym) continue;
    const ccy = normalizeCurrencyCode(p.currency) ?? primaryCurrency ?? "USD";
    const explicitMult = p.multiplier !== undefined && p.multiplier !== null ? num(p.multiplier) : 0;
    const norm = normalizeInstrument({
      rawSymbol: rawSym,
      currency: ccy,
      market: String(p.listingExchange ?? p.listing_exchange ?? p.exchange ?? ""),
      assetClass: assetHint,
      expiry: explicitExpiry !== undefined && explicitExpiry !== null ? String(explicitExpiry) : undefined,
      right: explicitRight !== undefined && explicitRight !== null ? String(explicitRight) : undefined,
      strike: explicitStrike,
      multiplier: explicitMult || undefined,
    });
    const mult = norm.option?.multiplier || explicitMult || (norm.assetClass === "option" ? 100 : 1);

    const rawMktPrice = p.market_price ?? p.mktPrice ?? p.mkt_price ?? p.marketPrice ?? p.last_price ?? p.lastPrice;
    const avgPriceField = p.average_price ?? p.avgPrice ?? p.avg_price ?? p.averagePrice;
    const avgCostRaw = num(p.avgCost ?? p.avg_cost ?? p.averageCost ?? p.average_cost);
    // IBKR TWS/CP 对期权的 avgCost 常带乘数（如 3.50 × 100 = 350），若 average_price / avgPrice 存在优先取单价
    const avgCost = avgPriceField !== undefined && avgPriceField !== null && String(avgPriceField).trim() !== ""
      ? num(avgPriceField)
      : (norm.assetClass === "option" && mult > 1 && rawMktPrice !== undefined && rawMktPrice !== null && num(rawMktPrice) > 0 && avgCostRaw > num(rawMktPrice) * 25)
        ? avgCostRaw / mult
        : avgCostRaw;
    const marketPrice = rawMktPrice !== undefined && rawMktPrice !== null && String(rawMktPrice).trim() !== "" ? num(rawMktPrice) : avgCost;
    const rawMktValue = p.market_value ?? p.mktValue ?? p.mkt_value ?? p.marketValue;
    const marketValue = rawMktValue !== undefined && rawMktValue !== null && String(rawMktValue).trim() !== ""
      ? num(rawMktValue)
      : qty * marketPrice * mult;
    const rawUnrealized = p.unrealized_pnl ?? p.unrealizedPnl ?? p.unrealizedPNL;
    const unrealizedPnl = rawUnrealized !== undefined && rawUnrealized !== null && String(rawUnrealized).trim() !== ""
      ? num(rawUnrealized)
      : avgCost > 0 ? (marketPrice - avgCost) * qty * mult : 0;
    const displayName = String(
      p.name ?? p.companyName ?? p.company_name ?? p.description ?? norm.displaySymbol,
    ).trim();

    legs.push({
      brokerId: "ibkr",
      brokerName: "IBKR",
      symbol: rawSym,
      displaySymbol: norm.displaySymbol,
      underlying: norm.underlying,
      ...(norm.ownupSymbol ? { ownupSymbol: norm.ownupSymbol } : {}),
      name: displayName,
      market: norm.market,
      assetClass: norm.assetClass,
      currency: ccy,
      quantity: qty,
      avgCost: round2(avgCost),
      marketPrice: round2(marketPrice),
      marketValue: round2(marketValue),
      marketValueUsd: round2(toUsd(marketValue, ccy, fx)),
      unrealizedPnl: round2(unrealizedPnl),
      unrealizedPnlUsd: round2(toUsd(unrealizedPnl, ccy, fx)),
      ...(norm.option ? { option: norm.option } : {}),
    });
  }

  const marketValueUsd = round2(legs.reduce((s, l) => s + l.marketValueUsd, 0));
  const unrealizedPnlUsd = round2(legs.reduce((s, l) => s + l.unrealizedPnlUsd, 0));
  const cashByCurrency: CashBreakdown[] = [...cashMap.entries()]
    .filter(([, amt]) => Math.abs(amt) >= 0.01)
    .map(([currency, amount]) => ({ currency, amount: round2(amount), usdValue: round2(toUsd(amount, currency, fx)) }));
  const computedCashUsd = cashByCurrency.length
    ? round2(cashByCurrency.reduce((s, c) => s + c.usdValue, 0))
    : round2(toUsd(totalCash, primaryCurrency, fx));
  const netWorthUsd = hasNetWorth
    ? round2(toUsd(netWorth, primaryCurrency, fx))
    : round2(computedCashUsd + marketValueUsd);

  return {
    id: "ibkr",
    name: "IBKR 盈透证券",
    currency: primaryCurrency,
    netWorth: round2(hasNetWorth ? netWorth : netWorthUsd),
    netWorthUsd,
    cash: round2(hasCash ? totalCash : computedCashUsd),
    cashUsd: computedCashUsd,
    ...(buyingPower > 0 ? { buyingPower: round2(buyingPower) } : {}),
    marketValueUsd,
    unrealizedPnlUsd,
    cashByCurrency,
    legs,
    fetchedAt: nowIso,
  };
}

/** 纯函数：将多个券商快照与状态合并成统一的 `PortfolioOverview`。 */
export function buildPortfolioOverview(
  entries: {
    id: BrokerId;
    name: string;
    status: BrokerAccountSummary["status"];
    fromSnapshot: boolean;
    error?: string;
    snapshot?: BrokerSnapshot;
  }[],
  fx: Record<string, number> = { ...DEFAULT_FX_TO_USD },
  nowIso = new Date().toISOString(),
): PortfolioOverview {
  const accounts: BrokerAccountSummary[] = [];
  const allLegs: NormalizedPositionLeg[] = [];
  let netWorthUsd = 0;
  let cashUsd = 0;
  let marketValueUsd = 0;
  let unrealizedPnlUsd = 0;
  let connectedCount = 0;

  for (const e of entries) {
    if (e.status === "connected") connectedCount++;
    const snap = e.snapshot;
    if (snap) {
      netWorthUsd += snap.netWorthUsd;
      cashUsd += snap.cashUsd;
      marketValueUsd += snap.marketValueUsd;
      unrealizedPnlUsd += snap.unrealizedPnlUsd;
      allLegs.push(...snap.legs);
      accounts.push({
        id: e.id,
        name: e.name,
        status: e.status,
        fromSnapshot: e.fromSnapshot,
        snapshotAt: snap.fetchedAt,
        ...(e.error ? { error: e.error } : {}),
        currency: snap.currency,
        netWorth: snap.netWorth,
        netWorthUsd: snap.netWorthUsd,
        cash: snap.cash,
        cashUsd: snap.cashUsd,
        ...(snap.buyingPower !== undefined ? { buyingPower: snap.buyingPower } : {}),
        marketValueUsd: snap.marketValueUsd,
        unrealizedPnlUsd: snap.unrealizedPnlUsd,
        cashByCurrency: snap.cashByCurrency,
        positionsCount: snap.legs.length,
      });
    } else {
      accounts.push({
        id: e.id,
        name: e.name,
        status: e.status,
        fromSnapshot: false,
        ...(e.error ? { error: e.error } : {}),
        currency: "USD",
        netWorth: 0,
        netWorthUsd: 0,
        cash: 0,
        cashUsd: 0,
        marketValueUsd: 0,
        unrealizedPnlUsd: 0,
        cashByCurrency: [],
        positionsCount: 0,
      });
    }
  }

  netWorthUsd = round2(netWorthUsd);
  cashUsd = round2(cashUsd);
  marketValueUsd = round2(marketValueUsd);
  unrealizedPnlUsd = round2(unrealizedPnlUsd);

  const byUnderlying = new Map<string, MergedUnderlyingGroup>();
  const heldSet = new Set<string>();

  for (const leg of allLegs) {
    if (leg.ownupSymbol) heldSet.add(leg.ownupSymbol);
    let grp = byUnderlying.get(leg.underlying);
    if (!grp) {
      grp = {
        underlying: leg.underlying,
        name: leg.assetClass === "equity" ? leg.name : leg.underlying,
        market: leg.market,
        marketValueUsd: 0,
        weightPct: 0,
        unrealizedPnlUsd: 0,
        equityQuantity: 0,
        optionContracts: 0,
        hasOptions: false,
        brokers: [],
        legs: [],
      };
      byUnderlying.set(leg.underlying, grp);
    } else if (leg.assetClass === "equity" && grp.name === grp.underlying && leg.name) {
      grp.name = leg.name;
    }
    grp.marketValueUsd = round2(grp.marketValueUsd + leg.marketValueUsd);
    grp.unrealizedPnlUsd = round2(grp.unrealizedPnlUsd + leg.unrealizedPnlUsd);
    if (leg.assetClass === "option") {
      grp.optionContracts += leg.quantity;
      grp.hasOptions = true;
    } else {
      grp.equityQuantity = round4(grp.equityQuantity + leg.quantity);
    }
    if (!grp.brokers.includes(leg.brokerId)) grp.brokers.push(leg.brokerId);
    grp.legs.push(leg);
  }

  const groups = [...byUnderlying.values()]
    .map((g) => ({
      ...g,
      weightPct: netWorthUsd > 0 ? round2((Math.abs(g.marketValueUsd) / netWorthUsd) * 100) : 0,
    }))
    .sort((a, b) => Math.abs(b.marketValueUsd) - Math.abs(a.marketValueUsd));

  return {
    ok: true,
    updatedAt: nowIso,
    baseCurrency: "USD",
    fxRatesToUsd: fx,
    totals: {
      netWorthUsd,
      cashUsd,
      marketValueUsd,
      unrealizedPnlUsd,
      connectedCount,
      totalBrokers: BROKER_META.length,
    },
    accounts,
    groups,
    heldSymbols: [...heldSet].sort(),
  };
}

function pickTool(tools: readonly McpToolSchema[], candidates: readonly string[], fallbackRe?: RegExp): McpToolSchema | undefined {
  for (const exact of candidates) {
    const hit = tools.find((t) => t.name.toLowerCase() === exact.toLowerCase());
    if (hit) return hit;
  }
  if (fallbackRe) {
    return tools.find((t) => fallbackRe.test(t.name));
  }
  return undefined;
}

function findAccountParamKey(tool: McpToolSchema): string | undefined {
  const props = tool.inputSchema?.properties;
  if (!props || typeof props !== "object") return undefined;
  for (const k of ["accountId", "account_id", "acctId", "account"]) {
    if (k in (props as Record<string, unknown>)) return k;
  }
  return undefined;
}

function extractFirstAccountId(raw: any): string | undefined {
  if (typeof raw === "string" && /^[A-Z][A-Z0-9]{4,15}$/.test(raw.trim())) return raw.trim();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) return item.trim();
      if (item && typeof item === "object") {
        const id = item.accountId ?? item.account_id ?? item.id ?? item.acctId ?? item.acct_id ?? item.account;
        if (typeof id === "string" && id.trim()) return id.trim();
      }
    }
  }
  if (raw && typeof raw === "object") {
    for (const key of ["accounts", "accountIds", "account_ids", "list"]) {
      if (Array.isArray(raw[key])) {
        const sub = extractFirstAccountId(raw[key]);
        if (sub) return sub;
      }
    }
    const direct = raw.selectedAccount ?? raw.selected_account ?? raw.accountId ?? raw.account_id ?? raw.id;
    if (typeof direct === "string" && direct.trim()) return direct.trim();
  }
  return undefined;
}

async function fetchIbkrLiveSnapshot(
  fx: Record<string, number>,
  opts: { dataRoot: string; fetchImpl?: typeof fetch },
): Promise<BrokerSnapshot> {
  const tools = await listRemoteMcpTools("ibkr", opts);
  const acctTool = pickTool(tools, ["get_accounts", "list_accounts", "portfolio_accounts", "accounts"], /account.*list|get_accounts/i);
  const balTool = pickTool(
    tools,
    ["get_account_balances", "get_account_summary", "account_balances", "account_summary", "portfolio_summary"],
    /(balance|summary|ledger)/i,
  );
  const summaryTool = pickTool(
    tools,
    ["get_account_summary", "account_summary", "portfolio_summary"],
  );
  const posTool = pickTool(
    tools,
    ["get_account_positions", "get_positions", "portfolio_positions", "account_positions", "positions"],
    /position/i,
  );
  if (!balTool && !posTool) {
    throw new Error(`IBKR MCP 未找到余额或持仓查询工具（共发现 ${tools.length} 个只读工具）`);
  }

  let accountId: string | undefined;
  const needAcct = (balTool && findAccountParamKey(balTool))
    || (summaryTool && findAccountParamKey(summaryTool))
    || (posTool && findAccountParamKey(posTool));
  if (needAcct && acctTool) {
    try {
      const acctsRaw = await callRemoteMcpTool("ibkr", acctTool.name, {}, opts);
      accountId = extractFirstAccountId(acctsRaw);
    } catch {}
  }

  const buildArgs = (tool?: McpToolSchema): Record<string, unknown> => {
    if (!tool || !accountId) return {};
    const key = findAccountParamKey(tool);
    return key ? { [key]: accountId } : {};
  };

  const extraSummaryTool = summaryTool && summaryTool.name !== balTool?.name ? summaryTool : undefined;
  const [balRaw, posRaw, summaryRaw] = await Promise.all([
    balTool ? callRemoteMcpTool("ibkr", balTool.name, buildArgs(balTool), opts) : Promise.resolve({}),
    posTool ? callRemoteMcpTool("ibkr", posTool.name, buildArgs(posTool), opts) : Promise.resolve([]),
    extraSummaryTool ? callRemoteMcpTool("ibkr", extraSummaryTool.name, buildArgs(extraSummaryTool), opts).catch(() => undefined) : Promise.resolve(undefined),
  ]);
  return parseIbkrData(balRaw, posRaw, fx, undefined, summaryRaw);
}

async function fetchLongbridgeLiveSnapshot(
  fx: Record<string, number>,
  opts: { dataRoot: string; fetchImpl?: typeof fetch },
): Promise<BrokerSnapshot> {
  const tools = await listRemoteMcpTools("longbridge", opts);
  const balTool = pickTool(
    tools,
    ["account_balance", "get_account_balance", "portfolio_overview", "asset_overview"],
    /(account_balance|net_assets|balance)/i,
  );
  const posTool = pickTool(
    tools,
    ["stock_positions", "get_stock_positions", "account_positions", "positions"],
    /(stock_position|account_position|positions)/i,
  );
  const fundPosTool = pickTool(tools, ["fund_positions", "get_fund_positions"], /^fund_positions?$/i);
  if (!balTool && !posTool && !fundPosTool) {
    throw new Error(`长桥 MCP 未找到余额或持仓查询工具（共发现 ${tools.length} 个只读工具）`);
  }

  const [balRaw, posRaw, fundPosRaw] = await Promise.all([
    balTool ? callRemoteMcpTool("longbridge", balTool.name, {}, opts) : Promise.resolve({}),
    posTool ? callRemoteMcpTool("longbridge", posTool.name, {}, opts) : Promise.resolve({}),
    fundPosTool
      ? callRemoteMcpTool("longbridge", fundPosTool.name, {}, opts).catch((e) => {
          log(`portfolio [longbridge] ${fundPosTool.name} degraded: ${e instanceof Error ? e.message : String(e)}`);
          return undefined;
        })
      : Promise.resolve(undefined),
  ]);

  // 长桥 stock_positions 默认只给成本价不给最新现价：按正股 / 期权分别批量补齐一次实时现价（基金已自带最新净值）
  const initial = parseLongbridgeData(balRaw, posRaw, {}, fx, undefined, fundPosRaw);
  const quoteTool = pickTool(tools, ["quote", "realtime_quote", "security_quote", "get_quote", "quotes"], /(^quote$|realtime_quote|security_quote)/i);
  const optionQuoteTool = pickTool(tools, ["option_quote", "get_option_quote"], /^option_quote$/i);
  if (initial.legs.length > 0 && (quoteTool || optionQuoteTool)) {
    const equitySymbols = [...new Set(
      initial.legs
        .filter((l) => l.assetClass === "equity")
        .map((l) => (l.market === "HK" && l.ownupSymbol ? l.ownupSymbol : l.symbol)),
    )].slice(0, 50);
    const optionSymbols = [...new Set(
      initial.legs
        .filter((l) => l.assetClass === "option")
        .map((l) => l.symbol),
    )].slice(0, 50);

    const qMap: Record<string, { lastDone?: number; name?: string }> = {};
    const fetchQuoteBatch = async (tool: McpToolSchema | undefined, symbols: string[]) => {
      if (!tool || !symbols.length) return;
      const props = (tool.inputSchema?.properties ?? {}) as Record<string, any>;
      const symKey = "symbols" in props ? "symbols" : "symbol" in props ? "symbol" : undefined;
      if (!symKey) return;
      try {
        const argVal = props[symKey]?.type === "array" ? symbols : symbols.join(",");
        const qRes: any = await callRemoteMcpTool("longbridge", tool.name, { [symKey]: argVal }, opts);
        const qList = Array.isArray(qRes) ? qRes : Array.isArray(qRes?.list) ? qRes.list : Array.isArray(qRes?.quotes) ? qRes.quotes : [];
        for (const q of qList) {
          if (!q || typeof q !== "object" || !q.symbol) continue;
          const ld = num(firstNonEmpty(q.last_done, q.lastDone, q.price))
            || num(firstNonEmpty(q.prev_close, q.prevClose, q.close));
          if (ld > 0) qMap[String(q.symbol).toUpperCase()] = { lastDone: ld, name: typeof q.name === "string" ? q.name : undefined };
        }
      } catch (e) {
        log(`portfolio [longbridge] ${tool.name} degraded: ${e instanceof Error ? e.message : String(e)}`);
      }
    };

    await Promise.all([
      fetchQuoteBatch(quoteTool, equitySymbols),
      fetchQuoteBatch(optionQuoteTool ?? quoteTool, optionSymbols),
    ]);

    if (Object.keys(qMap).length > 0) {
      return parseLongbridgeData(balRaw, posRaw, qMap, fx, undefined, fundPosRaw);
    }
  }
  return initial;
}

function portfolioDir(dataRoot = DATA): string {
  const d = join(dataRoot, "portfolio");
  if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

function snapshotCacheFile(dataRoot = DATA): string {
  return join(portfolioDir(dataRoot), "snapshots.json");
}

export function heldSymbolsFile(dataRoot = DATA): string {
  return join(portfolioDir(dataRoot), "held-symbols.json");
}

function readCachedSnapshots(dataRoot = DATA): Partial<Record<BrokerId, BrokerSnapshot>> {
  const f = snapshotCacheFile(dataRoot);
  if (!existsSync(f)) return {};
  try {
    const raw = JSON.parse(readFileSync(f, "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function writeCachedSnapshots(snaps: Partial<Record<BrokerId, BrokerSnapshot>>, dataRoot = DATA): void {
  try {
    const f = snapshotCacheFile(dataRoot);
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(snaps, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, f);
  } catch {}
}

function writeHeldSymbols(symbols: string[], dataRoot = DATA): void {
  try {
    const f = heldSymbolsFile(dataRoot);
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), symbols }, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, f);
  } catch {}
}

let memoOverview: { dataRoot: string; at: number; value: PortfolioOverview } | null = null;
const MEMO_TTL_MS = 30_000;

export function resetPortfolioCacheForTest(): void {
  memoOverview = null;
}

/** 拉取并聚合 IBKR + 长桥双账户资产总览（30s 内存防抖，`force=true` 强制实时刷新）。 */
export async function getPortfolioOverview(
  opts: { dataRoot?: string; force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<PortfolioOverview> {
  const dataRoot = opts.dataRoot ?? DATA;
  if (!opts.force && memoOverview && memoOverview.dataRoot === dataRoot && Date.now() - memoOverview.at < MEMO_TTL_MS) {
    return memoOverview.value;
  }

  const fx: Record<string, number> = { ...DEFAULT_FX_TO_USD };
  const appStatuses = new Map(listRemoteMcpAppStatuses(dataRoot).map((s) => [s.id, s]));
  const cachedSnaps = readCachedSnapshots(dataRoot);
  const nextCached: Partial<Record<BrokerId, BrokerSnapshot>> = { ...cachedSnaps };

  const entries = await Promise.all(BROKER_META.map(async ({ id, name }) => {
    const st = appStatuses.get(id);
    if (!st || st.status === "disconnected") {
      return { id, name, status: "disconnected" as const, fromSnapshot: false };
    }
    if (st.status === "expired") {
      return {
        id,
        name,
        status: "expired" as const,
        fromSnapshot: Boolean(cachedSnaps[id]),
        error: st.lastError || `${name} 授权已过期，请点击重新连接`,
        snapshot: cachedSnaps[id],
      };
    }
    try {
      const liveSnap = id === "ibkr"
        ? await fetchIbkrLiveSnapshot(fx, { dataRoot, fetchImpl: opts.fetchImpl })
        : await fetchLongbridgeLiveSnapshot(fx, { dataRoot, fetchImpl: opts.fetchImpl });
      nextCached[id] = liveSnap;
      return { id, name, status: "connected" as const, fromSnapshot: false, snapshot: liveSnap };
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      log(`portfolio [${id}] fetch degraded: ${errMsg}`);
      const isAuthErr = /授权|401|403|重新连接|token/i.test(errMsg);
      return {
        id,
        name,
        status: (isAuthErr ? "expired" : "error") as BrokerAccountSummary["status"],
        fromSnapshot: Boolean(cachedSnaps[id]),
        error: errMsg,
        snapshot: cachedSnaps[id],
      };
    }
  }));

  writeCachedSnapshots(nextCached, dataRoot);
  const overview = buildPortfolioOverview(entries, fx);
  writeHeldSymbols(overview.heldSymbols, dataRoot);
  memoOverview = { dataRoot, at: Date.now(), value: overview };
  return overview;
}

export async function routePortfolio(
  req: Request,
  url: URL,
  opts: { dataRoot?: string; fetchImpl?: typeof fetch } = {},
): Promise<Response | null> {
  if (req.method === "GET" && url.pathname === "/api/portfolio") {
    const force = url.searchParams.get("refresh") === "1";
    const data = await getPortfolioOverview({ dataRoot: opts.dataRoot, force, fetchImpl: opts.fetchImpl });
    return new Response(JSON.stringify(data), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  return null;
}

registerAgentTool({
  name: "portfolio_overview",
  kinds: AGENT_SESSION_KINDS,
  annotations: { readOnlyHint: true },
  description:
    "统一查询用户在 IBKR（盈透证券）与长桥（Longbridge）双账户的资产汇总：按实时汇率折算的 USD 总净值、可用现金、跨券商合并的正股与期权持仓敞口、未实现盈亏及各账户连接健康度。",
  inputSchema: {
    type: "object",
    properties: {
      refresh: {
        type: "boolean",
        description: "是否跳过 30 秒缓存强制实时拉取最新持仓（默认 false）",
      },
      symbol: {
        type: "string",
        description: "可选：只筛选某个底层标的（如 'NVDA' 或 '00700.HK'）的跨券商持仓明细",
      },
    },
  },
  handler: async (_caller, args) => {
    const overview = await getPortfolioOverview({ force: args.refresh === true });
    const rawFilter = typeof args.symbol === "string" ? args.symbol.trim().toUpperCase().replace(/\.US$/, "") : "";
    if (!rawFilter) return overview;
    const normFilter = normalizeUsEquitySymbol(rawFilter);
    return {
      ...overview,
      groups: overview.groups.filter((g) => {
        const u = g.underlying.toUpperCase();
        return u.includes(rawFilter)
          || u.includes(normFilter)
          || g.legs.some((l) => {
            const sym = l.symbol.toUpperCase();
            const disp = l.displaySymbol.toUpperCase();
            return sym.includes(rawFilter) || sym.includes(normFilter) || disp.includes(rawFilter) || disp.includes(normFilter);
          });
      }),
    };
  },
});
