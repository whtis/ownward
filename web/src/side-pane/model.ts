// 右侧多标签分栏纯逻辑：URL 识别与安全分类、标签页增删去重与 LRU 淘汰、代码行引用格式化。
// 零 Preact / DOM 副作用，可直接单测（web/src/side-pane/model.test.ts）。
import type { SidePaneFileTab, SidePaneShareTab, SidePaneState, SidePaneTab, SidePaneWebTab } from "./signals.ts";

export const MAX_SIDE_TABS = 12;

const SHARE_PATH_RE = /^\/share\/(code|link|private|auth)\/([A-Za-z0-9_-]{8,})(\/.*)?$/;
const SENSITIVE_SHARE_PARAMS = new Set(["code", "pwd", "passcode", "token", "password"]);

function stripSensitiveShareHash(rawHash: string): string {
  if (!rawHash || !rawHash.startsWith("#")) return "";
  const kept = rawHash
    .slice(1)
    .split("&")
    .filter((seg) => seg && !/^(code|pwd|passcode)=/i.test(seg));
  return kept.length ? `#${kept.join("&")}` : "";
}

export interface SideUrlContext {
  currentOrigin?: string;
  workbenchOrigin?: string;
  isRemote?: boolean;
  hasNativeHost?: boolean;
}

export interface ParsedOwnwardShare {
  url: string;
  previewPath: string;
  title: string;
  key: string;
}

export type ClassifiedSideUrl =
  | { kind: "share"; share: ParsedOwnwardShare }
  | { kind: "web"; url: string; title: string; key: string; transport: "loopback" | "native" };

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function normalizedPort(u: URL): string {
  if (u.port) return u.port;
  return u.protocol === "https:" ? "443" : "80";
}

function isSameOrLoopbackOrigin(target: URL, origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const base = new URL(origin);
    if (target.origin === base.origin) return true;
    // 本机开发/工作台常在 localhost:4517 与 127.0.0.1:4517 间互称，同协议同端口视作同一本机实例
    if (
      target.protocol === base.protocol
      && normalizedPort(target) === normalizedPort(base)
      && isLoopbackHost(target.hostname)
      && isLoopbackHost(base.hostname)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function defaultShareTitle(pathname: string, token: string, rawLabel?: string): string {
  const label = (rawLabel || "").trim();
  if (label && !/^https?:\/\//i.test(label) && !label.startsWith("/share/")) {
    return label.slice(0, 64);
  }
  const segs = pathname.split("/").filter(Boolean);
  const last = segs[segs.length - 1] || "";
  if (segs.length > 3 && last) {
    try { return decodeURIComponent(last).slice(0, 64); } catch { return last.slice(0, 64); }
  }
  return `share/${token.slice(0, 8)}`;
}

function defaultWebTitle(u: URL, rawLabel?: string): string {
  const label = (rawLabel || "").trim();
  if (label && !/^https?:\/\//i.test(label)) {
    return label.slice(0, 64);
  }
  const host = u.port ? `${u.hostname}:${u.port}` : u.hostname;
  const path = u.pathname && u.pathname !== "/" ? u.pathname : "";
  return `${host}${path}`.slice(0, 64);
}

/** 识别本 Ownward 实例发出的 /share/{code|link|private|auth}/<token> 链接，归一化为同源 ?preview=1 沙箱路径。 */
export function parseOwnwardShareUrl(rawUrl: string, ctx: SideUrlContext = {}, rawLabel?: string): ParsedOwnwardShare | null {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return null;

  let u: URL;
  const isRel = trimmed.startsWith("/share/");
  if (isRel) {
    const base = ctx.currentOrigin || "http://127.0.0.1:4517";
    try { u = new URL(trimmed, base); } catch { return null; }
  } else {
    try { u = new URL(trimmed); } catch { return null; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const ownsOrigin = isSameOrLoopbackOrigin(u, ctx.currentOrigin) || isSameOrLoopbackOrigin(u, ctx.workbenchOrigin);
    if (!ownsOrigin) return null;
  }

  const m = SHARE_PATH_RE.exec(u.pathname);
  if (!m) return null;
  const [, , token, subPath = ""] = m;
  // 拒绝明显路径穿越或已签名子资源前缀（直接看主入口）
  if (subPath.includes("..") || subPath.includes("\\")) return null;

  const cleanParams = new URLSearchParams();
  for (const [k, v] of u.searchParams) {
    if (SENSITIVE_SHARE_PARAMS.has(k.toLowerCase())) continue;
    cleanParams.append(k, v);
  }
  cleanParams.set("preview", "1");
  const externalHash = u.hash && !/[\s<>"]/g.test(u.hash) ? u.hash : "";
  const previewHash = stripSensitiveShareHash(externalHash);
  const previewPath = `${u.pathname}?${cleanParams.toString()}${previewHash}`;
  const cleanExternal = isRel ? `${u.pathname}${externalHash}` : `${u.origin}${u.pathname}${externalHash}`;
  const key = `share:${u.pathname.replace(/\/+$/, "")}`;
  return {
    url: cleanExternal,
    previewPath,
    title: defaultShareTitle(u.pathname, token!, rawLabel),
    key,
  };
}

/** 判定一个 http(s) 链接是否适合在右侧多标签分栏中打开：
 *  1) 本实例 /share/ 报告 → kind:"share"（同源沙箱 iframe，一期内置）
 *  2) 本机其他端口回环服务（非 Ownward 自身，且非远程会话） → kind:"web" transport:"loopback"（一期内置）
 *  3) 公网外部网页（如 Google / GitHub） → 仅在桌面宿主声明 native sideBrowser 能力时 kind:"web" transport:"native"（二期开源扩展点）；否则返回 null 交给系统默认浏览器。 */
export function classifySideWebUrl(rawUrl: string, ctx: SideUrlContext = {}, rawLabel?: string): ClassifiedSideUrl | null {
  const share = parseOwnwardShareUrl(rawUrl, ctx, rawLabel);
  if (share) return { kind: "share", share };

  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return null;
  let u: URL;
  try { u = new URL(trimmed); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;

  // 绝不把 Ownward 自身页面套娃嵌进右侧分栏（自身也有 X-Frame-Options: DENY）
  if (isSameOrLoopbackOrigin(u, ctx.currentOrigin) || isSameOrLoopbackOrigin(u, ctx.workbenchOrigin)) {
    return null;
  }

  const normalized = u.toString();
  if (isLoopbackHost(u.hostname)) {
    if (ctx.isRemote) return null;
    return {
      kind: "web",
      url: normalized,
      title: defaultWebTitle(u, rawLabel),
      key: `web:${normalized}`,
      transport: "loopback",
    };
  }

  if (ctx.hasNativeHost) {
    return {
      kind: "web",
      url: normalized,
      title: defaultWebTitle(u, rawLabel),
      key: `web:${normalized}`,
      transport: "native",
    };
  }
  return null;
}

export function makeFileTabInput(
  path: string,
  opts: { label?: string; lineStart?: number; lineEnd?: number; output?: boolean } = {},
): Omit<SidePaneFileTab, "jumpSeq"> | null {
  const clean = String(path || "").trim();
  if (!clean) return null;
  const fallbackName = clean.split("/").pop() || clean;
  const title = (opts.label || "").trim() || fallbackName;
  const lineStart = opts.lineStart && opts.lineStart >= 1 ? opts.lineStart : undefined;
  const lineEnd = lineStart ? (opts.lineEnd && opts.lineEnd >= lineStart ? opts.lineEnd : lineStart) : undefined;
  return {
    id: `file:${clean}`,
    kind: "file",
    path: clean,
    output: opts.output,
    title,
    ...(lineStart !== undefined ? { lineStart, lineEnd } : {}),
  };
}

export function makeShareTabInput(parsed: ParsedOwnwardShare): SidePaneShareTab {
  return {
    id: parsed.key,
    kind: "share",
    url: parsed.url,
    previewPath: parsed.previewPath,
    title: parsed.title,
  };
}

export function makeWebTabInput(input: Extract<ClassifiedSideUrl, { kind: "web" }>): SidePaneWebTab {
  return {
    id: input.key,
    kind: "web",
    url: input.url,
    title: input.title,
    transport: input.transport,
  };
}

/** 新增或激活标签页：按 id 去重；文件标签重复点中时更新目标行号并递增 jumpSeq；超过上限时淘汰最早打开的非当前标签。 */
export function upsertSideTab(
  state: SidePaneState,
  incoming: Omit<SidePaneFileTab, "jumpSeq"> | SidePaneShareTab | SidePaneWebTab,
  maxTabs = MAX_SIDE_TABS,
): SidePaneState {
  const existingIdx = state.tabs.findIndex((tab) => tab.id === incoming.id);
  let tabs: SidePaneTab[];
  if (existingIdx >= 0) {
    const prev = state.tabs[existingIdx]!;
    let updated: SidePaneTab;
    if (prev.kind === "file" && incoming.kind === "file") {
      updated = {
        ...prev,
        title: incoming.title || prev.title,
        output: incoming.output,
        lineStart: incoming.lineStart,
        lineEnd: incoming.lineEnd,
        jumpSeq: prev.jumpSeq + 1,
      };
    } else if (incoming.kind === "file") {
      updated = { ...incoming, jumpSeq: 1 };
    } else {
      updated = { ...incoming };
    }
    tabs = state.tabs.slice();
    tabs[existingIdx] = updated;
  } else {
    const nextTab: SidePaneTab = incoming.kind === "file" ? { ...incoming, jumpSeq: 1 } : incoming;
    tabs = [...state.tabs, nextTab];
    while (tabs.length > maxTabs) {
      const evictIdx = tabs.findIndex((t) => t.id !== nextTab.id);
      if (evictIdx < 0) break;
      tabs.splice(evictIdx, 1);
    }
  }
  return { tabs, activeId: incoming.id, open: true };
}

export function activateSideTabState(state: SidePaneState, id: string): SidePaneState {
  if (!state.tabs.some((tab) => tab.id === id)) return state;
  return { ...state, activeId: id, open: true };
}

export function closeSideTabState(state: SidePaneState, id: string): SidePaneState {
  const idx = state.tabs.findIndex((tab) => tab.id === id);
  if (idx < 0) return state;
  const tabs = state.tabs.filter((tab) => tab.id !== id);
  if (!tabs.length) {
    return { tabs: [], activeId: null, open: false };
  }
  let activeId = state.activeId;
  if (activeId === id) {
    const next = tabs[Math.min(idx, tabs.length - 1)]!;
    activeId = next.id;
  }
  return { ...state, tabs, activeId };
}

export function closeOtherSideTabsState(state: SidePaneState, keepId: string): SidePaneState {
  const kept = state.tabs.find((tab) => tab.id === keepId);
  if (!kept) return state;
  return { ...state, tabs: [kept], activeId: kept.id };
}

/** 格式化代码/文本行引用，风格与改动面板「评论这一行」一致，直接可插入会话输入框。 */
export function formatFileLineQuote(displayPath: string, lineStart: number, lineEnd?: number, snippet?: string): string {
  const a = Math.max(1, Math.floor(lineStart));
  const b = lineEnd && lineEnd >= a ? Math.floor(lineEnd) : a;
  const loc = b > a ? `${displayPath}:L${a}-L${b}` : `${displayPath}:L${a}`;
  const cleanSnippet = (snippet || "").replace(/\r?\n/g, " ").trim();
  if (b === a && cleanSnippet) {
    const capped = cleanSnippet.length > 160 ? `${cleanSnippet.slice(0, 159)}…` : cleanSnippet;
    return `> \`${loc}\`\n> ${capped}\n\n`;
  }
  return `> \`${loc}\`\n\n`;
}
