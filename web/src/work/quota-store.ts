// 输入框、任务详情和系统页共用读数。只有可见订阅者才轮询，AGY 的 CLI 查询独立按需触发。
import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { getJSON } from "../api.ts";
import { afterFirstScreen } from "../first-screen.ts";
import type { UsageResponse, UsageWindow } from "../types.ts";

type Snapshot = UsageResponse | null | undefined;
function reader(url: string) {
  const data = signal<Snapshot>(undefined);
  let views = 0;
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setInterval>;
  let expires: ReturnType<typeof setTimeout>;

  function publish(next: Snapshot) {
    clearTimeout(expires);
    data.value = next;
    // 正好跨过重置点时，立即去掉该窗口，等下次查询再填新值。
    const now = Date.now();
    const resets = [next?.agy, next?.claude, next?.codex]
      .flatMap(p => Array.isArray(p?.windows) ? p.windows : [])
      .map(w => Date.parse(w?.resetsAt || "") - now).filter(ms => ms > 0 && ms <= 90_000);
    if (resets.length) expires = setTimeout(() => publish({ ...next }), Math.min(...resets) + 1);
  }

  async function load() {
    if (!views || document.hidden || request) return;
    const active = request = new AbortController();
    const timeout = setTimeout(() => active.abort(), 30_000);
    try {
      const next = await getJSON<UsageResponse>(url, { signal: active.signal });
      if (request === active) publish(next?.ok === false ? null : next);
    } catch {
      if (request === active) publish(null);
    } finally {
      clearTimeout(timeout);
      if (request === active) request = undefined;
    }
  }
  function clear() {
    request?.abort();
    request = undefined;
    publish(undefined);
  }
  function visible() {
    if (document.hidden) clear();
    else void load();
  }
  function watch() {
    if (++views === 1) {
      afterFirstScreen(load);
      timer = setInterval(load, 60_000);
      document.addEventListener("visibilitychange", visible);
    }
    return () => {
      if (--views) return;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
      clear();
    };
  }
  return { watch, data };
}

const accounts = reader("/api/usage");
const groups = reader("/api/usage?provider=agy");

export function hasAccountQuota(provider: string): provider is "claude" | "codex" {
  return provider === "claude" || provider === "codex";
}
export function useQuota(provider: string) {
  const source = provider === "agy" ? groups : hasAccountQuota(provider) ? accounts : null;
  useEffect(() => source?.watch(), [source]);
  return source?.data.value;
}

export function quotaWindows(u: Snapshot, provider: string, now = Date.now()): UsageWindow[] {
  if (!u || u.ok === false) return [];
  const agy = provider === "agy";
  const windows = agy ? (u.agy?.status === "ok" ? u.agy.windows : undefined)
    : hasAccountQuota(provider) ? u[provider]?.windows : undefined;
  if (!Array.isArray(windows)) return [];
  return windows.filter(w => typeof w?.label === "string" && w.label.trim()
    && Number.isFinite(w.percent) && w.percent >= 0 && w.percent <= 100
    && (w.resetsAt == null || Date.parse(w.resetsAt) > now)
    && (agy ? (w.group === "Gemini" || w.group === "Claude/GPT") && (w.label === "5h" || w.label === "周") : !w.group)
  ).slice(0, agy ? 4 : 2);
}

export function agyGroup(model: string) {
  const name = model.trim().toLowerCase().split(/[- ]/)[0];
  return name === "gemini" ? "Gemini" : name === "claude" || name === "gpt" ? "Claude/GPT" : undefined;
}
