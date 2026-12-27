import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ENGINE_SHORT } from "../ActiveEnginePill.tsx";
import { EngineTuplePicker, type EngineTuple } from "../EngineTuplePicker.tsx";
import { getJSON, mutationId, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { botForRole, ensureLarkBotsLoaded, larkBots } from "../lark/bots-store.ts";
import { LazyLarkBotModal } from "../lark/LarkBotModalHost.tsx";
import { lazyPage } from "../lazy.tsx";
import { caps, modelDisplayName, refreshCatalog, resolveDraftEngineDefault } from "../new/catalog.ts";
import { addUploads, clearUploads, isImageFile, kb, removeUpload, uploadsFor } from "../new/uploads.ts";
import type { RolePage as RolePageType } from "../roles/RolePage.tsx";
import { roleUsable } from "../roles/model.ts";
import { roleById } from "../roles/store.ts";
import { closeRoleHistory, navigate, route } from "../router.ts";
import { daemonState } from "../state.ts";
import type { DevMessages } from "../types.ts";
import { boostSessionPoll } from "../work/session-optimistic.ts";
import { toast } from "../state/toast.ts";
import { refreshWork, workItems } from "../state/work.ts";
import { RoleObservations } from "../observe/ObserveSidebar.tsx";
import { ComposerQuota } from "../work/meters.tsx";
import { BackButton } from "../work/BackButton.tsx";
import { imageFits, prepareImage, type ComposerImage } from "../work/images.ts";
import { avatarChar, headlineOf, recentAsItem } from "../work/list-model.ts";
import { mergePages, newWorkItem, roleAvatarColor, roleKey } from "./model.ts";
import { SessionRow } from "./SessionRow.tsx";
import { loadRoleEntry, nextRoleTab } from "./store.ts";
import type { RoleSession, RoleSessionsResponse } from "./types.ts";

const InlineRolePage = lazyPage<Parameters<typeof RolePageType>[0]>(() => import("../roles/RolePage.tsx").then((m) => m.RolePage));

/** 续聊可能已接力，也可能接管了另一个账号。只查目标任务，不沿用新派草稿的选择。 */
function ContinuationQuota({ id }: { id: string }) {
  const [engine, setEngine] = useState<Pick<DevMessages, "providerId" | "model"> | null>(null);
  useEffect(() => {
    let request: AbortController | undefined;
    const load = async () => {
      request?.abort();
      if (document.hidden) { setEngine(null); return; }
      const active = request = new AbortController();
      try {
        const dev = await getJSON<DevMessages>(`/api/dev/messages?id=${encodeURIComponent(id)}&tail=0`, { signal: active.signal });
        if (!active.signal.aborted) setEngine(dev.stale || dev.quotaUnavailable ? null
          : { providerId: dev.providerId || dev.backend, model: dev.model });
      } catch {
        if (!active.signal.aborted) setEngine(null);
      }
    };
    void load();
    const timer = setInterval(load, 60_000);
    document.addEventListener("visibilitychange", load);
    return () => {
      clearInterval(timer);
      request?.abort();
      document.removeEventListener("visibilitychange", load);
    };
  }, [id]);
  return engine?.providerId ? <ComposerQuota provider={engine.providerId} model={engine.model} session showProvider /> : null;
}

export function RoleChat({ itemId, initial, name, onOpen }: {
  itemId: string; initial?: RoleSessionsResponse; name?: string; onOpen?: (id: string) => void;
}) {
  const roleId = itemId.slice("role-chat:".length);
  const role = roleById(roleId);
  const [loaded, setLoaded] = useState<RoleSessionsResponse | null>(null);
  const history = initial ?? loaded;
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [extra, setExtra] = useState<{ roleId: string; items: RoleSession[]; nextCursor: string | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState("");
  const moreReq = useRef<AbortController | null>(null);
  const [tab, setTab] = useState<"sessions" | "profile">(() => {
    const req = nextRoleTab.value;
    if (req) { nextRoleTab.value = null; return req; }
    return "sessions";
  });
  const [quickText, setQuickText] = useState("");
  const [quickImages, setQuickImages] = useState<ComposerImage[]>([]);
  const [drag, setDrag] = useState(false);
  const [sendMode, setSendMode] = useState<"continue" | "new">("continue");
  const [sending, setSending] = useState(false);
  const [engineOverride, setEngineOverride] = useState<EngineTuple | null>(null);
  const [engineOpen, setEngineOpen] = useState(false);
  const [larkBindOpen, setLarkBindOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const engineChipRef = useRef<HTMLButtonElement>(null);
  const up = useMemo(() => uploadsFor(`role-quick:${roleId}`), [roleId]);
  const openSession = onOpen ?? ((id: string) => navigate({ item: id, drawer: null, turn: null }));
  const onEntry = (signal: AbortSignal) => !signal.aborted && route.value.tab === (onOpen ? "roles" : "work") && route.value.item === itemId;

  useEffect(() => {
    const req = nextRoleTab.value;
    if (req) { nextRoleTab.value = null; setTab(req); }
    else setTab("sessions");
    setQuickText("");
    setQuickImages([]);
    setDrag(false);
    setSendMode("continue");
    setEngineOverride(null);
    setEngineOpen(false);
    moreReq.current?.abort();
    setExtra(null);
    setLoadingMore(false);
    setMoreError("");
  }, [roleId]);

  useEffect(() => {
    ensureLarkBotsLoaded();
  }, [roleId]);

  useEffect(() => () => { moreReq.current?.abort(); }, []);

  useEffect(() => {
    if (initial) return;
    const controller = new AbortController();
    setLoadError("");
    void loadRoleEntry(roleId, controller.signal).then((data) => {
      if (onEntry(controller.signal)) setLoaded(data);
    }).catch((error) => {
      if (onEntry(controller.signal)) setLoadError((error as Error).message);
    });
    return () => controller.abort();
  }, [roleId, attempt, initial]);

  const timelineItems = history ? mergePages(history.items, extra?.roleId === roleId ? extra.items : []) : [];
  const nextCursor = extra?.roleId === roleId ? extra.nextCursor : (history?.nextCursor ?? null);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    moreReq.current?.abort();
    const controller = new AbortController();
    moreReq.current = controller;
    setLoadingMore(true);
    setMoreError("");
    try {
      const page = await loadRoleEntry(roleId, controller.signal, nextCursor, 20);
      if (!onEntry(controller.signal)) return;
      setExtra((prev) => ({
        roleId,
        items: mergePages(prev?.roleId === roleId ? prev.items : [], page.items),
        nextCursor: page.nextCursor,
      }));
    } catch (error) {
      if (onEntry(controller.signal)) setMoreError((error as Error).message);
    } finally {
      if (moreReq.current === controller) setLoadingMore(false);
    }
  }

  const canCreate = !!role && roleUsable(role);
  const roleBot = botForRole(roleId);
  const larkOn = larkBots.value?.enabled === true;
  const board = workItems.value?.items || [];
  const roleLabel = name || role?.name || roleId;

  const activeId = history?.roles.find((r) => r.roleId === roleId)?.activeTaskId || "";
  const activeRow = activeId ? history?.items.find((r) => r.id === activeId) : undefined;
  const activeCard = activeId ? board.find((c) => c.id === activeId && c.kind === "task") : undefined;
  const isMainActive = !!activeId && (activeId === role?.mainTaskId || activeRow?.kind === "role-main");
  const activeTitle = activeId
    ? (isMainActive ? t("长期沟通") : (activeCard ? headlineOf(activeCard) : "") || activeRow?.title || activeId)
    : "";

  // 续聊目标：优先选正在跑的非 role-main V4 会话，否则选最近一条未归档非 role-main 会话（V3 历史主会话保持只读不硬塞）
  const latestV4Row = history?.items.find((r) => !r.archived && r.kind !== "role-main" && r.id !== role?.mainTaskId);
  const continuable = activeId && !isMainActive
    ? { id: activeId, title: activeTitle }
    : latestV4Row
      ? { id: latestV4Row.id, title: (board.find((c) => c.id === latestV4Row.id && c.kind === "task") ? headlineOf(board.find((c) => c.id === latestV4Row.id && c.kind === "task")!) : "") || latestV4Row.title || latestV4Row.id }
      : null;
  const effMode = continuable && sendMode === "continue" ? "continue" : "new";
  useEffect(() => {
    if (canCreate) void refreshCatalog();
  }, [canCreate]);
  useEffect(() => {
    if (effMode !== "new" || tab !== "sessions") setEngineOpen(false);
  }, [effMode, tab]);
  const ds = daemonState.value;
  const defaultEngine = resolveDraftEngineDefault(
    {
      activeEngine: ds?.activeEngine,
      role,
      dispatchDefaults: ds?.dispatchDefaults as { provider?: string; codex?: boolean; model?: string; effort?: string } | undefined,
    },
    caps.value,
  );
  const effectiveEngine = engineOverride ?? defaultEngine;
  const engineLabel = effectiveEngine.provider
    ? [
        ENGINE_SHORT[effectiveEngine.provider] || effectiveEngine.provider,
        effectiveEngine.model ? modelDisplayName(caps.value, effectiveEngine.provider, effectiveEngine.model) : "",
        effectiveEngine.effort,
      ].filter(Boolean).join(" · ")
    : (effectiveEngine.model || t("默认引擎"));
  const quickFiles = up.files.value;
  const quickUploading = up.uploading.value;
  const hasQuickPayload = Boolean(quickText.trim() || quickImages.length || quickFiles.length);

  async function addQuickFiles(list: File[]) {
    if (!list.length) return;
    const upTarget = up;
    const imgs = list.filter(isImageFile);
    const rest = list.filter((f) => !isImageFile(f));
    const imgTask = (async () => {
      for (const f of imgs) {
        const r = await prepareImage(f);
        if (!r.ok) { toast(t(...r.msg as [string, ...Array<string | number>]), "bad"); continue; }
        if (r.note?.length) toast(t(...r.note as [string, ...Array<string | number>]));
        setQuickImages((cur) => {
          const bad = imageFits(cur, r.image.size);
          if (bad.length) { toast(t(...bad as [string, ...Array<string | number>]), "bad"); return cur; }
          return [...cur, r.image];
        });
      }
    })();
    const fileTask = rest.length ? addUploads(upTarget, rest) : Promise.resolve();
    await Promise.all([imgTask, fileTask]);
  }

  async function sendQuick() {
    if (sending || !canCreate) return;
    if (up.uploading.value > 0) { toast(t("文件还在上传，请稍候"), "bad"); return; }
    const text = quickText.trim();
    const uploadScope = up.files.value.length && up.scope ? up.scope : undefined;
    if (!text && !quickImages.length && !uploadScope) return;
    const wireImages = quickImages.map(({ media_type, data }) => ({ media_type, data }));
    const upTarget = up;
    setSending(true);
    try {
      if (effMode === "continue" && continuable) {
        const r = await postResult<{ msg?: string }>("/api/dev/send", {
          id: continuable.id,
          text,
          ...(wireImages.length ? { images: wireImages } : {}),
          ...(uploadScope ? { uploadScope } : {}),
          clientMutationId: mutationId(),
        });
        if (!r.ok) {
          toast(t(r.msg || "没发出去"), "bad");
          return;
        }
        setQuickText("");
        setQuickImages([]);
        if (uploadScope) clearUploads(upTarget);
        toast(t("已发送到当前会话"));
        boostSessionPoll(continuable.id);
        void refreshWork();
        openSession(continuable.id);
        return;
      }
      const r = await postResult<{ taskId?: string; msg?: string }>("/api/assistant/dispatch-role", {
        roleId,
        text,
        ...(engineOverride ? { engine: engineOverride } : {}),
        ...(wireImages.length ? { images: wireImages } : {}),
        ...(uploadScope ? { uploadScope } : {}),
      });
      if (!r.ok) {
        toast(t(r.msg || "没派出去"), "bad");
        return;
      }
      setQuickText("");
      setQuickImages([]);
      setEngineOverride(null);
      setEngineOpen(false);
      if (uploadScope) clearUploads(upTarget);
      toast(t(r.msg || "已派出"));
      if (r.taskId) boostSessionPoll(r.taskId);
      void refreshWork();
      if (r.taskId) openSession(r.taskId);
    } finally {
      setSending(false);
    }
  }

  return <section class="nx-item nx-role-chat-pane" aria-labelledby="nx-role-chat-title">
    <header class="nx-head nx-rc-head">
      <BackButton destination={onOpen ? { label: "角色", close: closeRoleHistory } : undefined} />
      <span class="nx-av nx-rw-av nx-rc-head-av" style={`--c:${roleAvatarColor({ name: roleLabel, role: role || undefined })}`}>{avatarChar(roleLabel)}</span>
      <div class="nx-head-main nx-rc-head-main">
        <h1 class="nx-head-title" id="nx-role-chat-title" tabIndex={onOpen ? -1 : undefined}>
          {name ? <>{name}<span class="nx-rc-title-sub"> · {t("会话")}</span></> : t("会话")}
        </h1>
        {role && (
          <div class="nx-segctl nx-rc-tabs" role="tablist" aria-label={t("角色视图")}>
            <button type="button" role="tab" class="nx-rc-tab" aria-selected={tab === "sessions"} data-on={tab === "sessions" ? "true" : undefined} onClick={() => setTab("sessions")}>
              {t("角色对话")}
            </button>
            <button type="button" role="tab" class="nx-rc-tab" aria-selected={tab === "profile"} data-on={tab === "profile" ? "true" : undefined} onClick={() => setTab("profile")}>
              {t("记忆与配置")}
            </button>
          </div>
        )}
      </div>
      {role && <div class="nx-head-tools">
        <button
          type="button"
          class="nx-btn sm ghost nx-lb-btn"
          data-act="role-lark-bind"
          title={roleBot ? t("管理该角色绑定的飞书机器人") : t("为该角色快捷绑定飞书机器人")}
          onClick={() => setLarkBindOpen(true)}
        >
          {roleBot && <span class="nx-lb-dot" data-on={roleBot.enabled && larkOn ? "true" : undefined} aria-hidden="true" />}
          <span>{roleBot ? t("飞书 · {0}", roleBot.label || roleBot.profile) : t("绑定飞书")}</span>
        </button>
        <button type="button" class="nx-btn sm" data-act="role-profile" onClick={() => openSession(`role:${roleId}`)}>{t("角色资料")}</button>
        <button type="button" class="nx-btn sm nx-rl-cta" data-act="new-session" disabled={!canCreate}
          title={canCreate ? t("为这个角色新建会话") : t("这个角色已归档或暂时不能派发任务")}
          onClick={() => openSession(newWorkItem(roleKey(roleId)))}>＋ {t("新建会话")}</button>
      </div>}
    </header>
    {tab === "profile" && role ? (
      <div class="nx-rc-inline-profile">
        <InlineRolePage id={roleId} onTimeline={() => setTab("sessions")} />
      </div>
    ) : (
      <>
        <div class="nx-rw-session-scroll" data-nav-list>
          <div class="nx-rc-sheet">
            {activeId && (
              <div class="nx-rc-active">
                <span class="nx-rc-active-l">
                  <span class="nx-rc-active-dot" aria-hidden="true" />
                  <span class="nx-dim">{t("正在推进")}</span>
                  <strong>{activeTitle}</strong>
                </span>
                <button type="button" class="nx-btn sm" data-act="continue-active" onClick={() => openSession(activeId)}>
                  {t("继续会话 →")}
                </button>
              </div>
            )}
            {moreError && <div class="nx-rw-notice" role="alert">{t("会话列表没拉到：{0}", moreError)} <button type="button" class="nx-link" onClick={() => void loadMore()}>{t("重试")}</button></div>}
            {nextCursor && (
              <div class="nx-rc-more-wrap">
                <button type="button" class="nx-btn sm nx-rw-load-more" data-act="load-more-sessions" disabled={loadingMore} onClick={() => void loadMore()}>
                  {t(loadingMore ? "正在载入…" : "更早的会话")}
                </button>
              </div>
            )}
            {loadError ? (
              <div class="nx-rl-panel-card nx-rl-empty-card">
                <div class="nx-state" data-state="error" role="alert">{t("会话列表没拉到：{0}", loadError)} <button type="button" class="nx-link" onClick={() => { setLoadError(""); setAttempt(attempt + 1); }}>{t("重试")}</button></div>
              </div>
            ) : !history ? (
              <div class="nx-rl-panel-card nx-rl-empty-card">
                <div class="nx-state" data-state="loading" role="status">{t("正在载入…")}</div>
              </div>
            ) : !timelineItems.length ? (
              <div class="nx-rl-panel-card nx-rl-empty-card">
                <div class="nx-state">{t(role?.type === "project" ? "还没有 Ownward 会话" : "还没有会话")}</div>
              </div>
            ) : (
              <div class="nx-rc-panel">
                {[...timelineItems].reverse().map((row) => {
                  const item = board.find((card) => card.id === row.id && card.kind === "task") || recentAsItem(row);
                  return <SessionRow key={row.id} entry={{ item, row }} onOpen={openSession} />;
                })}
              </div>
            )}
            {role?.type === "project" && <RoleObservations roleId={roleId} onOpen={openSession} />}
          </div>
        </div>
        {canCreate && (
          <div class="nx-rc-quick-wrap">
            <form
              class="nx-rc-quick"
              data-drag={drag ? "true" : undefined}
              onSubmit={(e) => { e.preventDefault(); void sendQuick(); }}
              onDragOver={(e) => { if (e.dataTransfer?.types.includes("Files")) { e.preventDefault(); setDrag(true); } }}
              onDragLeave={() => setDrag(false)}
              onDrop={(e) => { e.preventDefault(); setDrag(false); void addQuickFiles([...(e.dataTransfer?.files || [])]); }}
            >
              {(quickImages.length > 0 || quickFiles.length > 0 || quickUploading > 0) && (
                <div class="nx-thumbs">
                  {quickImages.map((im, i) => (
                    <span class="nx-thumb" key={`i${i}`} title={`${Math.round(im.size / 1024)}KB`}>
                      <img src={`data:${im.media_type};base64,${im.data}`} alt="" />
                      <button type="button" aria-label={t("移除")} onClick={() => setQuickImages((cur) => cur.filter((_, j) => j !== i))}>✕</button>
                    </span>
                  ))}
                  {quickFiles.map((f) => (
                    <span key={f.name} class="nx-chip nx-chip-x nx-file-chip" title={f.name}>
                      <span class="nx-file-name">{f.name}</span> <span class="nx-dim">{kb(f.bytes)}</span>
                      <button type="button" aria-label={t("移除 {0}", f.name)} onClick={() => void removeUpload(up, f.name)}>✕</button>
                    </span>
                  ))}
                  {quickUploading > 0 && <span class="nx-chip nx-dim">{t("正在上传 {0} 个文件…", quickUploading)}</span>}
                </div>
              )}
              <div class="nx-rc-quick-input-row">
                <input
                  type="text"
                  class="nx-rc-quick-in"
                  value={quickText}
                  disabled={sending}
                  placeholder={effMode === "continue" && continuable
                    ? t("接着「{0}」继续追问（Enter 发送）", continuable.title.slice(0, 28))
                    : t("给 {0} 派一件新事（发送后创建新会话）", roleLabel)}
                  aria-label={t("给角色发消息")}
                  onInput={(e) => setQuickText((e.currentTarget as HTMLInputElement).value)}
                  onPaste={(e) => {
                    const pasted = [...(e.clipboardData?.items || [])].filter((it) => it.kind === "file").map((it) => it.getAsFile()).filter((f): f is File => !!f);
                    if (!pasted.length) return;
                    e.preventDefault();
                    void addQuickFiles(pasted);
                  }}
                />
              </div>
              <div class="nx-rc-quick-bar">
                {continuable && (
                  <div class="nx-rc-mode" role="group" aria-label={t("发送方式")}>
                    <button type="button" class="nx-rc-mode-btn" data-on={effMode === "continue" ? "true" : undefined} title={continuable.title} onClick={() => setSendMode("continue")}>{t("续聊")}</button>
                    <button type="button" class="nx-rc-mode-btn" data-on={effMode === "new" ? "true" : undefined} onClick={() => setSendMode("new")}>{t("新派")}</button>
                  </div>
                )}
                <input ref={fileRef} type="file" multiple hidden aria-hidden="true" tabIndex={-1} onChange={(e) => { const inp = e.currentTarget; void addQuickFiles([...(inp.files || [])]); inp.value = ""; }} />
                <button type="button" class="nx-btn sm ghost nx-attach" disabled={sending} title={t("添加图片或文件（也可以粘贴或拖进来）")} aria-label={t("附件")} onClick={() => fileRef.current?.click()}>
                  <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M13.5 6.5 8 12a2 2 0 0 0 3 3l6-6a4 4 0 0 0-6-6L5 9a6 6 0 0 0 8.5 8.5" /></svg>
                </button>
                {effMode === "new" && (
                  <span class="nx-pop-anchor">
                    <button
                      ref={engineChipRef}
                      type="button"
                      class="nx-chip nx-eng-chip nx-etp-trigger"
                      data-act="role-engine-picker"
                      data-override={engineOverride ? "true" : undefined}
                      disabled={sending}
                      aria-expanded={engineOpen ? "true" : "false"}
                      title={t("选择本次发送的模型与思考深度")}
                      onClick={() => setEngineOpen((v) => !v)}
                    >
                      <span>{engineLabel}</span>
                      <span class="nx-eng-chev" aria-hidden="true">▾</span>
                    </button>
                    {engineOpen && (
                      <EngineTuplePicker
                        mode="draft"
                        portal
                        anchor={engineChipRef.current}
                        ariaLabel={t("本次发送的引擎")}
                        value={effectiveEngine}
                        saving={sending}
                        onClose={() => setEngineOpen(false)}
                        onApply={(next, opts) => {
                          setEngineOverride(next.provider ? next : null);
                          if (!opts?.keepOpen) setEngineOpen(false);
                        }}
                      />
                    )}
                  </span>
                )}
                <span class="nx-spacer" />
                {effMode === "continue" && continuable
                  ? <ContinuationQuota key={continuable.id} id={continuable.id} />
                  : <ComposerQuota provider={effectiveEngine.provider} model={effectiveEngine.model} />}
                <button type="submit" class={hasQuickPayload && !sending && quickUploading === 0 ? "nx-btn sm primary nx-rc-send-btn" : "nx-btn sm nx-rc-send-btn"} disabled={sending || quickUploading > 0 || !hasQuickPayload}>
                  {sending ? t("发送中…") : t(effMode === "continue" ? "续聊发送" : "新派任务")}
                </button>
              </div>
            </form>
          </div>
        )}
      </>
    )}
    {larkBindOpen && role && (
      <LazyLarkBotModal
        target={{ kind: "role", roleId }}
        targetName={roleLabel}
        editing={roleBot}
        onClose={() => setLarkBindOpen(false)}
      />
    )}
  </section>;
}
