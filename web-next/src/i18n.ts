// /next 宿主平台检测与一键切回旧版地址构造（供 NextReactShell 与单测共用）。
export type ShellPlatform = "ios" | "android" | "desktop" | "web";

export function detectShellPlatform(): ShellPlatform {
  try {
    const q = new URLSearchParams(window.location.search).get("shell");
    if (q === "ios" || q === "android") return q;
    const docShell = document.documentElement.dataset.nextShell;
    if (docShell === "ios" || docShell === "android") return docShell;
    const saved = sessionStorage.getItem("ownward-next-shell");
    if (saved === "ios" || savedShellIsMobile()) return (sessionStorage.getItem("ownward-next-shell") as ShellPlatform) || "ios";
    const ua = navigator.userAgent || "";
    if (ua.includes("OwnwardIOS/")) return "ios";
    if (ua.includes("OwnwardAndroid/")) return "android";
    const w = window as unknown as { __ownwardDesktop?: unknown; webkit?: { messageHandlers?: { ownward?: unknown } } };
    if (w.__ownwardDesktop || w.webkit?.messageHandlers?.ownward) return "desktop";
  } catch { /* ignore */ }
  return "web";
}

function savedShellIsMobile(): boolean {
  try {
    const s = sessionStorage.getItem("ownward-next-shell");
    return s === "ios" || s === "android";
  } catch {
    return false;
  }
}

export function buildLegacyExitHref(
  shell: ShellPlatform,
  tab: string,
  activeItem: string | null,
  currentPathname = "/next",
  currentSearch = "",
): string {
  if (shell === "ios" || shell === "android") {
    const params = new URLSearchParams();
    params.set("tab", tab || "work");
    if (activeItem) params.set("item", activeItem);
    const curSp = new URLSearchParams(currentSearch);
    const notePath = curSp.get("path");
    const subTab = curSp.get("tab");
    if (notePath) params.set("path", notePath);
    else if (tab === "notes" && (subTab === "shares" || subTab === "files")) params.set("sub", subTab);
    return `ownward-shell://exit-next?${params.toString()}`;
  }
  const normPath = currentPathname.replace(/\/+$/, "") || "/next";
  if (normPath === "/next/library" || tab === "more" || tab === "notes") {
    return `/library${currentSearch || ""}`;
  }
  if (currentSearch) {
    const sp = new URLSearchParams(currentSearch);
    sp.delete("shell");
    const qs = sp.toString();
    return qs ? `/?${qs}` : "/";
  }
  const params = new URLSearchParams();
  params.set("tab", tab || "work");
  if (tab === "work" && activeItem) params.set("item", activeItem);
  const qs = params.toString();
  return qs ? `/?${qs}` : "/";
}
