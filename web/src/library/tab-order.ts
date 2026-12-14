// 资料库三页签（笔记 / 分享 / 文件）的自定义顺序：纯逻辑 + 轻量 signal（零组件依赖，供壳 main.js 与 LibraryPage 共用）。
// 本地缓存于 localStorage 保证首屏零闪烁，同时由 notes/store.ts 与服务端 /api/vault/prefs 同步以跨设备生效。
import { signal } from "@preact/signals";

export const DEFAULT_LIBRARY_TABS = ["notes", "shares", "files"] as const;
export type LibraryTabKey = (typeof DEFAULT_LIBRARY_TABS)[number];
export const LIBRARY_TABS_STORAGE_KEY = "ownward-library-tabs-v1";

export function normalizeLibraryTabs(raw: unknown): LibraryTabKey[] {
  const out: LibraryTabKey[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if ((DEFAULT_LIBRARY_TABS as readonly unknown[]).includes(item) && !out.includes(item as LibraryTabKey)) {
        out.push(item as LibraryTabKey);
      }
    }
  }
  for (const key of DEFAULT_LIBRARY_TABS) {
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

export function sameLibraryTabs(a: readonly LibraryTabKey[], b: readonly LibraryTabKey[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function moveLibraryTab(order: readonly LibraryTabKey[], key: LibraryTabKey, toIndex: number): LibraryTabKey[] {
  const cur = normalizeLibraryTabs(order);
  const from = cur.indexOf(key);
  const target = Math.max(0, Math.min(cur.length - 1, toIndex));
  if (from < 0 || from === target) return cur;
  const next = [...cur];
  next.splice(from, 1);
  next.splice(target, 0, key);
  return next;
}

function readStoredLibraryTabs(): LibraryTabKey[] {
  try {
    const raw = localStorage.getItem(LIBRARY_TABS_STORAGE_KEY);
    return raw ? normalizeLibraryTabs(JSON.parse(raw)) : [...DEFAULT_LIBRARY_TABS];
  } catch {
    return [...DEFAULT_LIBRARY_TABS];
  }
}

export const libraryTabOrder = signal<LibraryTabKey[]>(readStoredLibraryTabs());
/** 记录本次进入资料库是否来自未指定子页签的通用入口（侧栏 / 裸 /library / ⌘K），供服务端偏好回包后对齐默认首项 */
export const bareLibraryEntry = signal(false);

export function setLibraryTabOrder(raw: unknown, persistLocal = true): LibraryTabKey[] {
  const next = normalizeLibraryTabs(raw);
  if (!sameLibraryTabs(libraryTabOrder.value, next)) libraryTabOrder.value = next;
  if (persistLocal) {
    try { localStorage.setItem(LIBRARY_TABS_STORAGE_KEY, JSON.stringify(next)); } catch { /* 隐私模式：仅当次生效 */ }
  }
  return next;
}

export function firstLibraryTab(): LibraryTabKey {
  return libraryTabOrder.value[0] || "notes";
}

export function defaultLibraryRoute(): {
  tab: "notes";
  libraryTab: "shares" | "files" | null;
  shareId: null;
  path: null;
  item: null;
} {
  const first = firstLibraryTab();
  return { tab: "notes", libraryTab: first === "notes" ? null : first, shareId: null, path: null, item: null };
}

export function isBareLibraryEntry(): boolean {
  return Boolean((globalThis as { __owBareLib?: boolean }).__owBareLib) || bareLibraryEntry.value;
}

export function clearBareLibraryEntry() {
  (globalThis as { __owBareLib?: boolean }).__owBareLib = false;
  bareLibraryEntry.value = false;
}

export function resetLibraryTabOrderForTests() {
  clearBareLibraryEntry();
  libraryTabOrder.value = readStoredLibraryTabs();
}
