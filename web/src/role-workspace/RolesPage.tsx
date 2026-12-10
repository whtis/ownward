import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { effect } from "@preact/signals";
import { t } from "../i18n.ts";
import { roles, rolesError, rolesLoading, loadRoles, NEW_ROLE_ITEM, setRoleCreationPrefill } from "../roles/store.ts";
import { lazyPage } from "../lazy.tsx";
import type { RolesPane as RolesPaneType } from "../roles/RolesPane.tsx";
import type { OnboardingCard as OnboardingCardType } from "../onboarding/OnboardingCard.tsx";
import { navigate, route } from "../router.ts";
import { assistantName } from "../state/assistant-name.ts";
import { pendingDecisions } from "../state/decisions.ts";
import { effectivePaneWidth } from "../state/panes.ts";
import { SplitHandle } from "../layout/SplitHandle.tsx";
import { isPhone } from "../viewport.ts";
import { workItems } from "../state/work.ts";
import { ASSISTANT, roleId, workspaceRoles } from "./model.ts";
import { RoleChat } from "./RoleChat.tsx";
import { RoleRow } from "./RoleRow.tsx";
import { createSessionStore, loadRoleEntry } from "./store.ts";
import type { RoleSessionsResponse } from "./types.ts";

const RolesPane = lazyPage<Parameters<typeof RolesPaneType>[0]>(() => import("../roles/RolesPane.tsx").then((module) => module.RolesPane));
const OnboardingPane = lazyPage<Parameters<typeof OnboardingCardType>[0]>(() => import("../onboarding/OnboardingCard.tsx").then((module) => module.OnboardingCard));
const ONBOARDING_ITEM = "onboarding";
const directorySessions = createSessionStore();
type Focus = { kind: "role" | "attention" | "session"; id: string } | { kind: "manage" | "heading" | "create" };
type ListPosition = { query: string; scroll: number; focus?: Focus };

function RoleDirectory({ selected, initial, rememberHistory, reloadRoles }: {
  selected: string | null; initial?: RoleSessionsResponse;
  rememberHistory: (item: string, data: RoleSessionsResponse) => void;
  reloadRoles: () => void;
}) {
  const origin = route.value;
  const position = useRef<ListPosition | undefined>(history.state?.roleList);
  const [query, setQuery] = useState(position.current?.query ?? "");
  const [status, setStatus] = useState<{ key: string; error: string } | null>(null);
  const list = useRef<HTMLDivElement>(null), page = useRef<HTMLElement>(null);
  const request = useRef<AbortController | null>(null);
  const state = directorySessions.state.value;
  const items = workspaceRoles(roles.value || [], directorySessions.summaries.value, assistantName()).filter((role) => roleId(role.key));
  const searchName = query.trim();
  const matches = items.filter((role) => `${role.name} ${role.role?.description || ""}`.toLowerCase().includes(searchName.toLowerCase()));
  const catalogReady = roles.value !== null && !rolesLoading.value && !rolesError.value;
  const searchMiss = !!searchName && catalogReady && !matches.length;
  const managedItem = origin.item === NEW_ROLE_ITEM ? origin.item : null;
  const onboardingOpen = origin.item === ONBOARDING_ITEM;

  // 异步返回前地址可能已经被键盘、浏览器后退或另一角色换掉。
  useLayoutEffect(() => () => { request.current?.abort(); setRoleCreationPrefill(null); }, []);
  useLayoutEffect(() => { if (origin.item !== NEW_ROLE_ITEM) setRoleCreationPrefill(null); }, [origin.item]);
  useLayoutEffect(() => {
    const saved = position.current;
    if (!saved || !page.current || !list.current) return;
    const findFocus = (focus: Focus) => {
      switch (focus.kind) {
        case "create": return page.current?.querySelector<HTMLElement>('[data-act="create-role"]');
        case "manage": return page.current?.querySelector<HTMLElement>("[data-role-manage]");
        case "heading": return page.current?.querySelector<HTMLElement>("#nx-role-chat-title");
        case "session": return Array.from(page.current?.querySelectorAll<HTMLElement>("[data-role-observe] [data-kind=cc], .nx-rw-session, [data-act='role-profile'], [data-act='new-session'], [data-act='continue-active']") ?? [])
          .find((el) => (el.dataset.id ?? (el.dataset.act === "new-session" ? "new-session" : el.dataset.act === "continue-active" ? "continue-active" : "profile")) === focus.id);
        default: {
          const row = Array.from(list.current?.querySelectorAll<HTMLElement>("[data-role-key]") ?? []).find((el) => el.dataset.roleKey === focus.id);
          return (focus.kind === "attention" ? row?.querySelector<HTMLElement>(".nx-rw-attention") : null)
            ?? row?.querySelector<HTMLElement>(".nx-rw-role");
        }
      }
    };
    const restore = () => {
      const target = saved.focus ? findFocus(saved.focus) : null;
      if (saved.focus && !target) return false;
      if (list.current) list.current.scrollTop = saved.scroll;
      target?.focus({ preventScroll: true });
      return true;
    };
    if (restore()) return;
    // 返回来自懒加载的会话行时，等数据把同一行画出来再还焦点。
    const observer = new MutationObserver(() => { if (restore()) observer.disconnect(); });
    observer.observe(page.current, { childList: true, subtree: true });
    const stop = () => observer.disconnect();
    page.current.addEventListener("pointerdown", stop, { once: true });
    page.current.addEventListener("keydown", stop, { once: true });
    const el = page.current;
    return () => { stop(); el.removeEventListener("pointerdown", stop); el.removeEventListener("keydown", stop); };
  }, []);

  function save(focus?: Focus): ListPosition {
    const value = { query, scroll: selected && isPhone() ? position.current?.scroll ?? 0 : list.current?.scrollTop ?? 0, focus };
    history.replaceState({ ...history.state, roleList: value }, "");
    return value;
  }
  function openWork(id: string, focus: Focus) {
    request.current?.abort();
    save(focus);
    navigate({ tab: "work", item: id, drawer: null, turn: null });
  }
  async function choose(key: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const id = roleId(key), item = `role-chat:${id}`;
    setStatus({ key, error: "" });
    try {
      const data = await loadRoleEntry(id, controller.signal);
      if (controller.signal.aborted || route.value !== origin) return;
      setStatus(null);
      const { query, scroll } = save({ kind: "role", id: key });
      rememberHistory(item, data);
      if (selected === item) { reloadRoles(); return; }
      navigate({ item }, { replace: !!selected });
      const focus: Focus = isPhone() ? { kind: "heading" } : { kind: "role", id: key };
      history.replaceState({ ...history.state, roleList: { query, scroll, focus } }, "");
    } catch (error) {
      if (!controller.signal.aborted && route.value === origin) setStatus({ key, error: (error as Error).message });
    }
  }
  function createRoleFromSearch() {
    if (!searchMiss || managedItem === NEW_ROLE_ITEM) return;
    request.current?.abort(); setStatus(null);
    save({ kind: "create" });
    setRoleCreationPrefill({ name: searchName, onCreated: () => setQuery("") });
    navigate({ item: NEW_ROLE_ITEM, drawer: null, turn: null });
  }
  const name = items.find((role) => role.key === `role:${selected?.slice("role-chat:".length)}`)?.name;
  const rolesW = effectivePaneWidth("roles");
  return <main ref={page} class="nx-main nx-roles-page" style={`--nx-roles-dir-w:${rolesW}px`} data-selected={selected || managedItem || onboardingOpen ? "true" : undefined} aria-labelledby={managedItem ? "nx-item-title" : selected ? "nx-role-chat-title" : "nx-roles-title"}>
    <aside class="nx-role-list nx-roles-directory" aria-labelledby="nx-roles-title">
      <header class="nx-rw-sidebar-head">
        <h1 id="nx-roles-title">{t("角色")}</h1>
        <button type="button" class="nx-btn sm ghost" data-act="open-onboarding" title={t("扫描本机 CLI 与导入历史项目记忆")} onClick={() => navigate({ tab: "roles", item: ONBOARDING_ITEM, drawer: null, turn: null })}>{t("导入历史")}</button>
      </header>
      <div class="nx-rw-role-tools">
        <label class="nx-rw-search">
          <svg class="nx-rw-search-ic" viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.8" cy="8.8" r="5.2" /><path d="m13 13 3.8 3.8" /></svg>
          <input type="search" value={query} placeholder={t("搜索角色")} aria-label={t("搜索角色")} onInput={(e) => { request.current?.abort(); setStatus(null); setQuery(e.currentTarget.value); }} />
          {query && (
            <button type="button" class="nx-rw-search-clear" aria-label={t("清空搜索")} onClick={() => { request.current?.abort(); setStatus(null); setQuery(""); }}>×</button>
          )}
        </label>
        <button type="button" class="nx-btn nx-rw-manage-btn" data-role-manage onClick={() => openWork("roles", { kind: "manage" })}>{t("管理角色")}</button>
      </div>
      <div class="nx-list-scroll nx-rw-roles" ref={list} data-nav-list>
        {status && (status.error ? <div class="nx-rw-notice" role="alert">{t("会话列表没拉到：{0}", status.error)} <button type="button" class="nx-link" onClick={() => void choose(status.key)}>{t("重试")}</button></div> : <div class="nx-rw-loading" role="status">{t("正在载入…")}</div>)}
        {rolesError.value && <div class="nx-rw-notice" role="status">{t("角色资料暂未更新：{0}", rolesError.value)} <button type="button" class="nx-link" onClick={() => reloadRoles()}>{t("重试")}</button></div>}
        {state.error && <div class="nx-rw-notice" role="status">{t("角色状态暂未更新：{0}", state.error)} <button type="button" class="nx-link" onClick={() => void directorySessions.load(ASSISTANT)}>{t("重试")}</button></div>}
        {!rolesError.value && (roles.value === null || rolesLoading.value) && <div class="nx-rw-loading" role="status">{t("正在载入角色…")}</div>}
        {matches.map((role) => <RoleRow key={role.key} role={role} selected={selected === `role-chat:${roleId(role.key)}`} onClick={() => void choose(role.key)} onAttention={(id) => openWork(id, { kind: "attention", id: role.key })} />)}
        {catalogReady && !matches.length && <div class="nx-grp-empty">{t("没有匹配的角色")}{searchMiss && <> <button type="button" class="nx-btn sm" data-act="create-role" disabled={managedItem === NEW_ROLE_ITEM} onClick={createRoleFromSearch}>{t("新建角色")}</button></>}</div>}
      </div>
    </aside>
    <SplitHandle pane="roles" side="left" label={t("调整角色目录宽度")} value={rolesW} cssVar="--nx-roles-dir-w" targetRef={page} />
    <div class="nx-rw-center">
      {onboardingOpen ? <div class="nx-ob-page-wrap"><OnboardingPane mode="page" onDismiss={() => navigate({ tab: "roles", item: null })} /></div>
        : managedItem ? <RolesPane key={managedItem} itemId={managedItem} />
        : selected ? <RoleChat itemId={selected} initial={initial} name={name} onOpen={(id) => openWork(id, { kind: "session", id: id.startsWith("role:") ? "profile" : id.startsWith("new:") ? "new-session" : id === initial?.roles.find((r) => `role-chat:${r.roleId}` === selected)?.activeTaskId ? "continue-active" : id })} />
        : <p class="nx-state">{t("选择角色查看会话")}</p>}
    </div>
  </main>;
}

export function RolesPage() {
  const selected = route.value.item?.startsWith("role-chat:") ? route.value.item : null;
  // 原地新建沿用当前目录实例：查询、滚动和创建回调不随右侧表单切换丢失。
  const directoryKey = useRef(selected ?? "");
  if (route.value.item !== NEW_ROLE_ITEM) directoryKey.current = selected ?? "";
  const initial = useRef<{ item: string; data: RoleSessionsResponse } | null>(null);
  if (initial.current?.item !== selected) initial.current = null;
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    void loadRoles(ctrl.signal);
    return () => ctrl.abort();
  }, [attempt]);
  useEffect(() => {
    let ready = false, timer: ReturnType<typeof setTimeout> | undefined;
    void directorySessions.load(ASSISTANT);
    const refresh = () => { clearTimeout(timer); timer = setTimeout(() => { if (route.value.tab === "roles" && !document.hidden) void directorySessions.load(ASSISTANT); }, 300); };
    const dispose = effect(() => { void pendingDecisions.value; void workItems.value; if (ready) refresh(); ready = true; });
    const interval = setInterval(refresh, 30_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      dispose(); directorySessions.cancel(); clearTimeout(timer); clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  return <RoleDirectory key={directoryKey.current} selected={selected} initial={initial.current?.data}
    rememberHistory={(item, data) => { initial.current = { item, data }; }} reloadRoles={() => setAttempt(attempt + 1)} />;
}
