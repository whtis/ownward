// 资料库 → 分享管理 Tab（纸墨 / 石墨规范）：
// 桌面左列表 + 右侧阅读，管理按需展开。沙箱 iframe（无 allow-same-origin，本人三档免输码预览）；窄屏自适应列表 ↔ 详情。
import type { JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useShareNavigation } from "../share/use-share-navigation.ts";
import { safeUrl } from "../conversation/md.ts";
import { closeModalDialog, DialogCloseButton, openModalDialog, useBackdropClose } from "../dialog.tsx";
import { t } from "../i18n.ts";
import { navigate, route } from "../router.ts";
import { ListSkeleton } from "../skeleton.tsx";
import { toast } from "../state/toast.ts";
import { currentTimeZone, formatTime } from "../time.ts";
import { relAge } from "../work/list-model.ts";
import { MoreMenu } from "../MoreMenu.tsx";
import { LibrarySearch } from "./LibrarySearch.tsx";
import {
  calcCleanupBytes,
  defaultCustomExpiryDate,
  filterShares,
  findDuplicateShareGroups,
  formatShareBytes,
  formatShareCopyBundle,
  formatShareExpiryDate,
  shareDirectUrl,
  shareMinDateInput,
  sharePlainUrl,
  shareRevisionOf,
  shareSourceLabel,
  shareSourceRoute,
  shareStorageBytes,
  shareValidityInfo,
  validateCustomExpiryDate,
  type ShareAdminItem,
  type ShareDuplicateGroup,
  type ShareRevisionItem,
  type ShareVisibility,
  type ShareVisibilityFilter,
} from "./shares-model.ts";
import {
  organizeShareItems,
  type ShareAction,
  hideExpiredShares,
  loadShares,
  mobileShareView,
  rollbackShareItem,
  selectedShareId,
  shareGroupMode,
  shares,
  sharesError,
  sharesLoaded,
  shareVisFilter,
  updateShareItem,
} from "./shares-store.ts";

const Ic = ({ d, size = 14, cls = "lib-ic" }: { d: JSX.Element; size?: number; cls?: string }) => (
  <svg class={cls} viewBox="0 0 20 20" width={size} height={size} aria-hidden="true">{d}</svg>
);

const IC_LOCK = <><rect x="4.5" y="9" width="11" height="7.5" rx="1.8" /><path d="M7.2 9V6.6a2.8 2.8 0 0 1 5.6 0V9" /></>;
const IC_KEY = <><circle cx="7.2" cy="10" r="3" /><path d="M10.2 10h6.6M14.4 10v2.4M16.4 10v1.8" /></>;
const IC_LINK = <><path d="M8.5 11.5 11.5 8.5M7 13.5l-1.3 1.3a2.8 2.8 0 1 1-4-4L3.5 9M13 6.5l1.3-1.3a2.8 2.8 0 1 1 4 4L16.5 11" /></>;
const IC_COPY = <><rect x="7" y="7" width="9.5" height="9.5" rx="1.6" /><path d="M4.8 13H4a1.5 1.5 0 0 1-1.5-1.5V4A1.5 1.5 0 0 1 4 2.5h7.5A1.5 1.5 0 0 1 13 4v.8" /></>;
const IC_REFRESH = <><path d="M15.6 10a5.6 5.6 0 1 1-1.5-3.8" /><path d="M15.6 4.4v3h-3" /></>;
const IC_EXT = <><path d="M11.5 4.2h4.3v4.3M15.8 4.2 9.4 10.6" /><path d="M15.2 11.2v3.6a1.4 1.4 0 0 1-1.4 1.4H5.2a1.4 1.4 0 0 1-1.4-1.4V6.2a1.4 1.4 0 0 1 1.4-1.4h3.6" /></>;
const IC_EXPAND = <path d="M4.2 8.2V4.2h4M15.8 8.2V4.2h-4M4.2 11.8v4h4M15.8 11.8v4h-4" />;
const IC_SHRINK = <path d="M8.2 4.2v4h-4M11.8 4.2v4h4M8.2 15.8v-4h-4M11.8 15.8v-4h4" />;
const IC_EDIT = <path d="M13.6 3.6a1.6 1.6 0 0 1 2.3 2.3L7.2 14.6l-3.4 1 1-3.4z" />;
const IC_EYE = <><path d="M2.6 10s2.8-4.8 7.4-4.8S17.4 10 17.4 10s-2.8 4.8-7.4 4.8S2.6 10 2.6 10z" /><circle cx="10" cy="10" r="2.2" /></>;
const IC_EYE_OFF = <><path d="M3 3l14 14M8.2 5.4A7.6 7.6 0 0 1 10 5.2c4.6 0 7.4 4.8 7.4 4.8a13 13 0 0 1-2.5 2.8M6.1 6.7A13 13 0 0 0 2.6 10s2.8 4.8 7.4 4.8c.9 0 1.8-.2 2.6-.5" /></>;
const IC_TRASH = <><path d="M4.2 6h11.6M8.2 6V4.4a1 1 0 0 1 1-1h1.6a1 1 0 0 1 1 1V6M6 6l.7 9.6a1.4 1.4 0 0 0 1.4 1.3h3.8a1.4 1.4 0 0 0 1.4-1.3L14 6" /></>;
const IC_HISTORY = <><path d="M4.4 10a5.6 5.6 0 1 0 1.5-3.8" /><path d="M4.4 4.4v3h3" /><path d="M10 7.2V10l2 1.4" /></>;
const IC_CHEVRON = <path d="M7.5 5.5 12 10l-4.5 4.5" />;

function visIcon(v: ShareVisibility): JSX.Element {
  if (v === "passcode") return IC_KEY;
  if (v === "link") return IC_LINK;
  return IC_LOCK;
}

function visShortText(v: ShareVisibility): string {
  if (v === "passcode") return t("凭码");
  if (v === "link") return t("免登");
  return t("私密");
}

async function copyText(str: string, okMsg: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(str);
    toast(okMsg);
  } catch {
    toast(t("复制失败：浏览器不让写剪贴板"), "bad");
  }
}

function DeleteShareDialog({ items, busy, onCancel, onConfirm }: {
  items: ShareAdminItem[] | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdrop = useBackdropClose(ref, onCancel, busy);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (items) openModalDialog(d);
    else closeModalDialog(d);
  }, [items]);
  useEffect(() => {
    const d = ref.current;
    return () => { if (d) closeModalDialog(d); };
  }, []);
  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      class="nx-dialog lib-confirm-dialog"
      {...backdrop}
      onClose={() => { if (items && !busy) onCancel(); }}
      aria-labelledby="lib-del-title"
    >
      {items && (
        <>
          <div class="nx-dialog-head">
            <b id="lib-del-title">{t("删除分享")}</b>
            <DialogCloseButton disabled={busy} onClick={onCancel} />
          </div>
          <div class="lib-confirm-body">
            <p>{items.length === 1 ? t("确认彻底删除「{0}」？", items[0]!.title) : t("永久删除这 {0} 份分享？", items.length)}</p>
            <ul class="lib-delete-list">
              {items.map(it => (
                <li key={it.token}>
                  {items.length > 1 && <strong>{it.title}</strong>}
                  <span>{visShortText(it.visibility)} · {formatTime(it.createdAt, "short")} · {t("{0} 份快照", it.revisions?.length ?? 0)}</span>
                </li>
              ))}
            </ul>
            <p class="lib-confirm-note">{t("删除后分享链接将立即失效，并永久清理本地分享目录及历史快照，无法恢复。如只是暂不对外公开，可将其切换为「私密」。")}</p>
          </div>
          <div class="nx-dialog-foot lib-confirm-acts">
            <button type="button" class="nx-btn ghost" disabled={busy} onClick={onCancel}>{t("取消")}</button>
            <button type="button" class="nx-btn danger" disabled={busy} onClick={onConfirm}>{busy ? t("删除中…") : items.length === 1 ? t("确认删除") : t("永久删除 {0} 份", items.length)}</button>
          </div>
        </>
      )}
    </dialog>
  );
}

function RollbackShareDialog({ item, target, busy, onCancel, onConfirm }: {
  item: ShareAdminItem;
  target: ShareRevisionItem | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdrop = useBackdropClose(ref, onCancel, busy);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (target) openModalDialog(d);
    else closeModalDialog(d);
  }, [target]);
  useEffect(() => {
    const d = ref.current;
    return () => { if (d) closeModalDialog(d); };
  }, []);
  const curRev = shareRevisionOf(item);
  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      class="nx-dialog lib-confirm-dialog lib-rollback-dialog"
      {...backdrop}
      onClose={() => { if (target && !busy) onCancel(); }}
      aria-labelledby="lib-rb-title"
    >
      {target && (
        <>
          <div class="nx-dialog-head">
            <b id="lib-rb-title">{t("回滚分享版本")}</b>
            <DialogCloseButton disabled={busy} onClick={onCancel} />
          </div>
          <div class="lib-confirm-body">
            <p>{t("确认将「{0}」回滚至 v{1}？", item.title, target.revision)}</p>
            <p class="lib-confirm-note">
              {t("当前生效版本（v{0}）会先自动归档为历史快照，原链接、访问权限、访问码与访客会话保持不变，随时可再次切回。", curRev)}
            </p>
            <div class="lib-rb-meta mono">
              <span>v{target.revision}</span>
              <span>·</span>
              <span>{t("归档于 {0}", formatTime(target.archivedAt, "short"))}</span>
              <span>·</span>
              <span>{formatShareBytes(target.bytes)}</span>
              {target.changeNote && <><span>·</span><span>{target.changeNote}</span></>}
            </div>
          </div>
          <div class="nx-dialog-foot lib-confirm-acts">
            <button type="button" class="nx-btn ghost" disabled={busy} onClick={onCancel}>{t("取消")}</button>
            <button type="button" class="nx-btn primary" disabled={busy} onClick={onConfirm}>{busy ? t("回滚中…") : t("确认回滚")}</button>
          </div>
        </>
      )}
    </dialog>
  );
}

function CleanupDuplicatesDialog({ group, busy, onCancel, onConfirm }: {
  group: ShareDuplicateGroup | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (tokens: string[]) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const backdrop = useBackdropClose(ref, onCancel, busy);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (group) {
      setSelected([]);
      openModalDialog(d);
    } else {
      closeModalDialog(d);
    }
  }, [group?.key, group?.items.length]);

  useEffect(() => {
    const d = ref.current;
    return () => { if (d) closeModalDialog(d); };
  }, []);

  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const freedBytes = useMemo(() => (group ? calcCleanupBytes(group.items, selectedSet) : 0), [group, selectedSet]);

  const toggleToken = (token: string) => {
    setSelected((prev) => (prev.includes(token) ? prev.filter((x) => x !== token) : [...prev, token]));
  };

  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      class="nx-dialog lib-confirm-dialog lib-cleanup-dialog"
      {...backdrop}
      onClose={() => { if (group && !busy) onCancel(); }}
      aria-labelledby="lib-cleanup-title"
    >
      {group && (
        <>
          <div class="nx-dialog-head">
            <b id="lib-cleanup-title">{t("清理同来源旧分享")}</b>
            <DialogCloseButton disabled={busy} onClick={onCancel} />
          </div>
          <div class="lib-confirm-body">
            <p class="lib-confirm-note">
              {t("以下 {0} 份分享均来自「{1}」，可能是不同报告。勾选后确认将永久删除分享和快照，链接立即失效。", group.items.length, group.label)}
            </p>
            <div class="lib-cleanup-list">
              {group.items.map((it) => {
                const isLatest = it.token === group.latest.token;
                const checked = selectedSet.has(it.token);
                const rev = shareRevisionOf(it);
                const bytes = shareStorageBytes(it);
                return (
                  <label key={it.token} class="lib-cleanup-item" data-checked={checked ? "true" : undefined}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy || (!checked && selected.length >= 200)}
                      data-cleanup-token={it.token}
                      onChange={() => toggleToken(it.token)}
                    />
                    <div class="lib-cleanup-item-info">
                      <div class="lib-cleanup-item-l1">
                        <span class="lib-cleanup-item-title">{it.title}</span>
                        <span class="lib-rev-tag mono">v{rev}</span>
                        {isLatest && <span class="nx-chip lib-latest-chip">{t("最近更新")}</span>}
                      </div>
                      <div class="lib-cleanup-item-l2 mono">
                        <span>{visShortText(it.visibility)}</span>
                        <span>·</span>
                        <span>{formatTime(it.updatedAt || it.createdAt, "short")}</span>
                        <span>·</span>
                        <span>{formatShareBytes(bytes)}</span>
                        <span>·</span>
                        <span class="lib-cleanup-path">{it.path}</span>
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
            <p class="lib-cleanup-summary">
              {selected.length >= 200 ? t("每次最多选择 200 份") : selected.length > 0
                ? t("已勾选 {0} 份（将释放 {1}），未勾选的 {2} 份保持不变", selected.length, formatShareBytes(freedBytes), group.items.length - selected.length)
                : t("请至少勾选 1 份要清理的分享")}
            </p>
          </div>
          <div class="nx-dialog-foot lib-confirm-acts">
            <button type="button" class="nx-btn ghost" disabled={busy} onClick={onCancel}>{t("取消")}</button>
            <button
              type="button"
              class="nx-btn danger"
              disabled={busy || selected.length === 0 || selected.length > 200}
              onClick={() => onConfirm(selected)}
            >
              {busy ? t("清理中…") : t("确认清理 ({0})", selected.length)}
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}

function ShareDetail({ item, dupGroup, onOpenCleanup, onDelete, organizing }: {
  organizing: boolean;
  item: ShareAdminItem;
  dupGroup: ShareDuplicateGroup | null;
  onOpenCleanup: (group: ShareDuplicateGroup) => void;
  onDelete: () => void;
}) {
  const shareFrame = useShareNavigation();
  const [busy, setBusy] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(item.title);
  const [editingCode, setEditingCode] = useState(false);
  const [codeDraft, setCodeDraft] = useState("");
  const [editingExpiry, setEditingExpiry] = useState(false);
  const [expiryDateDraft, setExpiryDateDraft] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [details, setDetails] = useState<{ showCode: boolean } | null>(null);
  const detailsOpen = details !== null;
  const showCode = details?.showCode ?? false;
  const detailsButton = useRef<HTMLButtonElement>(null);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [rollbackTarget, setRollbackTarget] = useState<ShareRevisionItem | null>(null);

  // 只给发起操作的这次展开显示访问码，收起后迟到的响应不能再次亮码。
  const revealCode = () => setDetails((current) => current && current === details ? { showCode: true } : current);

  const closeDetails = () => {
    setDetails(null);
    setEditingCode(false);
    setCodeDraft("");
    setEditingTitle(false);
    setEditingExpiry(false);
  };

  useEffect(() => {
    if (!fullscreen && !detailsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      if (e.isComposing || e.target instanceof HTMLInputElement) return;
      if (!fullscreen && e.target instanceof Element && !e.target.closest(".lib-sh-detail") && e.target !== document.body) return;
      e.preventDefault();
      if (detailsOpen) {
        closeDetails();
        detailsButton.current?.focus();
      } else setFullscreen(false);
    };
    // 在工作台的全局返回键之前处理，避免 Esc 同时关掉背后的停靠栏。
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [fullscreen, detailsOpen]);

  const tz = currentTimeZone();
  const rev = shareRevisionOf(item);
  const revisions = item.revisions ?? [];
  const validity = shareValidityInfo(item, Date.now(), t);
  const directUrl = shareDirectUrl(item);
  const plainUrl = sharePlainUrl(item);
  const expDateText = formatShareExpiryDate(item.expiresAt, tz);
  const minDateStr = shareMinDateInput(Date.now(), tz);
  const srcRoute = shareSourceRoute(item.source);
  const srcName = shareSourceLabel(item.source, t);
  const previewSrc = `${item.previewPath}${item.previewPath.includes("?") ? "&" : "?"}_r=${reloadKey}&_v=${item.passcodeVersion}&_rev=${rev}`;

  const saveTitle = async () => {
    const next = titleDraft.trim();
    if (!next || next === item.title) { setEditingTitle(false); return; }
    setBusy(true);
    const r = await updateShareItem(item.token, { title: next });
    setBusy(false);
    if (!r.ok) { toast(r.msg, "bad"); return; }
    setEditingTitle(false);
    toast(t("标题已更新"));
  };

  const switchVisibility = async (nextVis: ShareVisibility) => {
    if (busy || nextVis === item.visibility) return;
    setBusy(true);
    const r = await updateShareItem(item.token, { visibility: nextVis });
    setBusy(false);
    if (!r.ok) { toast(r.msg, "bad"); return; }
    if (nextVis === "passcode") {
      revealCode();
      toast(t("已切换为凭码访问"));
    } else if (nextVis === "private") {
      toast(t("已切回私密（仅工作台本人可看），旧访客会话已失效"));
    } else {
      toast(t("已切换为持链免登"));
    }
  };

  const saveCustomPasscode = async () => {
    const code = codeDraft.trim();
    if (code.length < 4 || code.length > 32) {
      toast(t("访问码长度须为 4–32 位"), "bad");
      return;
    }
    setBusy(true);
    const r = await updateShareItem(item.token, { passcode: code });
    setBusy(false);
    if (!r.ok) { toast(r.msg, "bad"); return; }
    setEditingCode(false);
    setCodeDraft("");
    revealCode();
    toast(t("访问码已更新，所有旧访客会话已立即失效"));
  };

  const resetPasscode = async () => {
    if (busy) return;
    setBusy(true);
    const r = await updateShareItem(item.token, { resetPasscode: true });
    setBusy(false);
    if (!r.ok) { toast(r.msg, "bad"); return; }
    revealCode();
    toast(t("访问码已重置，所有旧访客会话已立即失效"));
  };

  const setExpiryPreset = async (days: number) => {
    if (busy) return;
    setBusy(true);
    const r = await updateShareItem(item.token, { expiresDays: days });
    setBusy(false);
    if (!r.ok) { toast(r.msg, "bad"); return; }
    setEditingExpiry(false);
    const nextDate = formatShareExpiryDate(r.share.expiresAt, tz);
    toast(nextDate ? t("有效期已修改为 {0} 天（至 {1}）", days, nextDate) : t("有效期已修改为 {0} 天", days));
  };

  const setExpiryPermanent = async () => {
    if (busy || item.expiresAt === null) return;
    setBusy(true);
    const r = await updateShareItem(item.token, { permanent: true });
    setBusy(false);
    if (!r.ok) { toast(r.msg, "bad"); return; }
    setEditingExpiry(false);
    toast(t("已设为永久有效"));
  };

  const saveCustomExpiry = async () => {
    if (busy) return;
    const check = validateCustomExpiryDate(expiryDateDraft, Date.now(), tz);
    if (!check.ok) {
      toast(check.reason === "past" ? t("到期时间不能早于当前时间") : t("请选择有效的到期日期"), "bad");
      return;
    }
    setBusy(true);
    const r = await updateShareItem(item.token, { expiresAt: check.date });
    setBusy(false);
    if (!r.ok) { toast(r.msg, "bad"); return; }
    setEditingExpiry(false);
    const nextDate = formatShareExpiryDate(r.share.expiresAt, tz) || check.date;
    toast(t("有效期已修改至 {0}", nextDate));
  };

  const doRollback = async () => {
    if (!rollbackTarget || busy) return;
    const targetRev = rollbackTarget.revision;
    setBusy(true);
    const r = await rollbackShareItem(item.token, targetRev);
    setBusy(false);
    setRollbackTarget(null);
    if (!r.ok) { toast(r.msg, "bad"); return; }
    setReloadKey((k) => k + 1);
    toast(t("已回滚至 v{0}（当前 v{1}）", r.rolledBackTo, r.revision));
  };

  const fullscreenLabel = fullscreen ? t("退出全屏") : t("全屏");

  return (
    <div class={`lib-sh-detail${fullscreen ? " is-fullscreen" : ""}`}>
      <div class="lib-sh-preview-bar">
        <button
          type="button"
          class="nx-icon-btn lib-sh-back"
          aria-label={t("返回分享列表")}
          onClick={() => { closeDetails(); mobileShareView.value = "list"; }}
        >
          <Ic d={IC_CHEVRON} size={18} />
        </button>
        <h2 class="lib-sh-title" title={item.title}>{detailsOpen ? t("分享详情与管理") : item.title}</h2>
        <button
          ref={detailsButton}
          type="button"
          class="nx-btn ghost lib-sh-toggle"
          aria-label={`${visShortText(item.visibility)} · ${detailsOpen ? t("收起详情") : t("详情")}`}
          aria-controls="lib-sh-settings"
          aria-expanded={detailsOpen}
          title={t("分享详情与管理")}
          onClick={() => detailsOpen ? closeDetails() : setDetails({ showCode: false })}
        >
          <span class="lib-vis-badge" data-vis={item.visibility}>
            <Ic d={visIcon(item.visibility)} size={12} />
            {visShortText(item.visibility)}
          </span>
          <span class="lib-sh-toggle-label">{detailsOpen ? t("收起") : t("详情")}</span>
          <Ic d={IC_CHEVRON} size={14} cls="lib-ic lib-chev" />
        </button>
        <div class="lib-sh-preview-acts">
          <button
            type="button"
            class="nx-icon-btn"
            title={t("刷新")}
            aria-label={t("刷新")}
            onClick={() => { void loadShares(); setReloadKey((k) => k + 1); }}
          >
            <Ic d={IC_REFRESH} size={16} />
          </button>
          <button
            type="button"
            class="nx-btn ghost"
            title={fullscreenLabel}
            aria-label={fullscreenLabel}
            onClick={() => { closeDetails(); setFullscreen((v) => !v); }}
          >
            <Ic d={fullscreen ? IC_SHRINK : IC_EXPAND} size={18} />
            <span>{fullscreenLabel}</span>
          </button>
          <a
            class="nx-btn ghost"
            data-open-ext="true"
            title={t("新标签打开")}
            aria-label={t("新标签打开")}
            href={safeUrl(directUrl)}
            target="_blank"
            rel="noopener noreferrer"
          >
            <Ic d={IC_EXT} size={18} />
            <span>{t("新标签打开")}</span>
          </a>
        </div>
      </div>

      <div class="lib-sh-head" id="lib-sh-settings" hidden={!detailsOpen}>
        <div class="lib-sh-head-top">
          <div class="lib-sh-title-wrap">
            {editingTitle ? (
              <form class="lib-sh-title-form" onSubmit={(e) => { e.preventDefault(); void saveTitle(); }}>
                <input
                  type="text"
                  class="lib-inline-in"
                  value={titleDraft}
                  maxLength={140}
                  disabled={busy}
                  aria-label={t("分享标题")}
                  autoFocus
                  onInput={(e) => setTitleDraft((e.currentTarget as HTMLInputElement).value)}
                  onKeyDown={(e) => { if (e.key === "Escape") { setEditingTitle(false); setTitleDraft(item.title); } }}
                />
                <button type="submit" class="nx-btn sm primary" disabled={busy || !titleDraft.trim()}>{t("保存")}</button>
                <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => { setEditingTitle(false); setTitleDraft(item.title); }}>{t("取消")}</button>
              </form>
            ) : (
              <div class="lib-sh-title-row">
                <strong class="lib-sh-full-title">{item.title}</strong>
                <span
                  class="nx-chip mono lib-ver-chip"
                  data-revision={rev}
                  title={item.restoredFromRevision ? t("回滚自 v{0}", item.restoredFromRevision) : undefined}
                >
                  v{rev}
                </span>
                <button
                  type="button"
                  class="nx-icon-btn lib-sh-edit-btn"
                  title={t("修改标题")}
                  aria-label={t("修改标题")}
                  onClick={() => { setTitleDraft(item.title); setEditingTitle(true); }}
                >
                  <Ic d={IC_EDIT} size={13} />
                </button>
              </div>
            )}
          </div>

          <div class="lib-sh-primary-acts">
            {item.visibility === "passcode" && (
              <>
                <button
                  type="button"
                  class="nx-btn sm primary"
                  disabled={!item.passcode}
                  title={!item.passcode ? t("历史记录仅存哈希，重置访问码后可使用带码直达分享") : t("复制带码直达链接与访问码文案（点链免手输）")}
                  onClick={() => void copyText(formatShareCopyBundle(item, t, tz), t("已复制链接和访问码"))}
                >
                  <Ic d={IC_COPY} size={13} />
                  <span>{t("复制链接和访问码")}</span>
                </button>
                {item.passcode ? (
                  <>
                    <button
                      type="button"
                      class="nx-btn sm"
                      data-copy-direct="true"
                      title={t("复制带 #code= 的直达链接，对方点开自动解锁")}
                      onClick={() => void copyText(directUrl, t("已复制带码直达链接"))}
                    >
                      {t("复制直达链接")}
                    </button>
                    <button
                      type="button"
                      class="nx-btn sm ghost"
                      data-copy-plain="true"
                      title={t("仅复制不含访问码的纯链接，打开时需手动输入访问码")}
                      onClick={() => void copyText(plainUrl, t("已复制纯链接"))}
                    >
                      {t("复制纯链")}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    class="nx-btn sm"
                    onClick={() => void copyText(plainUrl, t("已复制分享链接"))}
                  >
                    {t("复制链接")}
                  </button>
                )}
              </>
            )}
            {item.visibility === "link" && (
              <button
                type="button"
                class="nx-btn sm primary"
                onClick={() => void copyText(plainUrl, t("已复制免登链接"))}
              >
                <Ic d={IC_COPY} size={13} />
                <span>{t("复制链接")}</span>
              </button>
            )}
          </div>
        </div>

        {item.summary && <p class="lib-sh-summary">{item.summary}</p>}

        <div class="lib-sh-meta-row">
          {srcName && (
            srcRoute ? (
              <button
                type="button"
                class="nx-chip lib-src-chip"
                title={t("跳回原会话")}
                onClick={() => navigate(srcRoute, { via: t("资料库") })}
              >
                <span>{t("来源")} · {srcName}</span>
                <Ic d={IC_EXT} size={11} />
              </button>
            ) : (
              <span class="nx-chip lib-src-chip is-static">{t("来源")} · {srcName}</span>
            )
          )}
          <span>{t("沙箱隔离 · 本人免码")}</span>
          {item.isDir && <span class="nx-chip">{t("目录站点")}</span>}
          {dupGroup && (
            <button
              type="button"
              class="nx-chip lib-dup-chip"
              onClick={() => onOpenCleanup(dupGroup)}
            >
              {t("同来源共 {0} 份 · 清理旧版", dupGroup.items.length)}
            </button>
          )}
          <span class="lib-sh-meta-item mono">{formatShareBytes(item.bytes)}</span>
          <span class="lib-sh-meta-sep">·</span>
          <span class="lib-sh-meta-item" title={item.createdAt}>{formatTime(item.createdAt, "short")}</span>
          {item.updatedAt && item.updatedAt !== item.createdAt && (
            <>
              <span class="lib-sh-meta-sep">·</span>
              <span class="lib-sh-meta-item lib-sh-updated" title={item.updatedAt}>{t("更新于 {0}", formatTime(item.updatedAt, "short"))}</span>
            </>
          )}
          {item.changeNote && (
            <>
              <span class="lib-sh-meta-sep">·</span>
              <span class="lib-sh-note" title={item.changeNote}>{item.changeNote}</span>
            </>
          )}
          <span class="lib-sh-meta-sep">·</span>
          <span class="lib-sh-meta-item lib-validity" data-tone={validity.tone}>
            {validity.text}
            {expDateText ? ` (${expDateText})` : ""}
          </span>
          <button
            type="button"
            class="lib-sh-url mono"
            title={showCode ? directUrl : plainUrl}
            onClick={() => void copyText(directUrl, item.visibility === "passcode" && item.passcode ? t("已复制带码直达链接") : t("已复制分享链接"))}
          >
            {item.visibility === "passcode" && item.passcode
              ? `${item.path}#code=${showCode ? item.passcode : "••••••"}`
              : item.path}
          </button>
        </div>

        <div class="lib-sh-controls">
          <div class="lib-ctrl-group">
            <span class="lib-ctrl-lbl">{t("访问权限")}</span>
            <div class="nx-segctl lib-vis-seg" role="group" aria-label={t("访问权限")}>
              {(["private", "passcode", "link"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  disabled={busy}
                  data-on={item.visibility === v ? "true" : undefined}
                  aria-pressed={item.visibility === v}
                  onClick={() => void switchVisibility(v)}
                >
                  <Ic d={visIcon(v)} size={12} />
                  <span>{visShortText(v)}</span>
                </button>
              ))}
            </div>
          </div>

          {item.visibility === "passcode" && (
            <div class="lib-ctrl-group lib-code-group">
              <span class="lib-ctrl-lbl">{t("访问码")}</span>
              {editingCode ? (
                <form class="lib-code-form" onSubmit={(e) => { e.preventDefault(); void saveCustomPasscode(); }}>
                  <input
                    type="text"
                    class="lib-inline-in mono"
                    value={codeDraft}
                    minLength={4}
                    maxLength={32}
                    disabled={busy}
                    placeholder={t("4–32 位字符")}
                    aria-label={t("自定义访问码")}
                    autoFocus
                    onInput={(e) => setCodeDraft((e.currentTarget as HTMLInputElement).value)}
                    onKeyDown={(e) => { if (e.key === "Escape") { setEditingCode(false); setCodeDraft(""); } }}
                  />
                  <button type="submit" class="nx-btn sm primary" disabled={busy || codeDraft.trim().length < 4}>{t("保存")}</button>
                  <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => { setEditingCode(false); setCodeDraft(""); }}>{t("取消")}</button>
                </form>
              ) : (
                <div class="lib-code-bar">
                  <code class="lib-code-val mono" data-revealed={showCode ? "true" : undefined}>
                    {item.passcode ? (showCode ? item.passcode : "••••••") : t("仅存哈希（重置后可带码）")}
                  </code>
                  {item.passcode && (
                    <button
                      type="button"
                      class="nx-btn sm ghost"
                      aria-label={showCode ? t("隐藏访问码") : t("显示访问码")}
                      onClick={() => setDetails({ showCode: !showCode })}
                    >
                      <Ic d={showCode ? IC_EYE_OFF : IC_EYE} size={13} />
                      <span>{showCode ? t("隐藏") : t("显示")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    class="nx-btn sm ghost"
                    disabled={busy}
                    onClick={() => { setCodeDraft(item.passcode || ""); setEditingCode(true); }}
                  >
                    {t("自定义")}
                  </button>
                  <button
                    type="button"
                    class="nx-btn sm ghost"
                    disabled={busy}
                    title={t("重新生成 6 位访问码并立即令旧访客会话失效")}
                    onClick={() => void resetPasscode()}
                  >
                    {t("重置码")}
                  </button>
                </div>
              )}
            </div>
          )}

          <div class="lib-ctrl-group lib-exp-group">
            <span class="lib-ctrl-lbl">{t("有效期")}</span>
            <div class="lib-exp-acts">
              {([1, 7, 30, 90] as const).map((days) => (
                <button
                  key={days}
                  type="button"
                  class="nx-btn sm ghost"
                  data-exp-days={days}
                  disabled={busy}
                  title={t("从当前起直接修改为 {0} 天有效", days)}
                  onClick={() => void setExpiryPreset(days)}
                >
                  {t("{0} 天", days)}
                </button>
              ))}
              <button
                type="button"
                class="nx-btn sm ghost"
                data-exp-permanent="true"
                data-on={item.expiresAt === null ? "true" : undefined}
                aria-pressed={item.expiresAt === null}
                disabled={busy || item.expiresAt === null}
                onClick={() => void setExpiryPermanent()}
              >
                {t("永久")}
              </button>
              {editingExpiry ? (
                <form class="lib-exp-form" noValidate onSubmit={(e) => { e.preventDefault(); void saveCustomExpiry(); }}>
                  <input
                    type="date"
                    class="lib-inline-in lib-exp-date-in mono"
                    value={expiryDateDraft}
                    min={minDateStr}
                    disabled={busy}
                    aria-label={t("自定义到期日期")}
                    onInput={(e) => setExpiryDateDraft((e.currentTarget as HTMLInputElement).value)}
                    onChange={(e) => setExpiryDateDraft((e.currentTarget as HTMLInputElement).value)}
                    onKeyDown={(e) => { if (e.key === "Escape") setEditingExpiry(false); }}
                  />
                  <button type="submit" class="nx-btn sm primary" disabled={busy || !expiryDateDraft}>{t("保存")}</button>
                  <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => setEditingExpiry(false)}>{t("取消")}</button>
                </form>
              ) : (
                <button
                  type="button"
                  class="nx-btn sm ghost"
                  data-exp-custom="true"
                  disabled={busy}
                  title={expDateText ? t("当前到期日：{0}，点击修改为指定日期", expDateText) : t("指定具体到期日期")}
                  onClick={() => {
                    setExpiryDateDraft(defaultCustomExpiryDate(item, Date.now(), tz));
                    setEditingExpiry(true);
                  }}
                >
                  {t("指定日期")}
                </button>
              )}
            </div>
          </div>

          <button
            type="button"
            class="nx-btn sm danger lib-sh-del-btn"
            disabled={busy || organizing}
            onClick={onDelete}
          >
            <Ic d={IC_TRASH} size={13} />
            <span>{t("删除")}</span>
          </button>
        </div>

        {revisions.length > 0 && (
          <div class="lib-sh-history" data-open={historyOpen ? "true" : undefined}>
            <button
              type="button"
              class="lib-sh-history-head"
              aria-expanded={historyOpen}
              onClick={() => setHistoryOpen((v) => !v)}
            >
              <Ic d={IC_CHEVRON} size={12} cls="lib-ic lib-chev" />
              <Ic d={IC_HISTORY} size={13} />
              <span class="lib-sh-history-title">{t("历史版本")}</span>
              <span class="lib-sh-history-cnt mono">{revisions.length}/3</span>
              <span class="lib-sh-history-hint">{t("最多保留最近 3 版")}</span>
            </button>
            {historyOpen && (
              <div class="lib-sh-history-list">
                {revisions.map((snap) => (
                  <div key={snap.revision} class="lib-rev-row" data-snapshot-rev={snap.revision}>
                    <span class="nx-chip mono lib-rev-chip">v{snap.revision}</span>
                    <span class="lib-rev-time" title={snap.archivedAt}>{t("归档于 {0}", formatTime(snap.archivedAt, "short"))}</span>
                    <span class="lib-rev-size mono">{formatShareBytes(snap.bytes)}</span>
                    {snap.changeNote && <span class="lib-rev-note" title={snap.changeNote}>{snap.changeNote}</span>}
                    <button
                      type="button"
                      class="nx-btn sm ghost lib-rev-rollback"
                      disabled={busy}
                      data-rollback-rev={snap.revision}
                      onClick={() => setRollbackTarget(snap)}
                    >
                      {t("回滚到此版本")}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div class="lib-sh-frame-wrap">
        {item.expired ? (
          <div class="nx-state lib-sh-expired-box">
            <p>{t("该分享已过期，外链访问已拦截。可在「详情」中修改有效期，或在下方直接续期。")}</p>
            <div class="lib-exp-recover-acts">
              <button type="button" class="nx-btn sm primary" disabled={busy} onClick={() => void setExpiryPreset(7)}>
                {t("设为 7 天")}
              </button>
              <button type="button" class="nx-btn sm" disabled={busy} onClick={() => void setExpiryPreset(30)}>
                {t("设为 30 天")}
              </button>
              <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => void setExpiryPermanent()}>
                {t("设为永久")}
              </button>
            </div>
          </div>
        ) : (
          <iframe
            ref={shareFrame}
            key={`${item.token}:${item.visibility}:${rev}:${reloadKey}`}
            class="lib-sh-iframe"
            sandbox="allow-scripts allow-popups allow-downloads allow-modals"
            referrerpolicy="no-referrer"
            src={previewSrc}
            title={item.title}
          />
        )}
      </div>

      <RollbackShareDialog
        item={item}
        target={rollbackTarget}
        busy={busy}
        onCancel={() => setRollbackTarget(null)}
        onConfirm={() => void doRollback()}
      />
    </div>
  );
}

export function SharesTab({ searchQuery, onQueryChange }: { searchQuery: string; onQueryChange: (value: string) => void }) {
  const r = route.value;
  const all = shares.value;
  const vis = shareVisFilter.value;
  const hideExp = hideExpiredShares.value;
  const groupMode = shareGroupMode.value;
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [cleanupGroup, setCleanupGroup] = useState<ShareDuplicateGroup | null>(null);
  const [archived, setArchived] = useState(false);
  const [selection, setSelection] = useState<ShareAdminItem[] | null>(null);
  const [toDelete, setToDelete] = useState<ShareAdminItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [menuAbove, setMenuAbove] = useState("");
  const selecting = selection !== null;
  const filtered = useMemo(() => filterShares(all, { q: searchQuery, visibility: vis, hideExpired: hideExp, archived }),
    [all, searchQuery, vis, hideExp, archived]);
  // 详情和列表共用当前结果。折叠组内的行不进入全选，也不能从详情跨组清理。
  const dupGroups = useMemo(() => findDuplicateShareGroups(filtered, t), [filtered]);
  const grouped = groupMode === "duplicates";
  const visible = useMemo(() => grouped ? dupGroups.flatMap(g => collapsedGroups[g.key] ? [] : g.items) : filtered,
    [grouped, dupGroups, collapsedGroups, filtered]);
  const chosen = new Set(selection?.map(row => row.token));
  const allChecked = visible.length > 0 && visible.every(row => chosen.has(row.token));
  const selected = selection?.length ?? 0;
  const toggleRow = (item: ShareAdminItem) => {
    if (!selection || busy) return;
    if (chosen.has(item.token)) setSelection(selection.filter(x => x.token !== item.token));
    else if (selected >= 200) toast(t("每次最多选择 200 份"), "bad");
    else setSelection([...selection, item]);
  };

  useEffect(() => {
    if (grouped && !dupGroups.length) shareGroupMode.value = "flat";
  }, [grouped, dupGroups.length]);

  useEffect(() => {
    setSelection(null);
    setCleanupGroup(null);
    setToDelete(null);
  }, [searchQuery, vis, hideExp, archived, groupMode]);

  const available = useMemo(() => new Map(visible.map(row => [row.token, row.stateTag])), [visible]);
  const stillListed = (rows: ShareAdminItem[]) => rows.every(row => available.has(row.token) && available.get(row.token) === row.stateTag);
  useEffect(() => {
    if (!busy && selection && !stillListed(selection)) {
      setSelection(null);
      setToDelete(null);
      toast(t("列表有变化，请重新选择"), "bad");
    }
  }, [available, busy]);

  useEffect(() => {
    if (!selecting || busy || toDelete) return;
    const cancel = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      e.stopPropagation();
      setSelection(null);
    };
    document.addEventListener("keydown", cancel, true);
    return () => document.removeEventListener("keydown", cancel, true);
  }, [selecting, busy, toDelete]);

  // 已加载过的列表可能尚未包含深链目标，等新数据命中后再定位。普通刷新不抢回手机详情。
  const linked = r.shareId ? all.find(item => item.token === r.shareId) : undefined;
  useEffect(() => {
    if (!sharesLoaded.value || busy) return;
    if (linked) {
      setArchived(!!linked.archived);
      selectedShareId.value = linked.token;
      mobileShareView.value = "detail";
    } else if (window.innerWidth <= 760) mobileShareView.value = "list";
  }, [r.shareId, sharesLoaded.value, linked?.token, linked?.archived]);

  const id = selectedShareId.value;
  const current = r.shareId ? linked ?? null : visible.find(x => x.token === id) ?? visible[0] ?? null;
  const currentGroup = dupGroups.find(g => (!grouped || !collapsedGroups[g.key]) && g.items.some(it => it.token === current?.token));

  const selectShare = (token: string) => {
    selectedShareId.value = token;
    mobileShareView.value = "detail";
    navigate({ tab: "notes", libraryTab: "shares", shareId: token }, { replace: false });
  };

  const showList = (nextArchive: boolean) => {
    setArchived(nextArchive);
    shareGroupMode.value = "flat";
    selectedShareId.value = null;
    mobileShareView.value = "list";
    navigate({ tab: "notes", libraryTab: "shares", shareId: null }, { replace: true });
  };

  const organize = async (action: ShareAction, rows: ShareAdminItem[]) => {
    if (busy || !rows.length) return;
    if ((selection || cleanupGroup) && !stillListed(rows)) {
      setSelection(null);
      setCleanupGroup(null);
      setToDelete(null);
      toast(t("列表有变化，请重新选择"), "bad");
      return;
    }
    setBusy(true);
    const res = await organizeShareItems(action, rows);
    setBusy(false);
    setToDelete(null);
    setCleanupGroup(null);
    if (!res.ok) {
      toast(res.msg, "bad");
      return;
    }
    setSelection(null);
    if (route.value === r && rows.some(row => row.token === selectedShareId.value)) {
      selectedShareId.value = null;
      mobileShareView.value = "list";
      navigate({ tab: "notes", libraryTab: "shares", shareId: null }, { replace: true });
    }
    if (res.cleanupFailedCount) toast(t("链接已失效，{0} 份分享的文件未完全清理", res.cleanupFailedCount), "bad");
    else toast(action === "archive" ? t("已归档 {0} 份，访问权限不变", res.count)
      : action === "restore" ? t("已恢复 {0} 份分享", res.count) : t("已删除 {0} 份分享", res.count));
  };

  const archiveAction = archived ? "restore" : "archive";
  const archiveLabel = archived ? t("恢复") : t("归档");
  const filterTabs: { id: ShareVisibilityFilter; label: string }[] = [
    { id: "all", label: t("全部") },
    { id: "passcode", label: t("凭码") },
    { id: "link", label: t("免登") },
    { id: "private", label: t("私密") },
  ];

  const hasFilters = vis !== "all" || hideExp || Boolean(searchQuery.trim());

  const renderShareRow = (item: ShareAdminItem, opts: { isLatest?: boolean } = {}) => {
    const active = current?.token === item.token;
    const val = shareValidityInfo(item, Date.now(), t);
    const roleLabel = shareSourceLabel(item.source, t);
    const rev = shareRevisionOf(item);
    const ts = item.updatedAt || item.createdAt;
    const age = relAge(ts, Date.now(), t) || formatTime(ts, "short");
    const checked = chosen.has(item.token);
    const content = (
      <span class="lib-sh-row-text">
        <span class="lib-sh-row-l1">
          <span class="lib-sh-row-title" title={item.title}>{item.title}</span>
          {opts.isLatest && <span class="lib-latest-tag">{t("最新")}</span>}
          <span class="lib-rev-tag mono" data-updated={rev > 1 ? "true" : undefined}>v{rev}</span>
          <span class="lib-vis-badge" data-vis={item.visibility}>
            <Ic d={visIcon(item.visibility)} size={11} />
            <span>{visShortText(item.visibility)}</span>
          </span>
        </span>
        <span class="lib-sh-row-l2">
          {roleLabel && <span class="lib-sh-row-role">{roleLabel}</span>}
          <span class="lib-sh-row-age mono" title={item.updatedAt ? t("更新于 {0}", formatTime(item.updatedAt, "short")) : formatTime(item.createdAt, "short")}>
            {age}
          </span>
          <span class="lib-sh-row-exp" data-tone={val.tone}>{val.text}</span>
        </span>
      </span>
    );
    return selecting ? (
      <label key={item.token} class="lib-sh-line lib-sh-pick" data-on={checked || undefined}>
        <input type="checkbox" disabled={busy || (!checked && selected >= 200)} checked={checked} aria-label={t("选择「{0}」", item.title)}
          data-pick={item.token} onChange={() => toggleRow(item)} />
        {content}
      </label>
    ) : (
      <div key={item.token} class="lib-sh-line" data-on={active || undefined}>
        <button type="button" class="lib-sh-row" data-nav-row="" data-share-id={item.token}
          data-on={active || undefined} aria-current={active ? "true" : undefined} onClick={() => selectShare(item.token)}>
          {content}
        </button>
        <span class="lib-sh-more" inert={busy} onClickCapture={e => {
          const list = e.currentTarget.closest(".lib-sh-list");
          if (!list) return;
          const { bottom, top } = list.getBoundingClientRect();
          const box = e.currentTarget.getBoundingClientRect();
          setMenuAbove(bottom - box.bottom < 110 && box.top - top > bottom - box.bottom ? item.token : "");
        }}>
          <MoreMenu label={t("管理「{0}」", item.title)} down={menuAbove !== item.token} entries={[
            { key: archiveAction, label: archiveLabel, run: () => organize(archiveAction, [item]) },
            { key: "delete", label: t("删除"), danger: true, run: () => setToDelete([item]) },
          ]} />
        </span>
      </div>
    );
  };

  return (
    <div class="lib-split lib-shares" data-mobile-view={current ? mobileShareView.value : "list"}>
      <aside id="lib-sidebar" class="lib-sh-side" data-nav-list>
        <div class="lib-sh-filters">
          <LibrarySearch label={t("搜索分享")} value={searchQuery} onChange={onQueryChange} />
          <div class="lib-sh-pills" role="tablist" aria-label={t("按权限筛选")}>
            {filterTabs.map((f) => (
              <button
                key={f.id}
                type="button"
                role="tab"
                class="lib-pill"
                aria-selected={vis === f.id}
                data-on={vis === f.id ? "true" : undefined}
                onClick={() => { shareVisFilter.value = f.id; }}
              >
                {f.label}
              </button>
            ))}
          </div>
          {selecting ? (
            <div class="lib-sh-subbar lib-sh-batch" role="group" aria-label={t("批量操作")}>
              <label class="lib-check" title={t("全选当前列表的 {0} 份分享", visible.length)}>
                <input type="checkbox" checked={allChecked} disabled={busy || !visible.length || visible.length > 200}
                  ref={el => { if (el) el.indeterminate = selected > 0 && !allChecked; }}
                  onChange={() => setSelection(allChecked ? [] : [...visible])} />
                {t("全选")}
              </label>
              <span aria-live="polite">{t("已选 {0} 项", selected)}</span>
              <button type="button" class="nx-btn sm" disabled={busy || !selected} onClick={() => void organize(archiveAction, selection)}>{archiveLabel}</button>
              <button type="button" class="nx-btn sm danger" disabled={busy || !selected} onClick={() => setToDelete(selection)}>{t("删除")}</button>
              <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => setSelection(null)}>{t("取消")}</button>
              {visible.length > 200 && <span role="status">{t("每次最多选择 200 份")}</span>}
            </div>
          ) : (
            <div class="lib-sh-subbar">
              <label class="lib-check">
                <input type="checkbox" checked={hideExp} onChange={e => { hideExpiredShares.value = e.currentTarget.checked; }} />
                <span>{t("隐藏已过期")}</span>
              </label>
              <button type="button" class="lib-pill" aria-pressed={archived} data-on={archived || undefined}
                data-share-archive="" disabled={busy} onClick={() => showList(!archived)}>
                {t("已归档")}
              </button>
              {dupGroups.length > 0 && (
                <button type="button" class="lib-pill lib-dup-pill" aria-pressed={grouped} title={t("按同来源重复筛选")}
                  data-dup-toggle="true" data-on={grouped || undefined}
                  onClick={() => { shareGroupMode.value = grouped ? "flat" : "duplicates"; }}>
                  {t("同来源 {0}", dupGroups.length)}
                </button>
              )}
              <div class="lib-sh-subbar-r">
                <button type="button" class="nx-btn sm" data-share-batch="" disabled={!visible.length || busy}
                  onClick={() => setSelection([])}>{t("批量")}</button>
                <button type="button" class="nx-icon-btn lib-sh-refresh" title={t("刷新")} aria-label={t("刷新")}
                  disabled={busy} onClick={() => void loadShares()}>
                  <Ic d={IC_REFRESH} size={14} />
                </button>
              </div>
            </div>
          )}
        </div>

        <div class="lib-sh-list">
          {sharesError.value && !all.length ? (
            <div class="nx-state" data-state="error">
              <div>{t("加载失败：{0}", sharesError.value)}</div>
              <button type="button" class="nx-btn sm" onClick={() => void loadShares()}>{t("重试")}</button>
            </div>
          ) : !sharesLoaded.value ? (
            <ListSkeleton rows={8} label={t("正在载入分享…")} />
          ) : !filtered.length ? (
            <div class="nx-state lib-sh-empty">
              {all.length === 0 ? (
                <span>{t("还没有已发布的分享页。角色通过 publish_share 生成的报告会自动出现在这里。")}</span>
              ) : (
                <>
                  <span>{archived && !hasFilters ? t("暂无已归档的分享") : t("没有符合条件的分享")}</span>
                  {archived && <button class="nx-btn sm ghost" type="button" onClick={() => showList(false)}>{t("返回当前分享")}</button>}
                  {hasFilters && (
                    <button
                      type="button"
                      class="nx-btn sm ghost"
                      onClick={() => {
                        shareVisFilter.value = "all";
                        hideExpiredShares.value = false;
                        onQueryChange("");
                      }}
                    >
                      {t("清空筛选")}
                    </button>
                  )}
                </>
              )}
            </div>
          ) : groupMode === "duplicates" ? (
            dupGroups.length ? (
              dupGroups.map((group) => {
                const collapsed = Boolean(collapsedGroups[group.key]);
                return (
                  <div key={group.key} class="lib-dup-group" data-dup-group={group.key}>
                    <div class="lib-dup-head">
                      <button
                        type="button"
                        class="lib-dup-head-toggle"
                        disabled={selecting}
                        aria-expanded={!collapsed}
                        onClick={() => setCollapsedGroups((prev) => ({ ...prev, [group.key]: !prev[group.key] }))}
                      >
                        <Ic d={IC_CHEVRON} size={11} cls={`lib-ic lib-chev${collapsed ? "" : " is-open"}`} />
                        <span class="lib-dup-head-lbl" title={group.label}>{group.label}</span>
                        <span class="lib-dup-head-cnt mono">{t("{0} 份", group.items.length)}</span>
                      </button>
                      <button
                        type="button"
                        class="nx-btn sm ghost lib-dup-clean-btn"
                        disabled={selecting || busy}
                        data-cleanup-group={group.key}
                        onClick={() => {
                          if (collapsed) setCollapsedGroups(prev => ({ ...prev, [group.key]: false }));
                          setCleanupGroup(group);
                        }}
                      >
                        {t("清理旧版")}
                      </button>
                    </div>
                    {!collapsed && (
                      <div class="lib-dup-items">
                        {group.items.map((item, idx) => renderShareRow(item, { isLatest: idx === 0 }))}
                      </div>
                    )}
                  </div>
                );
              })
            ) : (
              <div class="nx-state lib-sh-empty">
                <span>{t("没有同来源重复分享")}</span>
                <button type="button" class="nx-btn sm ghost" onClick={() => { shareGroupMode.value = "flat"; }}>
                  {t("全部平铺")}
                </button>
              </div>
            )
          ) : (
            filtered.map((item) => renderShareRow(item))
          )}
        </div>
      </aside>

      <DeleteShareDialog items={toDelete} busy={busy}
        onCancel={() => setToDelete(null)}
        onConfirm={() => { if (toDelete) void organize("delete", toDelete); }}
      />

      <section class="lib-sh-main">
        {current ? (
          <ShareDetail key={current.token} item={current} organizing={selecting || busy}
            dupGroup={selecting ? null : currentGroup ?? null}
            onOpenCleanup={setCleanupGroup}
            onDelete={() => setToDelete([current])}
          />
        ) : (
          <div class="lib-sh-empty">
            {!sharesLoaded.value ? t("正在载入分享…") : r.shareId ? t("找不到这份分享") : t("选择一条分享查看详情与预览")}
          </div>
        )}
      </section>

      <CleanupDuplicatesDialog group={cleanupGroup} busy={busy}
        onCancel={() => setCleanupGroup(null)}
        onConfirm={tokens => {
          if (cleanupGroup) void organize("delete", cleanupGroup.items.filter(x => tokens.includes(x.token)));
        }}
      />
    </div>
  );
}
