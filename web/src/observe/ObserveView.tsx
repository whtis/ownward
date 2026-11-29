// 旁观外部会话（地址 item=cc:<id>）：Ownward 之外开的 Claude Code / Codex 会话，只读。
// 增量读 /api/cc/session?id=&after=<offset>（observe/cc.ts mergeCc，移植 pollCcObserve）：在写入时 2s 一轮，否则 10s；
// 头部「接管到引擎」→ 先 /api/cc/adopt-capability 签一次性凭证，再 /api/cc/adopt —— 接管后它就是一个 Ownward 任务，可以续聊。
import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, postResult, type ApiError } from "../api.ts";
import { foldToolRuns } from "../conversation/fold.ts";
import { t } from "../i18n.ts";
import { navigate, route } from "../router.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import { formatTime } from "../time.ts";
import type { CcRead } from "../types.ts";
import { Md, MsgImages } from "../work/bits.tsx";
import { roleColor } from "../work/list-model.ts";
import { RoleAv } from "../roles/bits.tsx";
import { DraftHead } from "../new/Draft.tsx";
import { JumpLatest, useFollow } from "../work/follow.tsx";
import { CC_EMPTY, mergeCc, type CcAcc } from "./cc.ts";
import { ccSessions, refreshCcSessions, useCcSessions } from "./store.ts";

type M = CcRead["messages"][number];
function Msg({ m }: { m: M }) {
  if (m.role === "user") return <div class="nx-msg" data-role="user"><div class="nx-msg-who">{t("我")} <span class="mono">{m.ts ? formatTime(m.ts, "short") : ""}</span></div><div class="nx-msg-text">{m.text}</div></div>;
  if (m.role === "tool") return m.name === "image" ? <MsgImages urls={m.images} /> : <div class="nx-cc-tool mono" title={m.text}>{m.name ? <b>{m.name}</b> : null} {String(m.text || "").slice(0, 200)}</div>;
  if (m.role === "system") return <div class="nx-alert" data-kind={m.name === "error" ? "error" : "warning"}>{m.text}</div>;
  return <div class="nx-msg" data-role="assistant"><div class="nx-msg-who">agent <span class="mono">{m.ts ? formatTime(m.ts, "short") : ""}</span></div><Md text={m.text} class="nx-doc" /><MsgImages urls={m.images} /></div>;
}

export function ObserveView({ itemId }: { itemId: string }) {
  const id = itemId.slice(3);
  const [acc, setAcc] = useState<CcAcc>(CC_EMPTY), [err, setErr] = useState(""), [adopting, setAdopting] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const accRef = useRef(acc);
  const meta = ccSessions.value?.find((x) => x.id === id);
  useCcSessions();
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout> | undefined;
    accRef.current = CC_EMPTY; setAcc(CC_EMPTY); setErr(""); setLoaded(false);
    const poll = async () => {
      const { offset: sent, revision = "" } = accRef.current;
      try {
        const r = await getJSON<CcRead & { ok?: boolean; msg?: string }>(`/api/cc/session?id=${encodeURIComponent(id)}&after=${sent}&revision=${encodeURIComponent(revision)}`);
        if (!live) return;
        if (!Array.isArray(r?.messages)) throw new Error(r?.msg || t("会话读取失败"));
        const m = mergeCc(accRef.current, sent, r);
        accRef.current = m.acc;
        if (m.grew) setAcc(m.acc);
        setLoaded(true);
        setErr("");
      } catch (e) { if (live) setErr((e as ApiError).message || String(e)); }
      if (live) timer = setTimeout(poll, (ccSessions.value || []).find((x) => x.id === id)?.active ? 2_000 : 10_000);
    };
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, [id]);
  const follow = useFollow(acc, id);

  const adopt = async () => {
    setAdopting(true);
    try {
      const cap = await postResult<{ adoptToken?: string; msg?: string }>("/api/cc/adopt-capability", { id });
      if (!cap.ok || !cap.adoptToken) { toast(t(cap.ok ? "无法签发接管凭证" : cap.msg || "无法签发接管凭证"), "bad"); return; }
      const r = await postResult<{ msg?: string; task?: { id: string } }>("/api/cc/adopt", { id, adoptToken: cap.adoptToken });
      if (!r.ok || !r.task?.id) { toast(t(r.msg && !r.ok ? r.msg : "接管失败"), "bad"); return; }
      toast(t(r.msg || "已接管"), "info");
      if ((route.value.tab === "work" && route.value.item === itemId) || route.value.tab === "sources") {
        navigate({ tab: "work", item: r.task.id, view: "chat", turn: null });
      }
      void refreshWork();
    } finally { setAdopting(false); void refreshCcSessions(true); }
  };
  const harvest = async () => { const r = await postResult<{ msg?: string }>("/api/cc/harvest", { id }); toast(t(r.msg || (r.ok ? "已落盘" : "收割失败")), r.ok ? "info" : "bad"); };
  const kind = meta?.kind === "codex" || id.startsWith("cdx:") ? "codex"
    : meta?.kind === "agy" || id.startsWith("agy:") ? "agy"
    : "claude";
  const folded = foldToolRuns(acc.msgs);
  return (
    <section class="nx-item nx-observe" aria-labelledby="nx-item-title">
      <DraftHead name={meta?.title || meta?.project || t("旁观会话")} sub={`${meta?.project || ""}${meta?.project ? " · " : ""}${kind} · ${t(meta?.active ? "正在写入" : "只读旁观")}`}
        av={<RoleAv name={meta?.project || "?"} color={roleColor(undefined, meta?.project)} size={36} />} />
      <div class="nx-status" data-tone={meta?.active ? "run" : "done"}>
        <span class="nx-status-text">{t("Ownward 之外开的会话：这里只看不写。要在这里接着聊，先接管到引擎（接管后变成一个 Ownward 任务）。")}</span>
        <span class="nx-status-acts">
          <button type="button" class="nx-btn sm" disabled={adopting} onClick={() => void adopt()}>{t(adopting ? "正在接管…" : "接管到引擎")}</button>
          {kind === "claude" && <button type="button" class="nx-btn sm ghost" onClick={() => void harvest()}>{t("收割成日志")}</button>}
        </span>
      </div>
      <div class="nx-chat nx-main" ref={follow.ref} onScroll={follow.onScroll} data-follow="">
        <div class="nx-chat-col nx-main-col">
          {acc.truncated && <div class="nx-divider"><span>{t("长会话已截断前文")}</span></div>}
          {err && <div class={acc.msgs.length ? "nx-stale" : "nx-state"} data-state="error">{t("会话读取失败：{0}", err)}</div>}
          {!err && !acc.msgs.length && <div class="nx-state" data-state={loaded ? undefined : "loading"}>{t(loaded ? "这个会话还没有可显示的消息" : "正在载入…")}</div>}
          {folded.map((f) => f.msgs
            ? <details key={f.index} class="nx-cc-run"><summary class="nx-dim">{t("{0} 次工具调用", f.msgs.length)}</summary>{f.msgs.map((m, k) => <Msg key={k} m={m as M} />)}</details>
            : <Msg key={f.index} m={f.msg as M} />)}
        </div>
        <JumpLatest f={follow} />
      </div>
    </section>
  );
}
