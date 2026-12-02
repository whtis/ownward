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

  // 1) 显式携带期权元数据的合约（IBKR `secType="OPT"` 等）
  const assetHint = (input.assetClass || "").toUpperCase();
  if (assetHint === "OPT" || assetHint === "OPTION" || assetHint === "FOP" || (input.strike && input.right && input.expiry)) {
    const baseTicker = raw.split(/\s+/)[0]!.replace(/\.(US|HK|SH|SZ)$/, "");
    const right: "CALL" | "PUT" = /^P/i.test(String(input.right || "")) ? "PUT" : "CALL";
    const expiry = formatExpiry(String(input.expiry || ""));
    const strike = num(input.strike);
    const multiplier = num(input.multiplier) || 100;
    const isHk = ccy === "HKD" || mktHint.includes("HK") || mktHint.includes("SEHK");
    const underlying = isHk ? `${baseTicker.replace(/^0+/, "").padStart(5, "0")}.HK` : baseTicker;
    const ownupSymbol = isHk ? `${baseTicker.replace(/^0+/, "") || "0"}.HK` : `${baseTicker}.US`;
    return {
      displaySymbol: `${underlying} ${expiry} ${strike}${right === "CALL" ? "C" : "P"}`,
      underlying,
      ownupSymbol,
      market: isHk ? "HK" : "US",
      assetClass: "option",
      option: { expiry, right, strike, multiplier },
    };
  }

  // 2) 长桥美股期权格式：`NVDA261218C150000.US`（strike × 1000）
  const lbOpt = /^([A-Z]{1,6})(\d{6})([CP])(\d+)\.US$/.exec(raw);
  if (lbOpt) {
    const [, root, yymmdd, cp, strikeRaw] = lbOpt;
    const expiry = formatExpiry(yymmdd!);
    const right: "CALL" | "PUT" = cp === "P" ? "PUT" : "CALL";
    const strike = Number(strikeRaw) / 1000;
    return {
      displaySymbol: `${root} ${expiry} ${strike}${cp}`,
      underlying: root!,
      ownupSymbol: `${root}.US`,
      market: "US",
      assetClass: "option",
      option: { expiry, right, strike, multiplier: 100 },
    };
  }

  // 3) 标准 OCC 期权格式：`NVDA  261218C00150000` 或 `NVDA261218C00150000`
  const occOpt = /^([A-Z]{1,6})\s*(\d{6})([CP])(\d{8})$/.exec(raw);
  if (occOpt) {
    const [, root, yymmdd, cp, strike8] = occOpt;
    const expiry = formatExpiry(yymmdd!);
    const right: "CALL" | "PUT" = cp === "P" ? "PUT" : "CALL";
    const strike = Number(strike8) / 1000;
    return {
      displaySymbol: `${root} ${expiry} ${strike}${cp}`,
      underlying: root!,
      ownupSymbol: `${root}.US`,
      market: "US",
      assetClass: "option",
      option: { expiry, right, strike, multiplier: 100 },
    };
  }

  // 4) 港股：`700.HK` / `00700.HK` / 纯数字 + HKD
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

  // 5) A 股：`600519.SH` / `000001.SZ`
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

  // 6) 美股正股 / ETF：`NVDA.US` 或 `NVDA`
  const usClean = raw.replace(/\.US$/, "");
  const isUs = raw.endsWith(".US") || ccy === "USD" || mktHint === "US" || /^[A-Z][A-Z0-9.-]{0,7}$/.test(usClean);
  return {
    displaySymbol: usClean,
    underlying: usClean,
    ...(isUs && /^[A-Z][A-Z0-9.-]{0,7}$/.test(usClean) ? { ownupSymbol: `${usClean}.US` } : {}),
    market: isUs ? "US" : "OTHER",
    assetClass: assetHint === "FUND" ? "fund" : "equity",
  };
}

/** 纯函数：根据长桥返回的余额、持仓与补充实时行情拼出归一化快照。 */
export function parseLongbridgeData(
  balanceRaw: any,
  positionsRaw: any,
  quotesMap: Record<string, { lastDone?: number; name?: string }> = {},
  fx: Record<string, number> = { ...DEFAULT_FX_TO_USD },
  nowIso = new Date().toISOString(),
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

  const rawPos: any[] = [];
  if (Array.isArray(positionsRaw)) {
    rawPos.push(...positionsRaw);
  } else if (positionsRaw && typeof positionsRaw === "object") {
    if (Array.isArray(positionsRaw.channels)) {
      for (const ch of positionsRaw.channels) {
        if (Array.isArray(ch?.positions)) rawPos.push(...ch.positions);
        if (Array.isArray(ch?.stock_info)) rawPos.push(...ch.stock_info);
      }
    }
    if (Array.isArray(positionsRaw.positions)) rawPos.push(...positionsRaw.positions);
    if (Array.isArray(positionsRaw.list)) rawPos.push(...positionsRaw.list);
  }

  const legs: NormalizedPositionLeg[] = [];
  for (const p of rawPos) {
    if (!p || typeof p !== "object") continue;
    const qty = num(p.quantity ?? p.position ?? p.qty);
    if (!qty) continue;
    const rawSym = String(p.symbol || p.ticker || "").trim();
    if (!rawSym) continue;
    const ccy = String(p.currency || "USD").toUpperCase();
    const norm = normalizeInstrument({
      rawSymbol: rawSym,
      currency: ccy,
      market: String(p.market || ""),
      assetClass: String(p.asset_class || p.instrument_type || ""),
    });
    const avgCost = num(p.cost_price ?? p.avg_cost ?? p.average_cost ?? p.costPrice);
    const quoteHit = quotesMap[rawSym.toUpperCase()] || (norm.ownupSymbol ? quotesMap[norm.ownupSymbol.toUpperCase()] : undefined);
    const marketPrice = num(p.market_price ?? p.last_done ?? p.current_price ?? quoteHit?.lastDone) || avgCost;
    const mult = norm.option?.multiplier ?? 1;
    const marketValue = p.market_value !== undefined ? num(p.market_value) : qty * marketPrice * mult;
    const unrealizedPnl = p.unrealized_pnl !== undefined
      ? num(p.unrealized_pnl)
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

/** 纯函数：解析 IBKR 官方远程 MCP 返回的账户余额与持仓结构。 */
export function parseIbkrData(
  balanceRaw: any,
  positionsRaw: any,
  fx: Record<string, number> = { ...DEFAULT_FX_TO_USD },
  nowIso = new Date().toISOString(),
): BrokerSnapshot {
  let primaryCurrency = "USD";
  let netWorth = 0;
  let totalCash = 0;
  let buyingPower = 0;
  const cashMap = new Map<string, number>();

  const balObj = Array.isArray(balanceRaw) ? balanceRaw[0] : (balanceRaw?.balances || balanceRaw?.summary || balanceRaw);
  if (balObj && typeof balObj === "object") {
    // 1) IBKR Client Portal Ledger 形状：`{ BASE: { netliquidationvalue, cashbalance, exchangerate }, USD: {...}, HKD: {...} }`
    if (balObj.BASE && typeof balObj.BASE === "object") {
      for (const [k, ledger] of Object.entries(balObj as Record<string, any>)) {
        if (!ledger || typeof ledger !== "object") continue;
        if (k === "BASE") {
          primaryCurrency = String(ledger.currency || "USD").toUpperCase();
          netWorth = num(ledger.netliquidationvalue ?? ledger.netLiquidation);
          totalCash = num(ledger.cashbalance ?? ledger.totalcashvalue);
        } else if (/^[A-Z]{3}$/.test(k)) {
          const amt = num(ledger.cashbalance ?? ledger.settledcash);
          if (amt) cashMap.set(k, amt);
          const exRate = num(ledger.exchangerate);
          if (exRate > 0 && primaryCurrency === "USD" && k !== "USD") {
            fx[k] = exRate;
          }
        }
      }
    } else {
      // 2) 扁平摘要形状
      const getVal = (obj: any, keys: string[]): number => {
        for (const k of keys) {
          const v = obj[k];
          if (v && typeof v === "object" && "amount" in v) return num(v.amount);
          if (v && typeof v === "object" && "value" in v) return num(v.value);
          if (v !== undefined && v !== null) return num(v);
        }
        return 0;
      };
      primaryCurrency = String(balObj.currency || balObj.baseCurrency || balObj.NetLiquidation?.currency || "USD").toUpperCase();
      netWorth = getVal(balObj, ["netLiquidation", "NetLiquidation", "net_liquidation", "netLiquidationValue", "equityWithLoanValue", "total", "netWorth"]);
      totalCash = getVal(balObj, ["totalCashValue", "TotalCashValue", "cashBalance", "cash_balance", "settledCash", "cash"]);
      buyingPower = getVal(balObj, ["buyingPower", "BuyingPower", "buying_power", "availableFunds", "AvailableFunds"]);
      if (Array.isArray(balObj.cashBalances)) {
        for (const cb of balObj.cashBalances) {
          if (!cb || typeof cb !== "object") continue;
          const ic = String(cb.currency || primaryCurrency).toUpperCase();
          const amt = num(cb.balance ?? cb.amount ?? cb.cash);
          if (amt) cashMap.set(ic, (cashMap.get(ic) || 0) + amt);
        }
      } else if (totalCash) {
        cashMap.set(primaryCurrency, totalCash);
      }
    }
  }

  const rawPos: any[] = Array.isArray(positionsRaw)
    ? positionsRaw
    : Array.isArray(positionsRaw?.positions)
      ? positionsRaw.positions
      : Array.isArray(positionsRaw?.results)
        ? positionsRaw.results
        : [];

  const legs: NormalizedPositionLeg[] = [];
  for (const p of rawPos) {
    if (!p || typeof p !== "object") continue;
    const assetHint = String(p.assetClass ?? p.secType ?? p.instrumentType ?? "").toUpperCase();
    if (assetHint === "CASH" || assetHint === "FX") continue;
    const qty = num(p.position ?? p.quantity ?? p.pos ?? p.qty);
    if (!qty) continue;
    const rawSym = String(p.ticker ?? p.symbol ?? p.contractDesc ?? p.localSymbol ?? "").trim();
    if (!rawSym) continue;
    const ccy = String(p.currency || primaryCurrency || "USD").toUpperCase();
    const mult = num(p.multiplier) || (assetHint === "OPT" || assetHint === "FOP" ? 100 : 1);
    const norm = normalizeInstrument({
      rawSymbol: rawSym,
      currency: ccy,
      market: String(p.listingExchange ?? p.exchange ?? ""),
      assetClass: assetHint,
      expiry: p.expiry ?? p.lastTradeDateOrContractMonth ?? p.maturityDate,
      right: p.putOrCall ?? p.right,
      strike: p.strike !== undefined ? num(p.strike) : undefined,
      multiplier: mult,
    });

    const avgCostRaw = num(p.avgCost ?? p.avgPrice ?? p.averageCost);
    // IBKR TWS/CP 对期权的 avgCost 常带乘数（如 3.50 × 100 = 350），若 avgPrice 存在优先取单价
    const avgCost = p.avgPrice !== undefined
      ? num(p.avgPrice)
      : (norm.assetClass === "option" && mult > 1 && p.mktPrice !== undefined && avgCostRaw > num(p.mktPrice) * 25)
        ? avgCostRaw / mult
        : avgCostRaw;
    const marketPrice = num(p.mktPrice ?? p.marketPrice ?? p.lastPrice) || avgCost;
    const marketValue = p.mktValue !== undefined || p.marketValue !== undefined
      ? num(p.mktValue ?? p.marketValue)
      : qty * marketPrice * mult;
    const unrealizedPnl = p.unrealizedPnl !== undefined || p.unrealizedPNL !== undefined
      ? num(p.unrealizedPnl ?? p.unrealizedPNL)
      : avgCost > 0 ? (marketPrice - avgCost) * qty * mult : 0;

    legs.push({
      brokerId: "ibkr",
      brokerName: "IBKR",
      symbol: rawSym,
      displaySymbol: norm.displaySymbol,
      underlying: norm.underlying,
      ...(norm.ownupSymbol ? { ownupSymbol: norm.ownupSymbol } : {}),
      name: String(p.name ?? p.companyName ?? p.description ?? p.contractDesc ?? norm.displaySymbol).trim(),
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
    id: "ibkr",
    name: "IBKR 盈透证券",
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
        brokers: [],
        legs: [],
      };
      byUnderlying.set(leg.underlying, grp);
    } else if (leg.assetClass === "equity" && grp.name === grp.underlying && leg.name) {
      grp.name = leg.name;
    }
    grp.marketValueUsd = round2(grp.marketValueUsd + leg.marketValueUsd);
    grp.unrealizedPnlUsd = round2(grp.unrealizedPnlUsd + leg.unrealizedPnlUsd);
    if (leg.assetClass === "option") grp.optionContracts += leg.quantity;
    else grp.equityQuantity = round2(grp.equityQuantity + leg.quantity);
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
        const id = item.accountId ?? item.id ?? item.acctId ?? item.account;
        if (typeof id === "string" && id.trim()) return id.trim();
      }
    }
  }
  if (raw && typeof raw === "object") {
    for (const key of ["accounts", "accountIds", "list"]) {
      if (Array.isArray(raw[key])) {
        const sub = extractFirstAccountId(raw[key]);
        if (sub) return sub;
      }
    }
    const direct = raw.selectedAccount ?? raw.accountId ?? raw.id;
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
  const posTool = pickTool(
    tools,
    ["get_account_positions", "get_positions", "portfolio_positions", "account_positions", "positions"],
    /position/i,
  );
  if (!balTool && !posTool) {
    throw new Error(`IBKR MCP 未找到余额或持仓查询工具（共发现 ${tools.length} 个只读工具）`);
  }

  let accountId: string | undefined;
  const needAcct = (balTool && findAccountParamKey(balTool)) || (posTool && findAccountParamKey(posTool));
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

  const [balRaw, posRaw] = await Promise.all([
    balTool ? callRemoteMcpTool("ibkr", balTool.name, buildArgs(balTool), opts) : Promise.resolve({}),
    posTool ? callRemoteMcpTool("ibkr", posTool.name, buildArgs(posTool), opts) : Promise.resolve([]),
  ]);
  return parseIbkrData(balRaw, posRaw, fx);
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
  if (!balTool && !posTool) {
    throw new Error(`长桥 MCP 未找到余额或持仓查询工具（共发现 ${tools.length} 个只读工具）`);
  }

  const [balRaw, posRaw] = await Promise.all([
    balTool ? callRemoteMcpTool("longbridge", balTool.name, {}, opts) : Promise.resolve({}),
    posTool ? callRemoteMcpTool("longbridge", posTool.name, {}, opts) : Promise.resolve({}),
  ]);

  // 长桥 stock_positions 默认只给成本价不给最新现价：若有报价工具，批量补齐一次实时现价
  const initial = parseLongbridgeData(balRaw, posRaw, {}, fx);
  const quoteTool = pickTool(tools, ["quote", "realtime_quote", "security_quote", "get_quote", "quotes"], /(^quote$|realtime_quote|security_quote)/i);
  if (quoteTool && initial.legs.length > 0) {
    const symbols = [...new Set(initial.legs.map((l) => l.symbol))].slice(0, 50);
    const props = (quoteTool.inputSchema?.properties ?? {}) as Record<string, any>;
    const symKey = "symbols" in props ? "symbols" : "symbol" in props ? "symbol" : undefined;
    if (symKey) {
      try {
        const argVal = props[symKey]?.type === "array" ? symbols : symbols.join(",");
        const qRes: any = await callRemoteMcpTool("longbridge", quoteTool.name, { [symKey]: argVal }, opts);
        const qList = Array.isArray(qRes) ? qRes : Array.isArray(qRes?.list) ? qRes.list : Array.isArray(qRes?.quotes) ? qRes.quotes : [];
        const qMap: Record<string, { lastDone?: number; name?: string }> = {};
        for (const q of qList) {
          if (!q || typeof q !== "object" || !q.symbol) continue;
          const ld = num(q.last_done ?? q.lastDone ?? q.price ?? q.close);
          if (ld > 0) qMap[String(q.symbol).toUpperCase()] = { lastDone: ld, name: typeof q.name === "string" ? q.name : undefined };
        }
        if (Object.keys(qMap).length > 0) {
          return parseLongbridgeData(balRaw, posRaw, qMap, fx);
        }
      } catch {}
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
    const filterSym = typeof args.symbol === "string" ? args.symbol.trim().toUpperCase().replace(/\.US$/, "") : "";
    if (!filterSym) return overview;
    return {
      ...overview,
      groups: overview.groups.filter((g) =>
        g.underlying.toUpperCase().includes(filterSym)
        || g.legs.some((l) => l.symbol.toUpperCase().includes(filterSym) || l.displaySymbol.toUpperCase().includes(filterSym)),
      ),
    };
  },
});
