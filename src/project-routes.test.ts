import { describe, expect, test } from "bun:test";
import { captureRouteLines, normalizeRoutes, pickRoute, routesFor, routesGuide } from "./project-routes.ts";
import { capturePrompt, routedSlug } from "./capture.ts";

const RAW = [
  { project: "quality-audit", label: "巡检平台", about: "巡检、质检规则、服务标准、作业中心、巡检类 persona", scope: "work" },
  { project: "voice-analytics", label: "VoiceAnalytics", about: "通话录音、转写、关联率看板", scope: "work" },
];

describe("normalizeRoutes", () => {
  test("合法条目原样留下，label 空时用 slug", () => {
    const r = normalizeRoutes([...RAW, { project: "x-y", about: "随便" }]);
    expect(r.map((x) => x.project)).toEqual(["quality-audit", "voice-analytics", "x-y"]);
    expect(r[2]).toEqual({ project: "x-y", label: "x-y", about: "随便", scope: "" });
  });
  test("不是数组、slug 不合法、缺 about、重复 project 的一律丢掉", () => {
    expect(normalizeRoutes(null)).toEqual([]);
    expect(normalizeRoutes({ project: "a", about: "b" })).toEqual([]);
    const r = normalizeRoutes([{ project: "../etc", about: "x" }, { project: "ok", about: "" }, "str", RAW[0], { ...RAW[0], label: "别的" }]);
    expect(r).toHaveLength(1);
    expect(r[0].label).toBe("巡检平台");
  });
  test("不认识的 scope 当不限", () => {
    expect(normalizeRoutes([{ project: "a", about: "b", scope: "boss" }])[0].scope).toBe("");
  });
});

describe("routesFor / pickRoute", () => {
  const routes = normalizeRoutes([...RAW, { project: "ownward", about: "个人工作台", scope: "private" }]);
  test("按 scope 筛；不分流（空 scope）全部可用", () => {
    expect(routesFor(routes, "work").map((r) => r.project)).toEqual(["quality-audit", "voice-analytics"]);
    expect(routesFor(routes, "private").map((r) => r.project)).toEqual(["ownward"]);
    expect(routesFor(routes, "")).toHaveLength(3);
  });
  test("模型回答只能落在候选里", () => {
    expect(pickRoute(" Quality-Audit ", routes)?.label).toBe("巡检平台");
    expect(pickRoute("", routes)).toBeNull();
    expect(pickRoute("voice-bot", routes)).toBeNull();
    expect(pickRoute(undefined, routes)).toBeNull();
  });
});

describe("收割归属（11-09 录音关联巡检被记成 voice-analytics 的回归）", () => {
  const routes = normalizeRoutes(RAW);
  test("模型判成巡检平台 → slug 改成 quality-audit", () => {
    expect(routedSlug("quality-audit", routes, "work")).toBe("quality-audit");
  });
  test("录音本身的业务仍归 voice-analytics；判不出不改", () => {
    expect(routedSlug("voice-analytics", routes, "work")).toBe("voice-analytics");
    expect(routedSlug("", routes, "work")).toBeNull();
  });
  test("不跨 scope：work 口径不会把私人会话改归公司项目", () => {
    expect(routedSlug("quality-audit", routes, "private")).toBeNull();
  });
  test("提示词：有口径才多要 project 字段，没口径与原来一致", () => {
    const withRoutes = capturePrompt("对话", routes);
    expect(withRoutes).toContain(`"project"`);
    expect(withRoutes).toContain("- quality-audit（巡检平台）：巡检、质检规则");
    expect(withRoutes).toContain("不按碰了哪个仓库或目录判断");
    const plain = capturePrompt("对话", []);
    expect(plain).not.toContain(`"project"`);
    expect(captureRouteLines([])).toEqual([]);
  });
});

describe("routesGuide（日报 / 晨会写稿）", () => {
  test("列出名称、slug 和归属说明", () => {
    const g = routesGuide(normalizeRoutes(RAW));
    expect(g).toContain("项目口径");
    expect(g).toContain("- 巡检平台（quality-audit）：巡检、质检规则、服务标准、作业中心、巡检类 persona");
    expect(g).toContain("- VoiceAnalytics（voice-analytics）：通话录音、转写、关联率看板");
  });
  test("没配口径 → 空串，提示词不变", () => {
    expect(routesGuide([])).toBe("");
  });
});
