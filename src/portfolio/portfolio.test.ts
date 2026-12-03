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
    // IBKR 带空格分类股 & 方括号 OCC 期权 & 无方括号期权描述
    expect(normalizeInstrument({ rawSymbol: "BRK B", currency: "USD", assetClass: "STK" })).toMatchObject({
      displaySymbol: "BRK.B",
      underlying: "BRK.B",
      ownupSymbol: "BRK.B.US",
      market: "US",
      assetClass: "equity",
    });
    expect(normalizeInstrument({
      rawSymbol: "BRK B  MAR2027 440 P [BRKB  270319P00440000 100]",
      currency: "USD",
      assetClass: "OPT",
    })).toMatchObject({
      displaySymbol: "BRK.B 2027-03-19 440P",
      underlying: "BRK.B",
      ownupSymbol: "BRK.B.US",
      market: "US",
      assetClass: "option",
      option: { expiry: "2027-03-19", right: "PUT", strike: 440, multiplier: 100 },
    });
    expect(normalizeInstrument({
      rawSymbol: "NVDA   DEC18'26 166 C",
      currency: "USD",
      assetClass: "OPT",
    })).toMatchObject({
      displaySymbol: "NVDA 2026-12-18 166C",
      underlying: "NVDA",
      ownupSymbol: "NVDA.US",
      assetClass: "option",
      option: { expiry: "2026-12-18", right: "CALL", strike: 166, multiplier: 100 },
    });
    expect(normalizeInstrument({
      rawSymbol: "BRK B  MAR2027 440 P",
      currency: "USD",
      assetClass: "OPT",
    })).toMatchObject({
      displaySymbol: "BRK.B 2027-03 440P",
      underlying: "BRK.B",
      ownupSymbol: "BRK.B.US",
      assetClass: "option",
      option: { expiry: "2027-03", right: "PUT", strike: 440, multiplier: 100 },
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

  test("parseIbkrData 适配 IBKR 官方远程 MCP snake_case 余额数组、摘要、方括号 OCC 期权、空头负数与合法零值", () => {
    const snap = parseIbkrData(
      {
        balances: [
          {
            currency: "BASE",
            cash_balance: 5000,
            settled_cash: 5000,
            net_liquidation_value: 41250.5,
            exchange_rate: 1,
          },
          {
            currency: "USD",
            cash_balance: 3000,
            settled_cash: 3000,
            net_liquidation_value: 39250.5,
            exchange_rate: 1,
          },
          {
            currency: "HKD",
            cash_balance: 15600,
            settled_cash: 15600,
            exchange_rate: 0.1282051282,
          },
        ],
      },
      {
        positions: [
          {
            contract_id: 1001,
            contract_description: "ACME B",
            asset_class: "STK",
            currency: "USD",
            position: 10.5,
            market_price: 450,
            market_value: 4725,
            average_price: 420,
            unrealized_pnl: 315,
          },
          {
            contract_id: 1002,
            contract_description: "ACME B  MAR2027 440 P [ACMEB  270319P00440000 100]",
            asset_class: "OPT",
            currency: "USD",
            position: -1,
            market_price: 0.6,
            market_value: -60,
            average_price: 9.4,
            unrealized_pnl: 880,
          },
          {
            contract_id: 1003,
            contract_description: "BETA   DEC2026 150 C [BETA  261218C00150000 100]",
            // 故意省略 asset_class，验证仍可通过方括号 OCC 识别为期权
            currency: "USD",
            position: 2,
            market_price: 3.25,
            market_value: 650,
            average_price: 4.0,
            unrealized_pnl: -150,
          },
          {
            contract_id: 1004,
            contract_description: "GAMMA  JAN2027 80 C [GAMMA 270115C00080000 100]",
            asset_class: "OPT",
            currency: "USD",
            position: 1,
            market_price: 0,
            market_value: 0,
            average_price: 1.5,
            unrealized_pnl: -150,
          },
        ],
      },
      undefined,
      "2026-12-03T00:00:00.000Z",
      {
        currency: "USD",
        net_liquidation: 41250.5,
        total_cash_value: 5000,
        buying_power: 120000,
      },
    );

    expect(snap.currency).toBe("USD");
    expect(snap.netWorth).toBe(41250.5);
    expect(snap.netWorthUsd).toBe(41250.5);
    expect(snap.cash).toBe(5000);
    expect(snap.cashUsd).toBe(5000);
    expect(snap.buyingPower).toBe(120000);
    expect(snap.cashByCurrency).toEqual([
      { currency: "USD", amount: 3000, usdValue: 3000 },
      { currency: "HKD", amount: 15600, usdValue: 2000 },
    ]);
    expect(snap.legs).toHaveLength(4);

    const acmeStk = snap.legs[0]!;
    expect(acmeStk).toMatchObject({
      underlying: "ACME.B",
      ownupSymbol: "ACME.B.US",
      assetClass: "equity",
      quantity: 10.5,
      avgCost: 420,
      marketPrice: 450,
      marketValue: 4725,
      unrealizedPnl: 315,
    });

    const acmePut = snap.legs[1]!;
    expect(acmePut).toMatchObject({
      underlying: "ACME.B",
      ownupSymbol: "ACME.B.US",
      displaySymbol: "ACME.B 2027-03-19 440P",
      assetClass: "option",
      quantity: -1,
      avgCost: 9.4,
      marketPrice: 0.6,
      marketValue: -60,
      marketValueUsd: -60,
      unrealizedPnl: 880,
      option: { expiry: "2027-03-19", right: "PUT", strike: 440, multiplier: 100 },
    });

    const betaCall = snap.legs[2]!;
    expect(betaCall).toMatchObject({
      underlying: "BETA",
      displaySymbol: "BETA 2026-12-18 150C",
      assetClass: "option",
      quantity: 2,
      avgCost: 4,
      marketPrice: 3.25,
      marketValue: 650,
      unrealizedPnl: -150,
      option: { expiry: "2026-12-18", right: "CALL", strike: 150, multiplier: 100 },
    });

    const gammaZero = snap.legs[3]!;
    expect(gammaZero).toMatchObject({
      underlying: "GAMMA",
      assetClass: "option",
      marketPrice: 0,
      marketValue: 0,
      avgCost: 1.5,
      unrealizedPnl: -150,
    });

    // 同标的 ACME.B 正股与空头期权自动归并
    const overview = buildPortfolioOverview([
      { id: "ibkr", name: "IBKR 盈透证券", status: "connected", fromSnapshot: false, snapshot: snap },
    ]);
    expect(overview.totals.marketValueUsd).toBe(5315);
    expect(overview.totals.unrealizedPnlUsd).toBe(895);
    const acmeGrp = overview.groups.find((g) => g.underlying === "ACME.B")!;
    expect(acmeGrp.equityQuantity).toBe(10.5);
    expect(acmeGrp.optionContracts).toBe(-1);
    expect(acmeGrp.hasOptions).toBe(true);
    expect(acmeGrp.marketValueUsd).toBe(4665);
    expect(acmeGrp.unrealizedPnlUsd).toBe(1195);
  });

  test("保留小数股数精度、空头/净零期权 hasOptions 标记、OPT 优先读取 contract_description 与非 USD 基准汇率", () => {
    const fx: Record<string, number> = { USD: 1, HKD: 0.128, EUR: 1.06 };
    const hkdBaseSnap = parseIbkrData(
      {
        balances: [
          { currency: "BASE", cash_balance: 78000, net_liquidation_value: 234000, exchange_rate: 1 },
          { currency: "HKD", cash_balance: 39000, exchange_rate: 1 },
          { currency: "USD", cash_balance: 5000, exchange_rate: 7.8 },
        ],
        summary: { currency: "HKD", buying_power: 468000 },
      },
      {
        positions: [
          {
            contract_id: 2001,
            contract_description: "ASML",
            asset_class: "STK",
            currency: "USD",
            position: 4.007,
            market_price: 1000,
            market_value: 4007,
            average_price: 900,
            unrealized_pnl: 400.7,
          },
          {
            // 同时存在裸 symbol 与含 OCC 的 contract_description：不得丢失期权要素
            contract_id: 2002,
            symbol: "ORCL",
            contract_description: "ORCL   JAN2028 100 C [ORCL  280121C00100000 100]",
            asset_class: "OPT",
            currency: "USD",
            position: 1,
            market_price: 30,
            market_value: 3000,
            average_price: 25,
            unrealized_pnl: 500,
          },
          {
            contract_id: 2003,
            contract_description: "ORCL   JAN2028 110 P [ORCL  280121P00110000 100]",
            asset_class: "OPT",
            currency: "USD",
            position: -1,
            market_price: 12,
            market_value: -1200,
            average_price: 15,
            unrealized_pnl: 300,
          },
        ],
      },
      fx,
    );

    expect(hkdBaseSnap.currency).toBe("HKD");
    expect(fx.USD).toBe(1);
    expect(fx.HKD).toBeCloseTo(1 / 7.8, 6);
    expect(hkdBaseSnap.netWorthUsd).toBe(30000);
    expect(hkdBaseSnap.cashUsd).toBe(10000);
    expect(hkdBaseSnap.buyingPower).toBe(468000);

    const overview = buildPortfolioOverview([
      { id: "ibkr", name: "IBKR 盈透证券", status: "connected", fromSnapshot: false, snapshot: hkdBaseSnap },
    ], fx);

    const asml = overview.groups.find((g) => g.underlying === "ASML")!;
    expect(asml.equityQuantity).toBe(4.007);
    expect(asml.hasOptions).toBe(false);

    const orcl = overview.groups.find((g) => g.underlying === "ORCL")!;
    expect(orcl.optionContracts).toBe(0);
    expect(orcl.hasOptions).toBe(true);
    expect(orcl.legs.map((l) => l.displaySymbol)).toEqual(["ORCL 2028-01-21 100C", "ORCL 2028-01-21 110P"]);
  });

  test("getPortfolioOverview 并发补拉 get_account_summary 并在摘要失败时优雅降级", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "ownward-pf-summary-"));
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

      let summaryShouldFail = false;
      const calledTools: string[] = [];
      const mockFetch = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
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
                { name: "get_account_summary", description: "Read summary", inputSchema: { type: "object", properties: {} } },
                { name: "get_account_positions", description: "Read positions", inputSchema: { type: "object", properties: {} } },
              ],
            },
          });
        }
        if (rpc.method === "tools/call") {
          calledTools.push(rpc.params?.name);
          if (rpc.params?.name === "get_account_balances") {
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{
                  type: "text",
                  text: JSON.stringify({
                    balances: [
                      { currency: "BASE", cash_balance: 6000, net_liquidation_value: 26000, exchange_rate: 1 },
                      { currency: "USD", cash_balance: 6000, net_liquidation_value: 26000, exchange_rate: 1 },
                    ],
                  }),
                }],
              },
            });
          }
          if (rpc.params?.name === "get_account_summary") {
            if (summaryShouldFail) return new Response("summary unavailable", { status: 503 });
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{
                  type: "text",
                  text: JSON.stringify({ currency: "USD", net_liquidation: 26000, total_cash_value: 6000, buying_power: 78000 }),
                }],
              },
            });
          }
          if (rpc.params?.name === "get_account_positions") {
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                content: [{
                  type: "text",
                  text: JSON.stringify({
                    positions: [
                      {
                        contract_id: 3001,
                        contract_description: "BRK B  MAR2027 440 P [BRKB  270319P00440000 100]",
                        asset_class: "OPT",
                        currency: "USD",
                        position: -2,
                        market_price: 1.25,
                        market_value: -250,
                        average_price: 5.5,
                        unrealized_pnl: 850,
                      },
                    ],
                  }),
                }],
              },
            });
          }
        }
        return new Response("err", { status: 500 });
      }) as unknown as typeof fetch;

      const full = await getPortfolioOverview({ dataRoot, force: true, fetchImpl: mockFetch });
      expect(calledTools).toEqual(expect.arrayContaining(["get_account_balances", "get_account_summary", "get_account_positions"]));
      expect(full.accounts.find((a) => a.id === "ibkr")?.buyingPower).toBe(78000);
      expect(full.groups[0]?.underlying).toBe("BRK.B");
      expect(full.groups[0]?.hasOptions).toBe(true);
      expect(full.groups[0]?.optionContracts).toBe(-2);

      // summary 失败时不拖垮余额与持仓读取
      summaryShouldFail = true;
      const degraded = await getPortfolioOverview({ dataRoot, force: true, fetchImpl: mockFetch });
      const ibAcc = degraded.accounts.find((a) => a.id === "ibkr")!;
      expect(ibAcc.status).toBe("connected");
      expect(ibAcc.netWorthUsd).toBe(26000);
      expect(ibAcc.buyingPower).toBeUndefined();
      expect(degraded.groups).toHaveLength(1);
    } finally {
      resetMcpOAuthRuntimeForTest();
      resetPortfolioCacheForTest();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  test("parseIbkrData 直接输入 get_account_summary 扁平 snake_case 时正确解析净值、现金与购买力", () => {
    const snap = parseIbkrData(
      {
        currency: "USD",
        net_liquidation: 25000.25,
        total_cash_value: -1200.5,
        buying_power: 48000,
      },
      { positions: [] },
    );
    expect(snap.netWorthUsd).toBe(25000.25);
    expect(snap.cash).toBe(-1200.5);
    expect(snap.cashUsd).toBe(-1200.5);
    expect(snap.buyingPower).toBe(48000);
  });
});
