import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  listCustomViews,
  removeOrResetCustomView,
  setCustomViewEnabled,
  setCustomViewPinned,
  upsertCustomView,
} from "./custom-views.ts";
import { resetPluginsForTest, routePlugins } from "./loader.ts";

describe("Custom Views 自定义功能视图注册表与 REST 路由", () => {
  test("默认内置资产总览、运行洞察（声明式）与消息外部会话种子视图，且默认不占用左侧栏", () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-cv-"));
    try {
      const { views, pinned } = listCustomViews([], dir);
      expect(views.map((v) => v.id)).toEqual(["portfolio", "insights", "sources"]);
      expect(views[0]?.kind).toBe("declarative");
      expect(views[0]?.dataSource?.path).toBe("/api/portfolio");
      expect(views[1]?.kind).toBe("declarative");
      expect(views[1]?.dataSource?.path).toBe("/api/insights");
      expect(views[1]?.controls?.[0]).toMatchObject({ param: "days", defaultValue: "7" });
      expect(views[1]?.sections?.some((s) => s.type === "trend-bars")).toBe(true);
      expect(views[1]?.sections?.some((s) => s.type === "bar-list")).toBe(true);
      const holdingsSection = views[0]?.sections?.find((s) => s.id === "holdings");
      expect(holdingsSection?.filters?.find((f) => f.key === "options")).toEqual({
        key: "options",
        label: "含期权",
        field: "hasOptions",
        equals: true,
      });
      expect(pinned).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("支持固定到左侧栏、自定义新建声明式看板、编辑覆盖与重置种子视图", () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-cv-"));
    try {
      const afterPin = setCustomViewPinned("portfolio", true, [], dir);
      expect(afterPin.pinned.map((p) => p.id)).toEqual(["portfolio"]);

      const created = upsertCustomView({
        id: "option-radar",
        name: "期权雷达",
        shortName: "期权",
        icon: "chart",
        kind: "declarative",
        pinned: true,
        dataSource: { type: "mcp", appId: "local", toolName: "ownup_signals" },
        sections: [{ id: "s1", title: "异动列表", type: "table", rowsPath: "items", columns: [{ key: "sym", label: "标的", path: "symbol" }] }],
      }, [], dir);
      expect(created.saved.id).toBe("option-radar");
      expect(created.pinned.map((p) => p.id)).toEqual(["portfolio", "option-radar"]);

      // 停用后不再出现在左侧栏 pinned 列表
      const afterDisable = setCustomViewEnabled("option-radar", false, [], dir);
      expect(afterDisable.pinned.map((p) => p.id)).toEqual(["portfolio"]);

      // 修改种子视图名称后再重置应恢复默认
      upsertCustomView({ id: "portfolio", name: "我的券商总览", kind: "declarative", pinned: true, dataSource: { type: "http", path: "/api/portfolio" } }, [], dir);
      expect(listCustomViews([], dir).views.find((v) => v.id === "portfolio")?.name).toBe("我的券商总览");
      const resetRes = removeOrResetCustomView("portfolio", [], dir);
      expect(resetRes.reset).toBe(true);
      expect(resetRes.views.find((v) => v.id === "portfolio")?.name).toBe("资产总览");
      expect(resetRes.pinned).toEqual([]);

      // 删除用户自建视图
      const delRes = removeOrResetCustomView("option-radar", [], dir);
      expect(delRes.ok).toBe(true);
      expect(delRes.reset).toBe(false);
      expect(delRes.views.some((v) => v.id === "option-radar")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("安全校验：拒绝 javascript: iframe 地址、非 /api/ HTTP 数据源与写操作 MCP 工具", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-cv-sec-"));
    const pRoot = mkdtempSync(join(tmpdir(), "ownward-plg-sec-"));
    try {
      expect(() => upsertCustomView({
        id: "bad-iframe",
        name: "Bad",
        kind: "iframe",
        iframeUrl: "javascript:alert(1)",
      }, [], dir)).toThrow();

      expect(() => upsertCustomView({
        id: "bad-http",
        name: "Bad HTTP",
        kind: "declarative",
        dataSource: { type: "http", path: "https://evil.example.com/steal" },
      }, [], dir)).toThrow();

      const badMcpReq = new Request("http://127.0.0.1:4517/api/plugins/views/mcp-data", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appId: "ibkr", toolName: "place_order", args: {} }),
      });
      const res = await routePlugins(badMcpReq, new URL(badMcpReq.url), { root: pRoot, dataRoot: dir });
      expect(res?.status).toBe(403);

      // 声明式 actions 严格过滤站内 ?tab=... 路由，外部或 javascript: 地址必须被剔除
      const saved = upsertCustomView({
        id: "safe-links-check",
        name: "Safe Links",
        kind: "declarative",
        dataSource: { type: "http", path: "/api/insights" },
        actions: [
          { label: "恶意", route: "javascript:alert(1)" },
          { label: "外链", route: "https://evil.example.com" },
          { label: "合法", route: "?tab=settings&item=status" },
        ],
      }, [], dir);
      expect(saved.saved.actions).toEqual([{ label: "合法", route: "?tab=settings&item=status" }]);
    } finally {
      resetPluginsForTest();
      rmSync(dir, { recursive: true, force: true });
      rmSync(pRoot, { recursive: true, force: true });
    }
  });
});
