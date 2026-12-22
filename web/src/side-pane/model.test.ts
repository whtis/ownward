import { describe, expect, test } from "bun:test";
import {
  activateSideTabState,
  classifySideWebUrl,
  closeOtherSideTabsState,
  closeSideTabState,
  formatFileLineQuote,
  makeFileTabInput,
  parseOwnwardShareUrl,
  upsertSideTab,
} from "./model.ts";
import { EMPTY_SIDE_PANE, type SidePaneState } from "./signals.ts";

describe("parseOwnwardShareUrl", () => {
  const ctx = {
    currentOrigin: "http://127.0.0.1:4517",
    workbenchOrigin: "https://own.example.com",
  };

  test("识别同源、本机回环镜像与公网工作台源的 /share/ 报告链接并剥离敏感 query", () => {
    expect(parseOwnwardShareUrl("/share/code/abcd123456", ctx, "季度报告")).toEqual({
      url: "/share/code/abcd123456",
      previewPath: "/share/code/abcd123456?preview=1",
      title: "季度报告",
      key: "share:/share/code/abcd123456",
    });

    expect(parseOwnwardShareUrl("http://localhost:4517/share/private/tok987654321", ctx)).toEqual({
      url: "http://localhost:4517/share/private/tok987654321",
      previewPath: "/share/private/tok987654321?preview=1",
      title: "share/tok98765",
      key: "share:/share/private/tok987654321",
    });

    expect(
      parseOwnwardShareUrl("https://own.example.com/share/code/tok123456789?code=999999&tab=2#summary", ctx, "https://own.example.com/share/code/tok123456789"),
    ).toEqual({
      url: "https://own.example.com/share/code/tok123456789#summary",
      previewPath: "/share/code/tok123456789?tab=2&preview=1#summary",
      title: "share/tok12345",
      key: "share:/share/code/tok123456789",
    });

    // 带 #code= 直达链接：站内预览剥离 #code=（免码 iframe），外开与复制保留 #code=；同时剥离 ?pwd=
    expect(
      parseOwnwardShareUrl("https://own.example.com/share/code/tok123456789#code=Z5PZ43", ctx, "季度报告"),
    ).toEqual({
      url: "https://own.example.com/share/code/tok123456789#code=Z5PZ43",
      previewPath: "/share/code/tok123456789?preview=1",
      title: "季度报告",
      key: "share:/share/code/tok123456789",
    });
    expect(
      parseOwnwardShareUrl("https://own.example.com/share/code/tok123456789?pwd=Z5PZ43#code=Z5PZ43&section-2", ctx, "季度报告"),
    ).toEqual({
      url: "https://own.example.com/share/code/tok123456789#code=Z5PZ43&section-2",
      previewPath: "/share/code/tok123456789?preview=1#section-2",
      title: "季度报告",
      key: "share:/share/code/tok123456789",
    });
  });

  test("拒绝外部源、非 share 路径、路径穿越与非 http(s) 协议", () => {
    expect(parseOwnwardShareUrl("https://evil.example/share/code/tok123456789", ctx)).toBeNull();
    expect(parseOwnwardShareUrl("http://127.0.0.1:4517/?tab=work", ctx)).toBeNull();
    expect(parseOwnwardShareUrl("/share/code/tok123456789/../secret", ctx)).toBeNull();
    expect(parseOwnwardShareUrl("javascript:alert(1)", ctx)).toBeNull();
  });
});

describe("classifySideWebUrl", () => {
  const baseCtx = {
    currentOrigin: "http://127.0.0.1:4517",
    workbenchOrigin: "https://own.example.com",
    isRemote: false,
    hasNativeHost: false,
  };

  test("本实例 /share/ 归入 share；本实例普通工作台地址绝不套娃", () => {
    const shareHit = classifySideWebUrl("https://own.example.com/share/link/abc12345678", baseCtx, "周报");
    expect(shareHit?.kind).toBe("share");
    expect(classifySideWebUrl("http://127.0.0.1:4517/?tab=work", baseCtx)).toBeNull();
    expect(classifySideWebUrl("http://localhost:4517/?tab=today", baseCtx)).toBeNull();
    expect(classifySideWebUrl("https://own.example.com/?tab=notes", baseCtx)).toBeNull();
  });

  test("本机其他端口回环服务在一期归入 loopback web，远程会话不拦截", () => {
    expect(classifySideWebUrl("http://localhost:5173/dashboard", baseCtx)).toEqual({
      kind: "web",
      url: "http://localhost:5173/dashboard",
      title: "localhost:5173/dashboard",
      key: "web:http://localhost:5173/dashboard",
      transport: "loopback",
    });
    expect(classifySideWebUrl("http://localhost:5173/dashboard", { ...baseCtx, isRemote: true })).toBeNull();
  });

  test("公网外部网站：一期无原生宿主时返回 null 交默认浏览器；二期声明原生宿主后路由至 native", () => {
    expect(classifySideWebUrl("https://www.google.com/search?q=ownward", baseCtx)).toBeNull();
    expect(classifySideWebUrl("https://github.com/whtis/ownward", { ...baseCtx, hasNativeHost: true }, "GitHub 仓库")).toEqual({
      kind: "web",
      url: "https://github.com/whtis/ownward",
      title: "GitHub 仓库",
      key: "web:https://github.com/whtis/ownward",
      transport: "native",
    });
    expect(classifySideWebUrl("file:///etc/passwd", { ...baseCtx, hasNativeHost: true })).toBeNull();
    expect(classifySideWebUrl("javascript:alert(1)", { ...baseCtx, hasNativeHost: true })).toBeNull();
  });
});

describe("标签页状态机与行引用格式化", () => {
  test("同文件去重并递增 jumpSeq，达到上限时淘汰最早非当前标签", () => {
    let s: SidePaneState = EMPTY_SIDE_PANE;
    const f1 = makeFileTabInput("/Users/dev/a.ts", { lineStart: 10 })!;
    s = upsertSideTab(s, f1, 3);
    expect(s.tabs.length).toBe(1);
    expect(s.open).toBe(true);
    expect(s.tabs[0]!.kind === "file" && s.tabs[0]!.jumpSeq).toBe(1);

    // 同一文件新行号：不新增标签，更新行号并递增 jumpSeq
    s = upsertSideTab(s, makeFileTabInput("/Users/dev/a.ts", { lineStart: 42, lineEnd: 48 })!, 3);
    expect(s.tabs.length).toBe(1);
    expect(s.tabs[0]!.kind === "file" && s.tabs[0]!.lineStart).toBe(42);
    expect(s.tabs[0]!.kind === "file" && s.tabs[0]!.lineEnd).toBe(48);
    expect(s.tabs[0]!.kind === "file" && s.tabs[0]!.jumpSeq).toBe(2);

    // 连续开满 4 个（上限 3）→ 最早的 a.ts 被淘汰
    s = upsertSideTab(s, makeFileTabInput("/Users/dev/b.ts")!, 3);
    s = upsertSideTab(s, makeFileTabInput("/Users/dev/c.ts")!, 3);
    s = upsertSideTab(s, makeFileTabInput("/Users/dev/d.ts")!, 3);
    expect(s.tabs.map((x) => x.id)).toEqual(["file:/Users/dev/b.ts", "file:/Users/dev/c.ts", "file:/Users/dev/d.ts"]);
    expect(s.activeId).toBe("file:/Users/dev/d.ts");

    // 切到中间标签后关闭它，应落到右侧邻居 d.ts
    s = activateSideTabState(s, "file:/Users/dev/c.ts");
    s = closeSideTabState(s, "file:/Users/dev/c.ts");
    expect(s.activeId).toBe("file:/Users/dev/d.ts");

    // 关闭其他标签
    s = closeOtherSideTabsState(s, "file:/Users/dev/b.ts");
    expect(s.tabs.map((x) => x.id)).toEqual(["file:/Users/dev/b.ts"]);

    // 关闭最后一个标签自动收起分栏
    s = closeSideTabState(s, "file:/Users/dev/b.ts");
    expect(s).toEqual(EMPTY_SIDE_PANE);
  });

  test("formatFileLineQuote 格式化单行与多行引用", () => {
    expect(formatFileLineQuote("~/workspace/app.ts", 12, 12, "  const x = 1;  ")).toBe("> `~/workspace/app.ts:L12`\n> const x = 1;\n\n");
    expect(formatFileLineQuote("~/workspace/app.ts", 12, 20, "ignored")).toBe("> `~/workspace/app.ts:L12-L20`\n\n");
    expect(formatFileLineQuote("~/workspace/app.ts", 5, 5, "   ")).toBe("> `~/workspace/app.ts:L5`\n\n");
  });
});
