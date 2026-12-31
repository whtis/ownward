// /next React 19 运行时桥接层与跨端切回链接回归单测。
import { describe, expect, test } from "bun:test";
import { computed, signal } from "@preact/signals-react";
import { Window } from "happy-dom";
import { normalizeIntrinsicProps, parseCssText, wrapComponent, wrapDomEventHandler } from "./compat/jsx-runtime.ts";
import { buildLegacyExitHref } from "./i18n.ts";

describe("React 19 JSX/Signals 桥接纯逻辑", () => {
  test("parseCssText 将字符串 style（含 CSS 自定义变量 --nx-* 与括号内分号）转换为 React style 对象", () => {
    expect(
      parseCssText('--nx-rail-w:248px; background-color: var(--surface-1); background-image: url("data:image/svg+xml;utf8,a"); max-width: 960px'),
    ).toEqual({
      "--nx-rail-w": "248px",
      backgroundColor: "var(--surface-1)",
      backgroundImage: 'url("data:image/svg+xml;utf8,a")',
      maxWidth: "960px",
    });
  });

  test("normalizeIntrinsicProps 转换 class/for/onDblClick/SVG 属性、解包 Signal 属性并保护受控与非受控表单", () => {
    const dynamicTitle = signal("测试标题");
    const onInput = (e: any) => e.isComposing;
    const onDbl = () => {};

    const divProps = normalizeIntrinsicProps("div", {
      class: "nx-shell",
      className: "extra",
      style: "--nx-list-w:288px",
      title: dynamicTitle,
      translate: false,
      referrerpolicy: "no-referrer",
      onDblClick: onDbl,
    });
    expect(divProps).toEqual({
      className: "nx-shell extra",
      style: { "--nx-list-w": "288px" },
      title: "测试标题",
      translate: "no",
      referrerPolicy: "no-referrer",
      onDoubleClick: wrapDomEventHandler(onDbl),
    });

    const svgProps = normalizeIntrinsicProps("path", {
      "stroke-width": 1.5,
      "stroke-linecap": "round",
      "fill-rule": "evenodd",
      "font-size": 12,
    });
    expect(svgProps).toEqual({
      strokeWidth: 1.5,
      strokeLinecap: "round",
      fillRule: "evenodd",
      fontSize: 12,
    });

    // 受控 input 仅传 onInput 时自动映射为 React onChange；value=null 归一化为空串，并把 nativeEvent.isComposing 透传到合成事件上
    const controlledInput = normalizeIntrinsicProps("input", {
      value: null,
      onInput,
    });
    expect(controlledInput).toEqual({
      value: "",
      onChange: wrapDomEventHandler(onInput),
    });
    const fakeSyntheticEvent: any = { nativeEvent: { isComposing: true } };
    expect(controlledInput.onChange(fakeSyntheticEvent)).toBe(true);
    expect(fakeSyntheticEvent.isComposing).toBe(true);

    // 非受控 textarea（如 Composer 中文输入法组字框）保留原生 onInput 不转受控
    const uncontrolledTextarea = normalizeIntrinsicProps("textarea", {
      rows: 1,
      onInput,
    });
    expect(uncontrolledTextarea).toEqual({
      rows: 1,
      onInput: wrapDomEventHandler(onInput),
    });
  });

  test("wrapComponent 幂等缓存且完整保留 lazyPage.preload 静态方法", () => {
    const fn = Object.assign(function MyLazy() { return null; }, {
      preload: () => Promise.resolve(),
    });
    const w1 = wrapComponent(fn);
    const w2 = wrapComponent(fn);
    expect(w1).toBe(w2);
    expect(typeof w1.preload).toBe("function");
    expect(wrapComponent(w1)).toBe(w1);
  });
});

describe("buildLegacyExitHref 跨端返回旧版契约", () => {
  test("iOS/Android App 返回 ownward-shell://exit-next，桌面与网页精确跳回对应 / 或 /library 路由", () => {
    expect(buildLegacyExitHref("ios", "work", "20261231-task1", "/next", "?tab=work&item=20261231-task1")).toBe(
      "ownward-shell://exit-next?tab=work&item=20261231-task1",
    );
    expect(buildLegacyExitHref("android", "today", null, "/next", "?tab=today")).toBe(
      "ownward-shell://exit-next?tab=today",
    );
    expect(buildLegacyExitHref("ios", "notes", null, "/next/library", "?path=notes%2Ftodo.md")).toBe(
      "ownward-shell://exit-next?tab=notes&path=notes%2Ftodo.md",
    );
    expect(buildLegacyExitHref("android", "notes", null, "/next/library", "?tab=shares")).toBe(
      "ownward-shell://exit-next?tab=notes&sub=shares",
    );
    expect(buildLegacyExitHref("web", "work", "20261231-task1", "/next", "?tab=work&item=20261231-task1")).toBe(
      "/?tab=work&item=20261231-task1",
    );
    expect(buildLegacyExitHref("desktop", "notes", null, "/next/library", "?tab=shares")).toBe(
      "/library?tab=shares",
    );
  });
});

describe("React 19 createRoot + Signals 动态重绘验证", () => {
  test("signal.value 变更在真实 React 19 Fiber 组件中自动触发 DOM 更新", async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const win = new Window({ url: "http://127.0.0.1:4517/next" });
    const keys = ["window", "document", "navigator", "HTMLElement", "Node", "Element", "Event"] as const;
    const saved = new Map<string, unknown>();
    for (const k of keys) {
      saved.set(k, (globalThis as any)[k]);
      (globalThis as any)[k] = (win as any)[k];
    }
    try {
      const { act } = await import("react");
      const { createRoot } = await import("react-dom/client");
      const { jsx, jsxDEV } = await import("./compat/jsx-runtime.ts");

      const count = signal(1);
      const elapsed = computed(() => `${count.value}s`);
      function Counter() {
        return jsxDEV("div", {
          children: [
            jsx("button", {
              type: "button",
              class: "nx-btn",
              style: "--nx-rail-w:248px",
              onClick: () => { count.value += 1; },
              children: `Count: ${count.value}`,
            }),
            jsx("span", {
              class: "mono",
              children: elapsed,
            }),
          ],
        }, undefined, true);
      }

      const host = document.createElement("div");
      document.body.appendChild(host);
      let root!: ReturnType<typeof createRoot>;
      await act(async () => {
        root = createRoot(host);
        root.render(jsx(Counter, {}));
      });

      const btn = host.querySelector("button")!;
      const span = host.querySelector("span.mono")!;
      expect(btn.className).toBe("nx-btn");
      expect(btn.style.getPropertyValue("--nx-rail-w")).toBe("248px");
      expect(btn.textContent).toBe("Count: 1");
      expect(span.textContent).toBe("1s");

      await act(async () => {
        count.value = 42;
      });
      expect(btn.textContent).toBe("Count: 42");
      expect(span.textContent).toBe("42s");

      await act(async () => {
        root.unmount();
      });
      host.remove();
    } finally {
      for (const [k, v] of saved.entries()) (globalThis as any)[k] = v;
    }
  });

  test("useErrorBoundary 真实捕获子组件渲染异常并支持 reset 恢复", async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const win = new Window({ url: "http://127.0.0.1:4517/next" });
    const keys = ["window", "document", "navigator", "HTMLElement", "Node", "Element", "Event"] as const;
    const saved = new Map<string, unknown>();
    const origConsoleErr = console.error;
    console.error = () => {};
    for (const k of keys) {
      saved.set(k, (globalThis as any)[k]);
      (globalThis as any)[k] = (win as any)[k];
    }
    try {
      const { act } = await import("react");
      const { createRoot } = await import("react-dom/client");
      const { jsx } = await import("./compat/jsx-runtime.ts");
      const { useErrorBoundary } = await import("./compat/hooks.ts");

      const shouldCrash = signal(true);
      function Boom() {
        if (shouldCrash.value) throw new Error("boom-child");
        return jsx("p", { children: "recovered-ok" });
      }
      function Guarded() {
        const [err, reset] = useErrorBoundary();
        if (err) {
          return jsx("button", {
            type: "button",
            onClick: () => {
              shouldCrash.value = false;
              reset();
            },
            children: `caught:${(err as Error).message}`,
          });
        }
        return jsx(Boom, {});
      }

      const host = document.createElement("div");
      document.body.appendChild(host);
      let root!: ReturnType<typeof createRoot>;
      await act(async () => {
        root = createRoot(host);
        root.render(jsx(Guarded, {}));
      });
      const fallbackBtn = host.querySelector("button")!;
      expect(fallbackBtn.textContent).toBe("caught:boom-child");

      await act(async () => {
        fallbackBtn.click();
      });
      expect(host.querySelector("p")?.textContent).toBe("recovered-ok");

      await act(async () => {
        root.unmount();
      });
      host.remove();
    } finally {
      console.error = origConsoleErr;
      for (const [k, v] of saved.entries()) (globalThis as any)[k] = v;
    }
  });
});
