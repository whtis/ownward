// 右侧多标签分栏动作入口（由对话 Markdown、文件附件卡片与工作台页面调用，不进入 main.js 壳）。
import { hasNativeSideBrowser, isRemoteSession } from "../desktop-bridge.ts";
import { daemonState } from "../state.ts";
import {
  activateSideTabState,
  classifySideWebUrl,
  closeSideTabState,
  makeFileTabInput,
  makeShareTabInput,
  makeWebTabInput,
  upsertSideTab,
  type SideUrlContext,
} from "./model.ts";
import {
  closeAllSideTabs,
  hideSidePane,
  notifySidePaneOpening,
  showSidePane,
  sidePaneState,
  toggleSidePane,
} from "./signals.ts";

export { closeAllSideTabs, hideSidePane, showSidePane, toggleSidePane };

function currentUrlContext(): SideUrlContext {
  const currentOrigin = typeof location !== "undefined" && location.origin && location.origin !== "null"
    ? location.origin
    : undefined;
  const workbenchOrigin = typeof daemonState.value?.workbenchOrigin === "string"
    ? daemonState.value.workbenchOrigin
    : undefined;
  return {
    currentOrigin,
    workbenchOrigin,
    isRemote: isRemoteSession(),
    hasNativeHost: hasNativeSideBrowser(),
  };
}

export function openSideFile(path: string, opts: { label?: string; lineStart?: number; lineEnd?: number } = {}): boolean {
  const tab = makeFileTabInput(path, opts);
  if (!tab) return false;
  notifySidePaneOpening();
  sidePaneState.value = upsertSideTab(sidePaneState.value, tab);
  return true;
}

/** 尝试在右侧多标签分栏打开 http(s) 链接：
 *  - 本实例 /share/ 链接 → share 沙箱预览标签
 *  - 本机其他端口回环服务（本机会话） → web (loopback iframe) 标签
 *  - 公网外链 → 仅当桌面宿主声明 native sideBrowser 能力时打开；否则返回 false 交由默认浏览器处理（绝不假成功）。 */
export function tryOpenSideLink(rawUrl: string, opts: { label?: string } = {}): boolean {
  const hit = classifySideWebUrl(rawUrl, currentUrlContext(), opts.label);
  if (!hit) return false;
  notifySidePaneOpening();
  if (hit.kind === "share") {
    sidePaneState.value = upsertSideTab(sidePaneState.value, makeShareTabInput(hit.share));
  } else {
    sidePaneState.value = upsertSideTab(sidePaneState.value, makeWebTabInput(hit));
  }
  return true;
}

export function activateSideTab(id: string): void {
  const next = activateSideTabState(sidePaneState.value, id);
  if (next !== sidePaneState.value) {
    if (!sidePaneState.value.open) notifySidePaneOpening();
    sidePaneState.value = next;
  }
}

export function closeSideTab(id: string): void {
  sidePaneState.value = closeSideTabState(sidePaneState.value, id);
}
