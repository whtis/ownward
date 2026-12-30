// 输入框：Enter 发送 / Shift+Enter 换行 / 输入法组字期间不发送 / ↑ 翻本会话历史 / 输入 / 补全命令 / 粘贴或拖入图片。
// textarea 是非受控的（值不进 Preact 状态）：会话每 2s 轮询一次会重渲染，受控输入框会在组字时被重置，中文就没法打。
// 运行中照样能写——忙时服务端入队（规则 11），这里给「排队」语义和 ■ 中断；队列条按 queueId 撤回，绝不按下标。
// 只旁观（输入权不在 Ownward）时禁用并给「接管输入」。草稿按一件事的 id 存 localStorage。
// W6（DESIGN.md §6）：面 2 底 1px 边圆角 10，textarea 13.5；底栏 附件 · 模型芯片 · 权限芯片 · 右「上下文 40k · 4%」· 发送 ⏎；账号额度跟随当前会话或本次草稿。
// 这件事有待处理的请求（坞里有东西，work/Dock.tsx dockBusy）时输入框降级：禁用、占位「先处理上面的请求，再追问…」、透明度 .7。
// 发给谁：任务 / 线程 → 那个会话（/api/dev/send）；ask 卡 → 主助手（/api/assistant/send）；PR 卡没有输入框（list-model composeTarget）。
import type { ComponentChildren } from "preact";
import { signal } from "@preact/signals";
import type { MessageQuote } from "../conversation/reply.ts";
import { QuotePreview, useReplyDraft } from "./ReplyQuote.tsx";
import { BreakerNotice } from "./BreakerNotice.tsx";
import { refreshSession } from "../state/session.ts";
import type { BreakerIncident } from "../types.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { mutationId } from "../api.ts";
import { splitUserText } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { JUMP_EVENT } from "../shortcuts.ts";
import { daemonState } from "../state.ts";
import { toast } from "../state/toast.ts";
import type { DevMessages, WorkItem } from "../types.ts";
import { ENGINE_SHORT } from "../ActiveEnginePill.tsx";
import { hasUnansweredSessionAsk } from "../conversation/split.ts";
import { EngineTuplePicker, type EngineTuple } from "../EngineTuplePicker.tsx";
import { threadTierLabel } from "../new/codex-tier.ts";
import { CodexFastToggle } from "../new/CodexFastToggle.tsx";
import { codexFastSaving } from "../new/codex-fast.ts";
import { caps, modelDisplayName, refreshCatalog } from "../new/catalog.ts";
import { addUploads, clearUploads, isImageFile, kb, removeUpload, uploadsFor, type Upload } from "../new/uploads.ts";
import { control, interrupt, reconfigure, removeQueued, sendToAssistant, sendToSession } from "./actions.ts";
import { modeLabel } from "./decision-model.ts";
import { dockBusy } from "./Dock.tsx";
import { ApprovalModeSwitch } from "./gaps.tsx";
import { getDraft, historyList, historyPush, setDraft, slashMatches } from "./drafts.ts";
import { imageFits, prepareImage, type ComposerImage, type Said } from "./images.ts";
import type { ComposeTarget } from "./list-model.ts";
import { ComposerQuota, ctxInfo } from "./meters.tsx";
import { LazyHandoff } from "../new/relay-entry.tsx";
import { assistantName } from "../state/assistant-name.ts";

/** 屏幕上现在挂着的那个输入框（一次只有一个一件事在看）：汇报卡「追问」聚焦它、改动页「评论这一行」往里塞引用 */
let active: { el: HTMLTextAreaElement; key: string; grow: () => void } | null = null;
export function hasActiveComposer(): boolean { return active !== null; }
export function focusComposer() { active?.el.focus(); }
/** 把一段文字插到光标处（没有光标就追加），存草稿、聚焦。输入框禁用（坞里有东西 / 只旁观）时照样写进草稿，解禁就看见 */
export function insertIntoComposer(text: string) {
  const a = active; if (!a) return;
  const el = a.el, v = el.value, at = el.selectionStart ?? v.length, end = el.selectionEnd ?? at;
  const lead = at > 0 && v[at - 1] !== "\n" ? "\n" : "";
  el.value = v.slice(0, at) + lead + text + v.slice(end);
  setDraft(a.key, el.value); a.grow();
  const pos = at + lead.length + text.length;
  if (!el.disabled) { el.focus(); el.setSelectionRange(pos, pos); }
}

/** 能不能改模型 / 深度（同旧 web handoffState）：本轮在跑、有待处理、有排队、输入权不在这，都先别动 */
export function configBlocked(dev: DevMessages | null): string {
  if (!dev) return "会话尚未载入";
  if (dev.turn === "running") return "本轮运行中，请先等待结束或中断";
  if ((dev.pending || []).length) return "请先处理待答复或待批准事项";
  if ((dev.queued || []).length) return "请先发送或撤回排队消息";
  if ((dev.control ?? "ownward") !== "ownward") return "输入权不在 Ownward，请先接管输入";
  return "";
}

/** 发送失败时人已经离开那件事：图片没法进草稿存储（localStorage 放不下 base64），在内存里按草稿键存着，回到那件事时领回 */
const stranded = new Map<string, ComposerImage[]>();
/** 还没发出去的附件按「一件事」存内存：切事项 / 开右栏再回来还在（和草稿一样跟着那件事走）。base64 太大，不写 localStorage。
 *  总量有上限（按加入先后丢最早的），防止来回切几十次把大图一直攒着。 */
const pendingPics = new Map<string, ComposerImage[]>();
const MAX_PENDING_KEYS = 12, MAX_PENDING_BYTES = 24 * 1024 * 1024;
/** 附件缓存变了（异步准备完、人已经切走）：让还挂着的同一个输入框把它领回来 */
const picsRev = signal(0);
const picsBytes = (list: ComposerImage[]) => list.reduce((n, p) => n + (p.size || 0), 0);
function stashPics(key: string, pics: ComposerImage[]) {
  if (!key) return;
  pendingPics.delete(key);
  if (pics.length) pendingPics.set(key, pics);
  let bytes = 0;
  for (const list of pendingPics.values()) bytes += picsBytes(list);
  while (pendingPics.size > 1 && (pendingPics.size > MAX_PENDING_KEYS || bytes > MAX_PENDING_BYTES)) {
    const oldest = pendingPics.keys().next().value as string;
    bytes -= picsBytes(pendingPics.get(oldest) || []);
    pendingPics.delete(oldest);
  }
  picsRev.value++;
}
function takePics(key: string): ComposerImage[] { const v = pendingPics.get(key) || []; if (v.length) { pendingPics.delete(key); picsRev.value++; } return v; }
/** 每件事「上一次没发出去的那一条」：clientMutationId 和它发出去时的原文 + 图片签名绑在一起（评审 M2）。
 *  失败放回原文时保留 id，人原样再按一次 Enter 就复用它（服务端已经收到、只是回包丢了的那种，不会入队第二条）；改了字就是新的一条 */
const retryIds = new Map<string, { sig: string; cmid: string }>();
export const sendSig = (text: string, pics: ComposerImage[], uploadScope = "", files: readonly Upload[] = []) =>
  `${text}\u0000${pics.map((p) => `${p.media_type}:${p.data.length}:${p.data.slice(-24)}`).join("|")}\u0000${uploadScope}:${files.map((f) => `${f.name}:${f.bytes}`).join("|")}`;
function strand(key: string, pics: ComposerImage[]) { stranded.set(key, [...pics, ...(stranded.get(key) || [])]); }
function takeStranded(key: string): ComposerImage[] { const v = stranded.get(key) || []; stranded.delete(key); return v; }



/** onSend / placeholder（W2）：草稿态（＋ 新建选了对象、还没有会话）、主助手视图、随便问借这个输入框，发到哪由调用方定；
 *  返回 true = 发出去了（清草稿、记历史），false = 没发出去（原样放回）。不给就按 target 走原来的路。
 *  above：输入框上方的附加行（角色工作区的「当前上下文快捷切换」/ 已归档说明），跟着同一列宽走。 */
export type ComposerSend = (text: string, images: ComposerImage[], clientMutationId: string, engine?: EngineTuple, uploadScope?: string, quote?: MessageQuote) => Promise<boolean>;
export function Composer({ item, target, dev, onSend, placeholder: ph, busy, above, notices, breaker = dev?.breaker, onBreakerReset = refreshSession, defaultEngine, emptyEngineLabel, startPage }: {
  item: WorkItem; target: ComposeTarget; dev: DevMessages | null;
  onSend?: ComposerSend; placeholder?: string; busy?: boolean;
  above?: ComponentChildren; notices?: ComponentChildren; breaker?: BreakerIncident; onBreakerReset?: () => void;
  defaultEngine?: Partial<EngineTuple>; emptyEngineLabel?: string; startPage?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [images, setImages] = useState<ComposerImage[]>([]);
  const [menu, setMenu] = useState<{ name: string; desc: string }[]>([]), [menuSel, setMenuSel] = useState(0);
  const [pop, setPop] = useState<"" | "config" | "relay" | "draft" | "approval">(""), [sending, setSending] = useState(false), [savingEng, setSavingEng] = useState(false), [drag, setDrag] = useState(false);
  const chipRef = useRef<HTMLButtonElement>(null), approvalPopRef = useRef<HTMLSpanElement>(null);
  const hist = useRef({ i: -1, stash: "", mute: false });
  const draftKey = item.id;
  const reply = useReplyDraft(), draft = reply?.draft, quote = draft?.quote;
  const up = useMemo(() => uploadsFor(draftKey), [draftKey]);
  const uploads = up.files.value;
  const uploading = up.uploading.value;
  const [choice, setChoice] = useState<{ key: string; engine: EngineTuple } | null>(null);
  const engine = choice?.key === draftKey ? choice.engine : undefined;
  const histKey = target.kind === "session" ? `task:${target.sessionId}` : target.kind === "assistant" ? draftKey : "";
  const sessionId = target.kind === "session" ? target.sessionId : "";
  const running = dev?.turn === "running";
  const canInput = target.kind === "assistant" || (target.kind === "session" && (dev?.control ?? "ownward") === "ownward");
  const commands = target.kind === "session" ? (dev?.backend === "claude" ? dev?.commands || [] : []) : null;
  const agyPendingAsk = target.kind === "session" && !onSend && (dev?.backend || dev?.providerId) === "agy" && !running && !(dev?.pending || []).length && hasUnansweredSessionAsk(dev?.messages);

  const grow = () => { const el = ref.current; if (el) { el.style.height = "auto"; el.style.height = `${Math.min(el.scrollHeight, 220)}px`; } };
  const fileRef = useRef<HTMLInputElement>(null);
  // 登记成「现在挂着的输入框」（汇报卡追问 / 改动页评论要找它）；卸载就注销
  useLayoutEffect(() => { const el = ref.current; if (!el) return; active = { el, key: draftKey, grow }; return () => { if (active?.el === el) active = null; }; }, [draftKey]);
  // 现在挂着的是哪件事：send / 图片准备跨 await 回来时拿它比对（评审 H1）。卸载（换一件事就是新实例）记成空
  const liveKey = useRef(draftKey);
  liveKey.current = draftKey;
  const alive = useRef(true);
  useEffect(() => () => { liveKey.current = ""; alive.current = false; }, []);
  useEffect(() => { void refreshCatalog(); }, []);
  // 附件的所有权：picsRef 是「这一刻真正挂在这个输入框上的图」，同步改，别等下一次渲染。
  // 发送清空、删图、异步准备完成都先改它，卸载时只把「还没发出去」的那些留给这件事。
  const picsRef = useRef<ComposerImage[]>([]);
  const commit = (next: ComposerImage[]) => { picsRef.current = next; setImages(next); };
  const takePicsInto = (key: string) => {
    const pending = takePics(key);
    if (!pending.length) return;
    const cur = [...picsRef.current];
    for (const p of pending) {
      const bad = imageFits(cur, p.size);
      if (bad.length) { toast(t(...bad as [string, ...Array<string | number>]), "bad"); continue; }
      cur.push(p);
    }
    commit(cur);
  };
  // 父级在布局阶段就能把键盘焦点交给正文。先恢复非受控文本，避免首字覆盖原草稿。
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    el.value = getDraft(draftKey); grow();
  }, [draftKey]);
  // 换了一件事：领回待发和发送失败的附件，历史游标归位
  useEffect(() => {
    alive.current = true;
    if (!ref.current) return;
    commit([...takePics(draftKey), ...takeStranded(draftKey)]);
    setMenu([]); hist.current = { i: -1, stash: "", mute: false };
    // 卸载时把还没发出去的附件留给这件事：切走再回来还在（发送成功会先把 picsRef 清空）
    return () => { alive.current = false; stashPics(draftKey, picsRef.current); };
  }, [draftKey]);
  // 异步准备完、人已经切走又切回来：新输入框把缓存里的附件领回来（已经在手上的按内容去重）
  useEffect(() => { void picsRev.value; if (alive.current) takePicsInto(draftKey); }, [picsRev.value]);

  if (target.kind === "none") return null;

  const setVal = (v: string, mute: boolean) => { const el = ref.current; if (!el) return; el.value = v; hist.current.mute = mute; setDraft(draftKey, v); grow(); el.setSelectionRange(v.length, v.length); setMenu(mute ? [] : slashMatches(v, commands)); };
  /** 一张图准备完归谁：还在这一页就进输入框；已经切走就按「准备时的那件事」留进缓存，不跟着人跑到别的会话去。 */
  const ownImage = (key: string, image: ComposerImage, note?: Said) => {
    if (note?.length) toast(t(...note as [string, ...Array<string | number>]));
    if (alive.current && liveKey.current === key) {
      const cur = [...picsRef.current, ...takePics(key)];
      const bad = imageFits(cur, image.size);
      if (bad.length) { toast(t(...bad as [string, ...Array<string | number>]), "bad"); return; }
      commit([...cur, image]);
      return;
    }
    const pending = pendingPics.get(key) || [];
    const bad = imageFits(pending, image.size);
    if (bad.length) { toast(t(...bad as [string, ...Array<string | number>]), "bad"); return; }
    stashPics(key, [...pending, image]);
  };
  const addFiles = async (files: File[]) => {
    if (!files.length) return;
    const key = draftKey;
    const upTarget = up;
    const imgs = files.filter(isImageFile);
    const rest = files.filter((f) => !isImageFile(f));
    const imgTask = (async () => {
      for (const f of imgs) {
        const r = await prepareImage(f);
        if (!r.ok) { toast(t(...r.msg as [string, ...Array<string | number>]), "bad"); continue; }
        ownImage(key, r.image, r.note);
      }
    })();
    const fileTask = rest.length ? addUploads(upTarget, rest) : Promise.resolve();
    await Promise.all([imgTask, fileTask]);
  };

  const send = async () => {
    const el = ref.current; if (!el || sending || busy || breaker) return;
    if (codexTarget && codexFastSaving.value) { toast(t("正在保存 Fast 设置，请稍候")); return; }
    if (up.uploading.value > 0) { toast(t("文件还在上传，请稍候"), "bad"); return; }
    const snapshot = el.value, text = snapshot.trim();
    const curFiles = up.files.value;
    const uploadScope = curFiles.length && up.scope ? up.scope : undefined;
    if (quote && !text) { toast(t("请先写下回复"), "bad"); return; }
    if (quote && /^\/\S/.test(text)) { toast(t("发送命令前请取消引用"), "bad"); return; }
    if (quote && (!reply?.enabled || agyPendingAsk)) { toast(t("当前无法引用，请先处理请求或取消引用"), "bad"); return; }
    if (!text && !images.length && !uploadScope) return;
    if (docked) return;
    if (!canInput) { toast(t("输入权不在 Ownward，先点「接管输入」"), "bad"); return; }
    if (agyPendingAsk && images.length) {
      toast(t("当前有未回答的提问卡，Antigravity 暂不支持带图片回答；请先在上方卡片选择或用纯文字回复，再发送图片"), "bad");
      return;
    }
    const pics = images, key = draftKey, upTarget = up;
    const sig = sendSig(text, pics, uploadScope || "", curFiles) + (engine ? JSON.stringify(engine) : "") + (quote ? JSON.stringify(quote) : "");
    const prev = retryIds.get(key), cmid = prev && prev.sig === sig ? prev.cmid : mutationId();
    // 发送途中就登记：回包前人又原样发一遍（切走再切回来）也带同一个 id
    retryIds.set(key, { sig, cmid });
    // 先清再发：网慢时连按两下 Enter 不能发出两条；没发出去再原样放回（只在输入框还空着时放，发送途中又写的字不能被盖掉）。
    // 存着的草稿也先清：发送途中切走再切回来，不能又看见这句、再按一次 Enter 发第二遍
    el.value = ""; grow(); commit([]); setMenu([]); setSending(true); setDraft(key, "");
    if (draft) reply.clear();
    let ok = false;
    try {
      if (onSend) ok = await onSend(text, pics, cmid, engine, uploadScope, quote);
      else if (target.kind === "assistant") ok = (await sendToAssistant(text, cmid, pics, undefined, engine, uploadScope)).ok;
      else {
        const local = text.match(/^\/(model|effort)(?:\s+(\S+))?$/);
        if (local && !pics.length && !uploadScope) {
          if (!local[2]) {
            if (local[1] === "model") toast(t("当前模型：{0}", dev?.model || t("Provider 默认")));
            else toast(dev?.effort ? t("当前思考深度：{0}", dev.effort) : t("当前未指定思考深度"));
            el.value = snapshot; setDraft(key, snapshot); grow(); return;
          }
          ok = await reconfigure(target.sessionId, { [local[1]]: local[2] });
        } else {
          // 归档/已结束会话默认停在最后一条答复开头（atBottom=false）：发送前显式滚到底部，确保刚发出的话立即可见
          el.closest(".nx-item")?.querySelector("[data-follow]")?.dispatchEvent(new CustomEvent(JUMP_EVENT, { detail: "bottom" }));
          ok = (await sendToSession(target.sessionId, text, pics, cmid, uploadScope, quote)).ok;
        }
      }
    } finally { setSending(false); }
    if (ok) { if (uploadScope) clearUploads(upTarget); if (choice) setChoice((current) => current === choice ? null : current); if (retryIds.get(key)?.cmid === cmid) retryIds.delete(key); historyPush(histKey, text); hist.current = { i: -1, stash: "", mute: false }; return; }
    // 没发出去：原话只回到它自己那件事（评审 H1）。等回包的这段时间人可能已经切到别的事——这个输入框（或它的 DOM）
    // 已经属于另一件事，往里写就是把 A 的话塞进 B、再按 Enter 就发错会话。那时只写回 A 的草稿存储，图片暂存等 A 再打开时领回
    // 同一会话若已经重新挂载，文字和引文要一起恢复。新写的草稿或新选的引用优先。
    const current = active?.key === key ? active : null;
    if (!(current?.el.value || getDraft(key)) && !reply?.hasDraft()) {
      setDraft(key, snapshot);
      if (current) { current.el.value = snapshot; current.grow(); }
      if (draft) reply.restore(draft);
    }
    if (liveKey.current === key && ref.current === el) commit([...pics, ...picsRef.current]);
    else if (pics.length) strand(key, pics);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;   // 输入法组字中：Enter 是上屏，不是发送
    // 键盘选角色或引用消息后会聚焦草稿，长按 Enter 的重复事件不能把原有草稿发出去。
    if (e.key === "Enter" && e.repeat && !e.shiftKey && (quote || draftKey.startsWith("new:"))) { e.preventDefault(); return; }
    if (menu.length) {
      if (e.key === "ArrowDown") { e.preventDefault(); setMenuSel((menuSel + 1) % menu.length); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); setMenuSel((menuSel - 1 + menu.length) % menu.length); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); setVal(`/${menu[menuSel].name} `, false); setMenu([]); return; }
      if (e.key === "Escape") { e.preventDefault(); setMenu([]); return; }
    }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); return; }
    const el = ref.current!;
    if (el.selectionStart !== el.selectionEnd) return;
    // ↑/↓ 只在光标已经在首行 / 末行时接管，多行草稿里正常上下移动；没发出去的草稿存进 stash，↓ 翻回底还能拿回来
    const list = historyList(histKey), h = hist.current;
    if (e.key === "ArrowUp" && !el.value.slice(0, el.selectionStart).includes("\n")) {
      if (h.i >= list.length - 1) return;
      if (h.i < 0) h.stash = el.value;
      e.preventDefault(); setVal(list[++h.i], true);
    } else if (e.key === "ArrowDown" && h.i >= 0 && !el.value.slice(el.selectionEnd).includes("\n")) {
      e.preventDefault(); h.i--; setVal(h.i < 0 ? h.stash : list[h.i], true);
    }
  };

  const queued = dev?.queued || [];
  const blocked = configBlocked(dev);
  // 坞里有东西：先处理请求，再追问（输入框降级，草稿照存）
  const docked = target.kind === "session" && !onSend && dockBusy(sessionId);
  const usable = canInput && !docked;
  const placeholder = docked ? t("先处理上面的请求，再追问…") : ph ? ph : target.kind === "assistant" ? t("跟 {0} 补一句（它会派给合适的角色）", assistantName())
    : !canInput ? t("只旁观（输入权在其他端，点「接管输入」）")
    : running ? t("agent 正在工作…输入会排队，本轮结束自动发出")
    : agyPendingAsk ? t("打字回答上方问题（Antigravity 待答问题暂不支持附图，Enter 发送）")
    : t("追问，或输入 / 看命令（Enter 发送，Shift+Enter 换行，↑ 翻历史）");
  useEffect(() => {
    if (pop !== "approval") return;
    const onDown = (e: MouseEvent) => { if (!approvalPopRef.current?.contains(e.target as Node)) setPop(""); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPop(""); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [pop]);
  // 预览默认值只用于显示，发送时仍只传本人显式选择的 engine。
  const ae = engine || defaultEngine || daemonState.value?.assistantEngine || {};
  // 分叉在首条消息发送时取默认档位；session 输入也必须等这次保存完成。
  const codexTarget = (target.kind === "session" ? dev?.backend || dev?.providerId : ae.provider) === "codex";
  const quota = target.kind === "assistant" ? ae : target.kind === "session" && dev && !dev.quotaUnavailable && !dev.stale
    ? { provider: dev.providerId || dev.backend, model: dev.model } : null;
  const ctx = dev && target.kind === "session" ? ctxInfo(dev) : null;
  const approvalMode = dev && target.kind === "session" && (dev.backend || dev.providerId) !== "codex" ? (dev.approvalMode || (dev.fullAccess ? "all-access" : "ask")) : "";
  const mode = approvalMode ? modeLabel(approvalMode) : "";
  const sendButton = (
    <button type="button" class="nx-btn sm primary nx-send" aria-keyshortcuts="Enter"
      disabled={!usable || sending || busy || !!breaker || uploading > 0 || (codexTarget && codexFastSaving.value)} onClick={() => void send()}>
      {t(running ? "排队" : "发送")}
      <kbd>{startPage ? <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M17 4v5a3 3 0 0 1-3 3H3m5-5-5 5 5 5" /></svg> : "⏎"}</kbd>
    </button>
  );
  return (
    <div class="nx-composer" data-docked={docked ? "true" : undefined}>
      {above}
      {(breaker || notices) && <div class="nx-composer-notices">
        {breaker && <BreakerNotice key={breaker.incidentId} incident={breaker} refresh={onBreakerReset} />}
        {notices}
      </div>}
      {queued.length > 0 && (
        <div class="nx-queue" aria-label={t("排队中的消息")}>
          <span class="nx-dim">{t("排队中：")}</span>
          {queued.map((q, i) => {
            const p = splitUserText(q.text);
            const label = p.body.trim()
              ? p.body.trim().slice(0, 40)
              : p.files.length === 1
                ? p.files[0]!.name
                : p.files.length > 1
                  ? `${p.files[0]!.name} (+${p.files.length - 1})`
                  : "";
            const fileSuffix = p.body.trim() && p.files.length ? ` · ${p.files[0]!.name}${p.files.length > 1 ? ` (+${p.files.length - 1})` : ""}` : "";
            return (
              <span class="nx-queue-item" key={q.id || i}><span>{label}{fileSuffix}{q.images ? ` 🖼×${q.images}` : ""}</span>
                {/* 撤回按 q.id 走，绝不按下标——这里的队列是轮询快照，下标随时会错位（规则 11）。没带 id 的就不画 ✕：撤不了就别摆按钮 */}
                {q.id && <button type="button" title={t("撤回这条")} aria-label={t("撤回这条")} onClick={() => void removeQueued(sessionId, q.id!)}>✕</button>}</span>
            );
          })}
        </div>
      )}
      {target.kind === "session" && dev?.control === "observing" && (
        <div class="nx-resume">
          {dev.resume?.cmd ? <><span>{t("已释放输入权。在其他终端继续：")}</span><code class="mono">{dev.resume.cmd}</code>
            <button type="button" class="nx-btn sm ghost" onClick={() => { void navigator.clipboard?.writeText(dev.resume!.cmd).then(() => toast(t("恢复命令已复制")), () => toast(t("复制失败，请手动选择上面的命令"), "bad")); }}>{t("复制命令")}</button></>
            : <span>{t("已释放输入权；会话 ID 尚未就绪，稍后再试。")}</span>}
        </div>
      )}
      <div class="nx-composer-box" data-disabled={usable ? undefined : "true"} data-drag={drag ? "true" : undefined}
        onDragOver={(e) => { if (usable && e.dataTransfer?.types.includes("Files")) { e.preventDefault(); setDrag(true); } }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); if (!usable) return; void addFiles([...(e.dataTransfer?.files || [])]); }}>
        {draft && <QuotePreview {...draft} cancel={() => { reply.clear(); ref.current?.focus(); }} />}
        {menu.length > 0 && (
          <div class="nx-slash" role="listbox">
            {menu.map((c, i) => <button key={c.name} type="button" role="option" aria-selected={i === menuSel} data-on={i === menuSel ? "true" : undefined}
              onMouseDown={(e) => { e.preventDefault(); setVal(`/${c.name} `, false); setMenu([]); ref.current?.focus(); }}><span class="mono">/{c.name}</span>{c.desc && <span class="nx-dim">{t(c.desc)}</span>}</button>)}
          </div>
        )}
        {(images.length > 0 || uploads.length > 0 || uploading > 0) && (
          <div class="nx-thumbs">
            {images.map((im, i) => <span class="nx-thumb" key={`i${i}`} title={`${Math.round(im.size / 1024)}KB`}><img src={`data:${im.media_type};base64,${im.data}`} alt="" />
              <button type="button" aria-label={t("移除")} onClick={() => commit(picsRef.current.filter((_, j) => j !== i))}>✕</button></span>)}
            {uploads.map((f) => <span key={f.name} class="nx-chip nx-chip-x nx-file-chip" title={f.name}><span class="nx-file-name">{f.name}</span> <span class="nx-dim">{kb(f.bytes)}</span>
              <button type="button" aria-label={t("移除 {0}", f.name)} onClick={() => void removeUpload(up, f.name)}>✕</button></span>)}
            {uploading > 0 && <span class="nx-chip nx-dim">{t("正在上传 {0} 个文件…", uploading)}</span>}
          </div>
        )}
        <textarea ref={ref} rows={1} class="nx-input" placeholder={placeholder} disabled={!usable} aria-label={t("输入")}
          onInput={() => { const v = ref.current!.value; setDraft(draftKey, v); grow(); if (!hist.current.mute) hist.current.i = -1; hist.current.mute = false; setMenuSel(0); setMenu(slashMatches(v, commands)); }}
          onKeyDown={onKey} onBlur={() => setMenu([])}
          onPaste={(e) => {
            const files = [...(e.clipboardData?.items || [])].filter((it) => it.kind === "file").map((it) => it.getAsFile()).filter((f): f is File => !!f);
            if (!files.length) return;
            e.preventDefault(); void addFiles(files);
          }} />
        <div class="nx-composer-bar" data-target={target.kind}>
          <input ref={fileRef} type="file" multiple hidden aria-hidden="true" tabIndex={-1} onChange={(e) => { const inp = e.currentTarget; void addFiles([...(inp.files || [])]); inp.value = ""; }} />
          <button type="button" class="nx-btn sm ghost nx-attach" disabled={!usable} title={t("添加图片或文件（也可以粘贴或拖进来）")} aria-label={t("附件")} onClick={() => fileRef.current?.click()}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M13.5 6.5 8 12a2 2 0 0 0 3 3l6-6a4 4 0 0 0-6-6L5 9a6 6 0 0 0 8.5 8.5" /></svg>
          </button>
          {target.kind === "session" && dev && (() => {
            const p = dev.backend || dev.providerId || "claude";
            const c = caps.value;
            const mName = dev.model ? modelDisplayName(c, p, dev.model) : t("默认模型");
            const chipText = [ENGINE_SHORT[p] || p, mName, dev.effort].filter(Boolean).join(" · ");
            return <>
              <span class="nx-pop-anchor">
                <button ref={chipRef} type="button" class="nx-chip nx-eng-chip" disabled={!!blocked} title={t(blocked || "仅修改当前会话的模型与思考深度")} onClick={() => setPop(pop === "config" ? "" : "config")}>
                  <span>{chipText}</span>
                  {p === "codex" && dev.codexServiceTier === "priority" && (
                    c.codexFast?.[dev.model || ""] === true
                      ? <b class="nx-tier-badge" title={t("当前线程已选择 Fast")}>Fast</b>
                      : <span class="nx-dim" title={threadTierLabel(c, dev.model, dev.codexServiceTier)}>{c.codexFast?.[dev.model || ""] === false ? t("不支持 Fast") : t("已选 Fast")}</span>
                  )}
                  <span class="nx-eng-chev" aria-hidden="true">▾</span>
                </button>
                {pop === "config" && (
                  <EngineTuplePicker
                    mode="session"
                    codexServiceTier={dev.codexServiceTier}
                    anchor={chipRef.current}
                    ariaLabel={t("模型与思考深度")}
                    value={{ provider: p, model: dev.model || "", effort: dev.effort || "" }}
                    saving={savingEng}
                    onRelay={() => setPop("relay")}
                    onClose={() => setPop("")}
                    onApply={async (next: EngineTuple, opts?: { keepOpen?: boolean }) => {
                      const modelChanged = next.model && next.model !== (dev.model || "");
                      const effortChanged = next.effort && next.effort !== (dev.effort || "");
                      if (!modelChanged && !effortChanged) { if (!opts?.keepOpen) setPop(""); return; }
                      setSavingEng(true);
                      const ok = await reconfigure(sessionId, { ...(modelChanged ? { model: next.model } : {}), ...(effortChanged ? { effort: next.effort } : {}) });
                      setSavingEng(false);
                      if (ok && !opts?.keepOpen) setPop("");
                    }}
                  />
                )}
                {pop === "relay" && <LazyHandoff sessionId={sessionId} dev={dev} onClose={() => setPop("")} />}
              </span>
              {p === "codex" && <CodexFastToggle model={dev.model} disabled={sending} />}
              {mode && (
                <span class="nx-pop-anchor" ref={approvalPopRef}>
                  <button type="button" class="nx-chip" data-mode={approvalMode || undefined} aria-expanded={pop === "approval"} title={t("切换当前会话的审批档位")} onClick={() => setPop(pop === "approval" ? "" : "approval")}>
                    <span>{t(mode)}</span>
                    <span class="nx-eng-chev" aria-hidden="true">▾</span>
                  </button>
                  {pop === "approval" && (
                    <div class="nx-pop nx-pop-down nx-approval-pop" role="dialog" aria-label={t("当前会话审批档位")}>
                      <div class="nx-pop-h"><b>{t("当前会话审批")}</b><span class="nx-dim">{t("仅影响本会话")}</span></div>
                      <ApprovalModeSwitch dev={dev} sessionId={sessionId} compact onChanged={() => setPop("")} />
                    </div>
                  )}
                </span>
              )}
            </>;
          })()}
          {target.kind === "assistant" && (() => {
            const p = ae.provider || "";
            const c = caps.value;
            const mName = p && ae.model ? modelDisplayName(c, p, ae.model) : (ae.model || "");
            const label = p
              ? [ENGINE_SHORT[p] || p, mName, ae.effort].filter(Boolean).join(" · ")
              : (mName || emptyEngineLabel || t("跟随角色"));
            const hint = t("选择本次发送的模型与思考深度");
            return (
              <span class="nx-composer-models">
              <span class="nx-pop-anchor">
                <button ref={chipRef} type="button" class="nx-chip nx-eng-chip nx-etp-trigger" data-override={engine ? "true" : undefined}
                  disabled={sending} title={startPage ? label + "\n" + hint : hint} aria-label={startPage ? label : undefined}
                  aria-haspopup="dialog" aria-expanded={pop === "draft"} onClick={() => setPop(pop === "draft" ? "" : "draft")}>
                  {startPage ? <>
                    <span class="nx-start-model">{mName || ENGINE_SHORT[p] || p || label}</span>
                    {ae.effort && <span class="nx-start-effort">{ae.effort}</span>}
                  </> : <>
                    <span>{label}</span>
                    <span class="nx-eng-chev" aria-hidden="true">▾</span>
                  </>}
                </button>
                {pop === "draft" && (
                  <EngineTuplePicker
                    mode="draft"
                    anchor={chipRef.current}
                    ariaLabel={t("本次发送的引擎")}
                    value={{ provider: p, model: ae.model || "", effort: ae.effort || "" }}
                    onClose={() => setPop("")}
                    onApply={(next, opts) => {
                      setChoice(next.provider ? { key: draftKey, engine: next } : null);
                      if (!opts?.keepOpen) setPop("");
                    }}
                  />
                )}
              </span>
              {p === "codex" && <CodexFastToggle model={ae.model} disabled={sending} />}
              </span>
            );
          })()}
          {!startPage && <span class="nx-spacer" />}
          <span class={startPage ? "nx-start-actions" : "nx-composer-readings"}>
            {quota?.provider && <ComposerQuota key={quota.provider} startPage={startPage} session={target.kind === "session"} provider={quota.provider} model={quota.model} />}
            {ctx && <span class="nx-ctx mono" data-tone={ctx.tone || undefined} title={t(ctx.title)}>{t("上下文")} {ctx.text.replace(/^ctx\s*/, "")}</span>}
            {startPage && sendButton}
          </span>
          {!canInput && target.kind === "session" && <button type="button" class="nx-btn sm" onClick={() => void control(sessionId, "take")}>{t("接管输入")}</button>}
          {running && target.kind === "session" && <button type="button" class="nx-btn sm danger nx-stop" title={t("中断本轮（正在生成的这轮停下，会话不结束）")} aria-label={t("中断本轮")} onClick={() => void interrupt(sessionId)}>■</button>}
          {!startPage && sendButton}
        </div>
      </div>
    </div>
  );
}
