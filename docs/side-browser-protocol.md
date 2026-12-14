# 右侧多标签分栏与原生侧边浏览器扩展协议（Side Browser Protocol v1）

本文档定义 Ownward 右侧多标签分栏（`web/src/side-pane/`）的分期边界与二期开源扩展协议，供希望为 macOS `Ownward.app`（`WKWebView`）、Electron（`WebContentsView`）或 Tauri 桌面壳贡献「右侧分栏内嵌外部网页（如 Google / GitHub / 飞书）」能力的开发者参考。

## 1. 架构分层：一期内置 vs 二期开源预留

右侧多标签分栏在前端统一采用 `SidePaneTab = "file" | "share" | "web"` 模型，停靠列宽、分割条拖拽、窄屏浮层、与「过程与改动 / 会话栏」的互斥以及快捷键（`⌘\` / `Esc`）全部共用一套壳：

| 标签类型 | 形态 / 传输方式 | 当前状态 | 说明 |
| --- | --- | --- | --- |
| `file` | `/api/local-files/preview` | **一期已内置** | 本地 `file://` 链接与上传附件卡片：Markdown 渲染/源码、JSON 格式化/原文、代码行号定位与点选引用到对话输入框、图片预览、压缩包/二进制下载与访达定位 |
| `share` | 同源沙箱 `<iframe>`（`?preview=1`） | **一期已内置** | 本 Ownward 实例发出的 `/share/{code,link,private,auth}/<token>` 报告链接，复用现有 opaque-origin 沙箱 CSP（无 `allow-same-origin`），本人免码预览 |
| `web` (`transport: "loopback"`) | 受控 `<iframe>` | **一期已内置** | 本机回环地址（`http://localhost:*` / `http://127.0.0.1:*`，排除 Ownward 自身源），仅本机会话启用；远程会话展示安全提示与新标签入口 |
| `web` (`transport: "native"`) | 桌面原生宿主嵌入 WebView | **二期开源预留** | 公网外部网站（如 Google、GitHub、飞书等带 `X-Frame-Options` / `frame-ancestors` 站点）。未检测到原生宿主能力时自动保持系统默认浏览器打开，绝不尝试失败的空白 `<iframe>` 或剥离安全头反代 |

## 2. 能力协商（Capability Negotiation）

前端只通过显式能力声明决定是否把公网 `http(s)` 外链路由到右侧原生 `web` 标签，默认关闭：

### 方式 A：通过桌面桥接 `window.__ownwardDesktop`（推荐，适用于 `clients/macos/Ownward.swift`）

桌面壳在注入 `window.__ownwardDesktop` 时声明能力：

```ts
window.__ownwardDesktop = {
  isDesktop: true,
  // ... 既有字段
  capabilities: {
    sideBrowser: true,
    sideBrowserProtocolVersion: 1,
  },
  post(action, payload) {
    window.webkit.messageHandlers.ownwardDesktop.postMessage({ action, payload });
  },
};
```

前端在 `web/src/desktop-bridge.ts` 中通过 `hasNativeSideBrowser()` 读取该标记，仅在 `capabilities.sideBrowser === true && typeof post === "function"` 时启用 `transport: "native"`。

### 方式 B：显式注册自定义适配器（适用于 Electron / Tauri / 独立包装壳）

前端在 `web/src/side-pane/host-bridge.ts` 暴露了 `registerSideBrowserHost(adapter: SideBrowserHostAdapter | null)`，第三方壳可直接注入实现相同生命周期方法的适配器对象。

## 3. JS → Native 指令协议（Protocol v1）

所有指令经 `window.__ownwardDesktop.post(action, payload)` 发送，坐标单位均为 Web 视口 CSS 像素（左上角原点）并附带 `dpr`：

```ts
interface SideBrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
  dpr: number;
}
```

| `action` | `payload` | 宿主职责 |
| --- | --- | --- |
| `sideBrowser.mount` | `{ tabId: string, url: string, rect: SideBrowserRect, protocolVersion: 1 }` | 按 `tabId` 创建或复用池化 WebView，加载合法 `http(s)` URL，并将其 frame 摆放到 `rect` |
| `sideBrowser.navigate` | `{ tabId: string, url: string }` | 在已有 `tabId` 对应的 WebView 中导航到新 URL |
| `sideBrowser.resize` | `{ tabId: string, rect: SideBrowserRect }` | 随窗口缩放、分割条拖拽或侧栏开合实时同步原生视图几何位置 |
| `sideBrowser.setVisible` | `{ tabId: string, visible: boolean }` | 控制显隐。**当页面打开 `<dialog>`、`⌘K` 或更上层浮层时，前端会自动发 `visible: false`，宿主必须立即隐藏原生子视图，避免盖住 Web 弹层** |
| `sideBrowser.goBack` | `{ tabId: string }` | 触发历史后退 |
| `sideBrowser.goForward` | `{ tabId: string }` | 触发历史前进 |
| `sideBrowser.reload` | `{ tabId: string }` | 刷新当前页 |
| `sideBrowser.unmount` | `{ tabId: string }` | 释放或回收该 `tabId` 对应的原生 WebView（标签关闭、切换或分栏收起时触发） |
| `sideBrowser.openExternal` | `{ url: string }` | 用系统默认浏览器打开该链接（可选；未实现时前端回退普通 `<a target="_blank">`） |

## 4. Native → JS 状态回传事件

原生宿主在导航开始、完成、标题/URL 变化、历史栈变化或加载报错时，向主工作台 WebView 派发标准 `CustomEvent`：

```js
window.dispatchEvent(new CustomEvent("ownward-side-browser-state", {
  detail: {
    tabId: "web:https://github.com/whtis/ownward",
    url: "https://github.com/whtis/ownward",
    title: "whtis/ownward",
    loading: false,
    canGoBack: true,
    canGoForward: false,
    error: null,
  },
}));
```

`web/src/side-pane/SidePane.tsx` 中的 `<NativeWebSlot />` 会订阅该事件并更新后退/前进/地址栏/错误重试 UI。

## 5. 贡献 PR 必须守住的安全与体验红线

向 Ownward 提交二期原生侧边浏览器 PR 时，必须满足以下全部约束：

1. **存储与会话严格隔离**：侧边浏览器必须使用独立的持久化 `WKWebsiteDataStore`（或独立 Electron session partition），绝不与主 Ownward 工作台共享 Cookie、localStorage 或凭据。
2. **零特权注入**：严禁向侧边浏览器 WebView 注入 `window.__ownwardDesktop`、Ownward `WKScriptMessageHandler` 或任何本机 API。
3. **协议白名单**：宿主侧二次校验 `url`，仅允许 `http:` / `https:`；拒绝 `file:`、`javascript:`、`data:` 及任意未授权自定义 scheme；`target="_blank"` 弹窗按同标签导航或交系统默认浏览器打开。
4. **原生视图不遮挡 Web 弹层**：必须严格响应 `sideBrowser.setVisible(false)`，并在窗口失焦/切换页面/关闭标签时及时隐藏或销毁，避免幽灵原生视图残留。
5. **内存与资源上限**：对侧边 WebView 实例池做 LRU 上限（建议 4–6 个活跃实例），超出时卸载最久未用实例；关闭窗口或 `unmount` 时彻底移除并停止媒体播放。
6. **不通过 daemon 反代剥离安全头**：禁止在 `src/server.ts` 中新增通用外部网页反向代理去剥离 `X-Frame-Options` / `CSP`（会引入 SSRF、登录态破坏与风控验证码问题）。

## 6. macOS 参考接入点（`clients/macos/Ownward.swift`）

如计划为 macOS 桌面端贡献原生实现，推荐在 `BrowserWindowController` 内按以下最小切口接入：

1. 在 `BrowserWindowController` 增加独立的 `SideBrowserManager`（持有一个独立的持久化 `WKWebsiteDataStore` 与 `tabId -> WKWebView` LRU 映射）。
2. 在主 WebView 的 `WKScriptMessageHandler`（`ownwardDesktop`）中分发 `sideBrowser.*` action；将 CSS 视口 `rect` 从 Web 左上原点转换为 `NSView` 坐标系（注意 macOS `isFlipped` 差异）。
3. 在注入 `window.__ownwardDesktop` 时设置 `capabilities: { sideBrowser: true, sideBrowserProtocolVersion: 1 }`。
4. 在侧边 `WKWebView` 的 `WKNavigationDelegate` 中回调 `ownward-side-browser-state`，并确保关闭窗口时调用 `SideBrowserManager.unmountAll()`。
5. 补齐对应单测（`clients/macos/tests/`）与端到端冒烟验证。
