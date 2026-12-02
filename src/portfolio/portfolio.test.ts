import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { resetMcpOAuthRuntimeForTest, writeStoredMcpOAuth } from "../plugins/mcp-oauth.ts";
import {
  buildPortfolioOverview,
  getPortfolioOverview,
  normalizeInstrument,
  parseIbkrData,
  parseLongbridgeData,
  resetPortfolioCacheForTest,
} from "./index.ts";

describe("IBKR + 长桥双账户资产归一化与跨券商合并", () => {
  test("normalizeInstrument 统一美股、港股 5 位代码、OCC 与长桥期权符号", () => {
    expect(normalizeInstrument({ rawSymbol: "NVDA.US", currency: "USD" })).toMatchObject({
      underlying: "NVDA",
      ownupSymbol: "NVDA.US",
      market: "US",
      assetClass: "equity",
    });
    expect(normalizeInstrument({ rawSymbol: "700.HK", currency: "HKD" })).toMatchObject({
      underlying: "00700.HK",
      ownupSymbol: "700.HK",
      market: "HK",
      assetClass: "equity",
    });
    expect(normalizeInstrument({ rawSymbol: "700", currency: "HKD", market: "SEHK" })).toMatchObject({
      underlying: "00700.HK",
      ownupSymbol: "700.HK",
      market: "HK",
      assetClass: "equity",
    });
    expect(normalizeInstrument({ rawSymbol: "NVDA261218C150000.US", currency: "USD" })).toMatchObject({
      underlying: "NVDA",
      ownupSymbol: "NVDA.US",
      assetClass: "option",
      option: { expiry: "2026-12-18", right: "CALL", strike: 150, multiplier: 100 },
    });
    expect(normalizeInstrument({
      rawSymbol: "NVDA",
      currency: "USD",
      assetClass: "OPT",
      expiry: "20261218",
      right: "P",
      strike: 140,
      multiplier: 100,
    })).toMatchObject({
      underlying: "NVDA",
      assetClass: "option",
      option: { expiry: "2026-12-18", right: "PUT", strike: 140, multiplier: 100 },
    });
  });

  test("同标的跨 IBKR 与长桥合并头寸、汇率折算与持仓代码提取", () => {
    const ibkr = parseIbkrData(
      { currency: "USD", netLiquidation: 80000, totalCashValue: 20000, buyingPower: 120000 },
      [
        { symbol: "NVDA", secType: "STK", currency: "USD", position: 100, avgPrice: 120, mktPrice: 140, mktValue: 14000, unrealizedPnl: 2000, name: "NVIDIA Corp" },
        { symbol: "NVDA", secType: "OPT", expiry: "20261218", right: "C", strike: 150, multiplier: 100, currency: "USD", position: 2, avgPrice: 8, mktPrice: 12, mktValue: 2400, unrealizedPnl: 800 },
        { symbol: "700", secType: "STK", currency: "HKD", exchange: "SEHK", position: 200, avgPrice: 380, mktPrice: 410, mktValue: 82000, unrealizedPnl: 6000, name: "Tencent" },
      ],
    );

    const lb = parseLongbridgeData(
      { list: [{ currency: "USD", net_assets: "35000", total_cash: "7000", buy_power: "50000", cash_infos: [{ currency: "USD", available_cash: "7000" }] }] },
      {
        channels: [{
          account_channel: "lb",
          positions: [
            { symbol: "NVDA.US", symbol_name: "英伟达", currency: "USD", quantity: "200", cost_price: "130" },
          ],
        }],
      },
      { "NVDA.US": { lastDone: 140, name: "英伟达" } },
    );

    const overview = buildPortfolioOverview([
      { id: "ibkr", name: "IBKR 盈透证券", status: "connected", fromSnapshot: false, snapshot: ibkr },
      { id: "longbridge", name: "长桥证券 Longbridge", status: "connected", fromSnapshot: false, snapshot: lb },
    ]);

    expect(overview.totals.connectedCount).toBe(2);
    expect(overview.totals.netWorthUsd).toBe(115000);
    expect(overview.totals.cashUsd).toBe(27000);
    expect(overview.heldSymbols).toEqual(["700.HK", "NVDA.US"]);

    const nvda = overview.groups.find((g) => g.underlying === "NVDA")!;
    expect(nvda.brokers).toEqual(["ibkr", "longbridge"]);
    expect(nvda.equityQuantity).toBe(300);
    expect(nvda.optionContracts).toBe(2);
    expect(nvda.marketValueUsd).toBe(14000 + 2400 + 28000);
    expect(nvda.unrealizedPnlUsd).toBe(2000 + 800 + 2000);
  });

  test("getPortfolioOverview 支持单边令牌失效时的本地快照优雅降级", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "ownward-pf-degrade-"));
    try {
      resetMcpOAuthRuntimeForTest();
      resetPortfolioCacheForTest();
      const nowMs = Date.now();
      writeStoredMcpOAuth({
        id: "ibkr",
        mcpUrl: "https://api.ibkr.com/v1/api/mcp-public",
        accessToken: "tok-ib",
        expiresAtMs: nowMs + 3600_000,
        updatedAt: new Date(nowMs).toISOString(),
      }, dataRoot);

      let ibkrAlive = true;
      const mockFetch = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        if (!ibkrAlive) return new Response("expired", { status: 401 });
        const rpc = JSON.parse(String(init?.body || "{}"));
        if (rpc.method === "initialize") {
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-03-26", capabilities: {} } });
        }
        if (rpc.method === "notifications/initialized") return new Response("", { status: 202 });
        if (rpc.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                { name: "get_account_balances", description: "Read balances", inputSchema: { type: "object", properties: {} } },
                { name: "get_account_positions", description: "Read positions", inputSchema: { type: "object", properties: {} } },
              ],
            },
          });
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "get_account_balances") {
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify({ currency: "USD", netLiquidation: 50000, totalCashValue: 10000 }) }] } });
        }
        if (rpc.method === "tools/call" && rpc.params?.name === "get_account_positions") {
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify([{ symbol: "QQQ", secType: "STK", currency: "USD", position: 80, avgPrice: 450, mktPrice: 500, mktValue: 40000, unrealizedPnl: 4000 }]) }] } });
        }
        return new Response("err", { status: 500 });
      }) as unknown as typeof fetch;

      const first = await getPortfolioOverview({ dataRoot, force: true, fetchImpl: mockFetch });
      expect(first.totals.netWorthUsd).toBe(50000);
      expect(first.accounts.find((a) => a.id === "ibkr")?.status).toBe("connected");
      expect(first.accounts.find((a) => a.id === "longbridge")?.status).toBe("disconnected");

      // 模拟随后 IBKR OAuth 令牌 401 失效：应保留上次 50000 快照并标明 fromSnapshot=true
      ibkrAlive = false;
      resetMcpOAuthRuntimeForTest();
      const second = await getPortfolioOverview({ dataRoot, force: true, fetchImpl: mockFetch });
      const ibAcc = second.accounts.find((a) => a.id === "ibkr")!;
      expect(ibAcc.status).toBe("expired");
      expect(ibAcc.fromSnapshot).toBe(true);
      expect(ibAcc.netWorthUsd).toBe(50000);
      expect(second.groups[0]?.underlying).toBe("QQQ");
    } finally {
      resetMcpOAuthRuntimeForTest();
      resetPortfolioCacheForTest();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
