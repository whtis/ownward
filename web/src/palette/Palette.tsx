// ⌘K 面板：一个输入框 + 混排结果（页面 / 设置分节 / 单个设置项 / 扩展页 / 动作 / 一件事 / 会话全文 / 笔记）。
// 设置项索引（settings-index.ts）打开面板后才 import() 并拉 schema：标签表不进 main.js（verify 第 6 步包体预算）。↑↓ 选，Enter 去，Esc 关；查询词高亮。
// 跳转一律走现有路由（navigate），动作走和别处同一个接口。由 app.tsx 在第一次打开时 import()（单独一个 chunk）。
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { bareLibraryEntry, defaultLibraryRoute } from "../library/tab-order.ts";
import { navigate } from "../router.ts";
import { SETTINGS_SECTIONS } from "../settings/sections.ts";
import { daemonState } from "../state.ts";
import { roomsLabEnabled, visibleWorkItems } from "../state/labs.ts";
import { toast } from "../state/toast.ts";
import { workItems } from "../state/work.ts";
import type { SearchHit } from "../types.ts";
import { paletteHooks, paletteOpen } from "./hotkey.ts";
import { shortcutsOpen } from "../shortcuts.ts";
import { filterLocal, highlight, localItems, mixResults, moveSel, noteItems, sessionItems, shareItems, type PalItem } from "./model.ts";

const GROUP: Record<PalItem["group"], string> = { page: "页面", setting: "设置项", action: "动作", item: "一件事", session: "会话", note: "笔记", share: "分享" };

async function runAction(a: string) {
  if (a === "new") { paletteHooks.openNew(); return; }
  if (a === "dispatch") { navigate({ tab: "work", item: "new:dir" }); return; }
  if (a === "skin") { navigate({ tab: "settings", item: "general", field: null }); return; }
  if (a === "keys") { shortcutsOpen.value = true; return; }
  const r = await postResult("/api/action", { action: a });
  toast(r.ok ? (r as { msg?: string }).msg || t("已触发") : r.msg, r.ok ? "info" : "bad");
}

export function go(item: PalItem) {
  paletteOpen.value = false;
  const tg = item.target;
  if ("route" in tg) {
    if (item.key === "page:notes") {
      bareLibraryEntry.value = true;
      navigate(defaultLibraryRoute());
    } else {
      navigate(tg.route);
    }
  }
  else if ("action" in tg) void runAction(tg.action);
  else { const u = safeUrl(tg.href); if (u) location.assign(u); }
}

export function Palette() {
  const [q, setQ] = useState(""), [sel, setSel] = useState(0);
  const [remote, setRemote] = useState<{ q: string; items: PalItem[] }>({ q: "", items: [] });
  const [settings, setSettings] = useState<PalItem[]>([]);
  useEffect(() => { void import("./settings-index.ts").then((m) => m.loadSettingItems(t)).then(setSettings, () => {}); }, []);
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null), prev = useRef<Element | null>(null);
  useEffect(() => { prev.current = document.activeElement; input.current?.focus(); return () => (prev.current as HTMLElement | null)?.focus?.(); }, []);

  const roomsOn = roomsLabEnabled();
  const local = useMemo(() => localItems({ sections: SETTINGS_SECTIONS, work: visibleWorkItems(workItems.value?.items), verticals: [], settings }, t), [workItems.value, settings, roomsOn]);
  const shown = mixResults(filterLocal(local, q), remote, q);

  // 全文：≥2 字查派生索引（读库不开会话）+ 笔记 + 分享，200ms 防抖；回包对不上当前查询就丢（打字快时旧回包别混进来）
  useEffect(() => {
    const s = q.trim().toLowerCase();
    if (s.length < 2 || remote.q === s) return;
    const timer = setTimeout(async () => {
      const [ses, notes, shares] = await Promise.all([
        getJSON<{ hits?: SearchHit[] }>(`/api/search?q=${encodeURIComponent(s)}&limit=30`).catch(() => null),
        getJSON<{ hits?: { path: string; name?: string; dir?: string }[] }>(`/api/vault/search?q=${encodeURIComponent(s)}&limit=20`).catch(() => null),
        getJSON<{ shares?: { token: string; title: string; visibilityLabel?: string; summary?: string; source?: { roleName?: string } | null; expired?: boolean }[] }>(`/api/shares?q=${encodeURIComponent(s)}&includeExpired=1`).catch(() => null),
      ]);
      const root = String(daemonState.value?.vaultRoot || "");
      setRemote({ q: s, items: [...sessionItems(ses?.hits || [], t), ...noteItems(notes?.hits || [], root), ...shareItems(shares?.shares || [], t)] });
    }, 200);
    return () => clearTimeout(timer);
  }, [q]);
  useEffect(() => { list.current?.querySelector('[data-on="true"]')?.scrollIntoView?.({ block: "nearest" }); }, [sel, shown.length]);

  const cur = Math.min(sel, Math.max(0, shown.length - 1));
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setSel(moveSel(cur, 1, shown.length)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel(moveSel(cur, -1, shown.length)); }
    else if (e.key === "Enter") { e.preventDefault(); if (shown[cur]) go(shown[cur]); }
    else if (e.key === "Escape") { e.preventDefault(); paletteOpen.value = false; }
  };
  const searching = q.trim().length >= 2 && remote.q !== q.trim().toLowerCase();

  return (
    <div class="nx-pal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) paletteOpen.value = false; }}>
      <div class="nx-pal" role="dialog" aria-modal="true" aria-label={t("搜索与命令")}>
        <input ref={input} class="nx-pal-input" role="combobox" aria-expanded="true" aria-controls="nx-pal-list" aria-activedescendant={shown[cur] ? `nx-pal-${cur}` : undefined}
          placeholder={t("搜页面、一件事、会话、笔记、分享，或输入动作…")} value={q} spellcheck={false}
          onInput={(e) => { setQ((e.currentTarget as HTMLInputElement).value); setSel(0); }} onKeyDown={onKey} />
        <div class="nx-pal-list" id="nx-pal-list" role="listbox" ref={list}>
          {shown.map((x, i) => (
            <button type="button" id={`nx-pal-${i}`} role="option" aria-selected={i === cur} key={x.key} class="nx-pal-item" data-on={i === cur ? "true" : undefined} data-group={x.group}
              onMouseMove={() => { if (i !== cur) setSel(i); }} onMouseDown={(e) => { e.preventDefault(); go(x); }}>
              <span class="nx-pal-group">{t(GROUP[x.group])}</span>
              <span class="nx-pal-label">{highlight(x.label, q).map(([s, hit], k) => (hit ? <mark key={k}>{s}</mark> : s))}</span>
              {x.hint && <span class="nx-pal-hint">{highlight(x.hint, q).map(([s, hit], k) => (hit ? <mark key={k}>{s}</mark> : s))}</span>}
            </button>
          ))}
          {!shown.length && <div class="nx-pal-empty">{searching ? t("正在搜索…") : t("没有匹配项")}</div>}
          {shown.length > 0 && searching && <div class="nx-pal-empty">{t("正在搜会话、笔记与分享…")}</div>}
        </div>
        <div class="nx-pal-foot nx-dim">↑↓ {t("选择")} · Enter {t("打开")} · Esc {t("关闭")}</div>
      </div>
    </div>
  );
}
