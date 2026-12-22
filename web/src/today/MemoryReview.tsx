// 今日只聚合仍在提醒的范围。打开、勾选、编辑、稍后都是本地操作，只有确认采纳/丢弃才提交候选。
import { signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { noteRoute } from "../notes/path.ts";
import { navigate } from "../router.ts";
import { daemonState } from "../state.ts";
import { formatTime } from "../time.ts";
import type { ActionView } from "../types.ts";
import { Card } from "./bits.tsx";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { memoryGroup, snoozeUntilTomorrowMin } from "./model.ts";
import { loadToday, setActionState } from "./store.ts";

const ENDPOINT = "/api/today/memory-review";
const PAGE = 5;
const scopes = { work: "工作", private: "个人" };
const kinds = { global: "全局", project: "项目", role: "角色" };
const types = new Map(Object.entries({
  person: "人物", commitment: "承诺", goal: "目标", decision: "决策", role_principle: "角色原则", preference: "偏好",
  operations: "部署与排障", pitfall: "已知陷阱", note: "笔记", fact: "事实",
}));
type Scope = keyof typeof scopes;
type Kind = keyof typeof kinds;
type ReviewItem = {
  id: string; scope: Scope | ""; kind: Kind; owner: string; type: string; text: string; evidence?: string;
  source: string; date?: string; suggested?: string; targets: { key: string; path: string; label: string; rollover?: { from: string; to: string; version: string } }[]; warning?: string;
};
type Snapshot = { ok: boolean; items: ReviewItem[]; warnings: string[] };
type Draft = { target?: string; text?: string };
type Operation = "accept" | "dismiss";
type Result = { id: string; ok: boolean; msg: string; path?: string; duplicate?: boolean };
type Receipt = { message: string; paths: string[] };
const groupKey = (x: Pick<ReviewItem, "scope" | "kind">) => (x.scope || "work") + "/" + x.kind;
const openNote = (path: string) => navigate(noteRoute(String(daemonState.value?.vaultRoot || ""), path));
const unique = (list: string[]) => [...new Set(list)];

// 警告可能来自任意范围，只给仍开放的分类显示候选文件入口，避免误跳到同类中最新的一篇。
function warningSources(warnings: string[], allowed: Set<string>) {
  const paths: string[] = [];
  let unreadable = false;
  for (const warning of warnings) {
    const match = /^((?:(work|private)\/)?(memory|projects\/[^/]+|roles\/[^/]+)\/_candidates\/[^/]+?\.md)\s/.exec(warning);
    if (!match) { unreadable = true; continue; }
    const kind = match[3] === "memory" ? "global" : match[3].startsWith("projects/") ? "project" : "role";
    if (allowed.has((match[2] || "work") + "/" + kind)) paths.push(match[1]);
  }
  return { paths: unique(paths), unreadable };
}

// 最后一条确认后，今日刷新会卸载整个卡片，回执由「需要你」保留到用户关闭。
const lastReceipt = signal<Receipt | null>(null);

function ReceiptLine({ value, close }: { value: Receipt; close: () => void }) {
  return <div class="nx-mem-receipt nx-td-detail" role="status">
    <div class="nx-mem-line">{value.message}<span class="nx-spacer" />
      <button type="button" class="nx-btn sm ghost" onClick={close}>{t("知道了")}</button>
    </div>
    {value.paths.map(path => <button type="button" key={path} class="nx-link" onClick={() => openNote(path)}>{t("查看正式笔记")} · {path}</button>)}
  </div>;
}

export function MemoryReceipt() {
  return lastReceipt.value && <ReceiptLine value={lastReceipt.value} close={() => { lastReceipt.value = null; }} />;
}

function prepare(item: ReviewItem, draft: Draft = {}) {
  const target = item.targets.find(x => x.key === (draft.target ?? item.suggested));
  // 正式全局笔记每条是一行，提交前按服务端同一规则规整空白。
  const text = draft.text?.replace(/\s+/g, " ").trim();
  const invalid = text !== undefined && (!text || Array.from(text).length > 1000);
  return { item, target, text, invalid, request: { id: item.id, target: target?.key, text, rollover: target?.rollover?.version } };
}
type Row = ReturnType<typeof prepare>;
type Submit = (op: Operation, rows: Row[]) => void;

function ReviewButtons({ rows, batch, submit, busy }: { rows: Row[]; batch?: boolean; submit: Submit; busy: boolean }) {
  const [ask, setAsk] = useState<Operation | null>(null);
  const n = rows.length;
  const disabled = rows.some(r => !r.target || r.invalid);
  if (ask) {
    const accept = ask === "accept";
    const rollover = rows.find(r => r.target?.rollover)?.target?.rollover;
    return <div class="nx-confirm" role="group">
      <span class="nx-confirm-q">{accept
        ? t("采纳 {0} 条到以下文件，并移除对应候选。", n)
        : t("删除这 {0} 条候选？不会改动正式记忆，无法撤销。", n)}</span>
      {accept && rollover && <span class="nx-mem-warn">{t("将建立 {0} 目标，{1} 的原目标会完整移到历史区。", rollover.to, rollover.from)}</span>}
      {accept && unique(rows.map(r => r.target!.path)).map(path => <span key={path} class="nx-mem-path">{path}</span>)}
      <button type="button" class={accept ? "nx-btn sm primary" : "nx-btn sm danger"} disabled={busy || (accept && disabled)}
        onClick={() => { setAsk(null); submit(ask, rows); }}>{t(accept ? "确认写入" : "确认丢弃")}</button>
      <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => setAsk(null)}>{t("取消")}</button>
    </div>;
  }
  return <>
    <button type="button" class="nx-btn sm" disabled={busy || disabled} onClick={() => setAsk("accept")}>{batch ? t("采纳所选（{0}）", n) : t("采纳")}</button>
    <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => setAsk("dismiss")}>{batch ? t("丢弃所选（{0}）", n) : t("丢弃")}</button>
  </>;
}

function Filters<K extends string>({ labels, current, counts, change }: {
  labels: Record<K, string>; current: K; counts: (key: K) => number; change: (key: K) => void;
}) {
  return <div class="nx-segctl">
    {(Object.keys(labels) as K[]).filter(k => counts(k)).map(k =>
      <button key={k} type="button" data-on={current === k ? "true" : undefined} aria-pressed={current === k}
        onClick={() => change(k)}>{t(labels[k])} {counts(k)}</button>)}
  </div>;
}

export function MemoryReview({ actions }: { actions: ActionView[] }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [scope, setScope] = useState<Scope>("work");
  const [kind, setKind] = useState<Kind>("global");
  const [page, setPage] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [picked, setPicked] = useState<string[]>([]);
  const [later, setLater] = useState<string[]>([]);
  const [failures, setFailures] = useState<Record<string, Result>>({});
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const locked = useRef(false);

  const active = actions.filter(a => a.state === "open" && memoryGroup(a.id));
  const allowed = new Set(active.map(a => groupKey(memoryGroup(a.id)!)));
  const stamp = active.map(a => a.id + ":" + a.updatedAt).sort().join(",");
  const reload = async () => {
    const request = ++seq.current;
    try {
      const data = await getJSON<Snapshot>(ENDPOINT);
      if (request !== seq.current) return;
      if (!data.ok || !Array.isArray(data.items)) throw new Error();
      setSnapshot(data);
      setError(false);
    } catch { if (request === seq.current) setError(true); }
  };
  useEffect(() => {
    if (stamp) void reload();
    return () => { seq.current++; };
  }, [stamp]);

  const live = (snapshot?.items || []).filter(item => allowed.has(groupKey(item)));
  const scopeCount = (key: Scope) => live.filter(x => (x.scope || "work") === key).length;
  const currentScope = scopeCount(scope) ? scope : live[0]?.scope || "work";
  const scoped = live.filter(x => (x.scope || "work") === currentScope);
  const kindCount = (key: Kind) => scoped.filter(x => x.kind === key).length;
  const currentKind = kindCount(kind) ? kind : scoped[0]?.kind || "global";
  const group = scoped.filter(x => x.kind === currentKind);
  const deferred = group.filter(x => later.includes(x.id));
  const pending = group.filter(x => !later.includes(x.id));
  const pages = Math.ceil(pending.length / PAGE);
  const index = Math.min(page, Math.max(0, pages - 1));
  const rows = pending.slice(index * PAGE, (index + 1) * PAGE).map(x => prepare(x, drafts[x.id]));
  const selected = rows.filter(r => picked.includes(r.item.id));
  const sharedTargets = selected[0]?.item.targets.filter(target =>
    selected.every(r => r.item.targets.some(other => other.key === target.key))) || [];
  const sharedKey = sharedTargets.find(target => selected.every(r => r.target?.key === target.key))?.key;
  const switchPage = (n: number) => { setPage(n); setPicked([]); };
  const edit = (id: string, change: Draft) => setDrafts(old => ({ ...old, [id]: { ...old[id], ...change } }));
  const assignTarget = (target: string) => setDrafts(old => {
    const next = { ...old };
    for (const { item } of selected) next[item.id] = { ...old[item.id], target };
    return next;
  });

  const remind = async (state: "snoozed" | "resolved") => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    try {
      const minutes = state === "snoozed" ? snoozeUntilTomorrowMin(formatTime(Date.now(), "time")) : undefined;
      await setActionState(active.map(a => a.id), state, minutes);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };

  const submit: Submit = async (op, chosen) => {
    if (locked.current) return;
    locked.current = true;
    seq.current++; // 正在途中的旧列表不能覆盖刚完成的处理结果。
    setBusy(true);
    try {
      const items = chosen.map(r => op === "dismiss" ? { id: r.item.id } : r.request);
      const res = await postResult<{ results: Result[]; msg: string }>(ENDPOINT, { op, items });
      seq.current++;
      const done: Result[] = [], failed: Record<string, Result> = {};
      for (const { id } of items) {
        const result = res.results?.find(x => x.id === id);
        if (result?.ok) done.push(result);
        else failed[id] = result || { id, ok: false, msg: res.ok ? t("未收到处理结果，请刷新核对。") : res.msg };
      }
      setFailures(failed);
      if (!done.length) return;
      const ids = new Set(done.map(x => x.id));
      const remaining = live.filter(x => !ids.has(x.id));
      setSnapshot(old => old && { ...old, items: old.items.filter(x => !ids.has(x.id)) });
      setPicked(prev => prev.filter(id => !ids.has(id)));
      const duplicates = done.filter(x => x.duplicate).length;
      const result = {
        message: [
          op === "dismiss" && t("已丢弃 {0} 条，正式记忆未改动", done.length),
          op === "accept" && done.length > duplicates && t("已采纳 {0} 条", done.length - duplicates),
          duplicates > 0 && t("已清理 {0} 条重复候选，未重复写入", duplicates),
          done.length < items.length && t("有 {0} 条未处理，请核对", items.length - done.length),
        ].filter(Boolean).join(" · "),
        paths: op === "accept" ? unique(done.flatMap(x => x.path ? [x.path] : [])) : [],
      };
      if (!remaining.length) {
        lastReceipt.value = result;
        setReceipt(null);
      } else {
        lastReceipt.value = null;
        setReceipt(result);
      }
      if (!group.some(x => !ids.has(x.id))) void loadToday({ quiet: true });
      await reload();
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  // 改动目标、正文或批选范围就需要重新确认，防止把已展开的确认按钮挪到另一组候选上。
  const buttons = (list: Row[], batch = false) => <ReviewButtons key={JSON.stringify(list.map(r => [r.request, r.target?.path, r.item.warning]))}
    rows={list} batch={batch} submit={submit} busy={busy || error} />;

  if (!active.length) return null;
  const counts = (Object.keys(kinds) as Kind[]).map(k => {
    const n = live.filter(x => x.kind === k).length;
    return n ? t(kinds[k]) + " " + n : "";
  }).filter(Boolean).join(" · ");
  const byScope = (Object.keys(scopes) as Scope[]).map(k => scopeCount(k) ? t(scopes[k]) + " " + scopeCount(k) : "").filter(Boolean).join(" · ");
  const warnings = warningSources(snapshot?.warnings || [], allowed);
  const fallback = error || !!warnings.paths.length || warnings.unreadable || (snapshot && !live.length);
  return <Card glyph="diamond" dataKind="memory-review"
    title={<div class="nx-mem-line">
      {snapshot ? t("记忆候选待审核（{0} 条）", live.length) : t("记忆候选待审核")}
      {expanded && <><span class="nx-spacer" /><button type="button" class="nx-btn sm ghost" onClick={() => setExpanded(false)}>{t("收起审核")}</button></>}
    </div>}
    why={[!expanded && byScope, !expanded && counts, t("查看不会写入。确认采纳后可打开正式笔记核对。")].filter(Boolean).join(" · ")}
    acts={!expanded && <>
      {!!live.length && <button type="button" class="nx-btn sm" disabled={busy} onClick={() => setExpanded(true)}>{t("展开审核")}</button>}
      <span class="nx-spacer" />
      <button type="button" class="nx-btn sm ghost" disabled={busy}
        onClick={() => remind("snoozed")}>{t("全部推迟到明天")}</button>
      <ConfirmButton key={stamp} cls="nx-btn sm ghost" disabled={busy} label={t("仅关闭提醒")}
        ask={t("关闭当前全部记忆提醒？候选保留，不会写入。有新候选时可再次提醒。")}
        onConfirm={() => remind("resolved")} />
    </>}>
    {!snapshot && !error && <div class="nx-td-detail">{t("正在读取候选…")}</div>}
    {fallback && <div class="nx-td-detail" role="status">
      {t(error ? "候选读取失败，请重试或打开来源查看。" : live.length ? "部分内容无法解析，请核对来源。" : "没有可审核的候选，请核对来源。")}
      <div class="nx-mem-line">
        <button type="button" class="nx-btn sm" disabled={busy} onClick={reload}>{t("重试")}</button>
        {(error || warnings.unreadable || !warnings.paths.length) && active.map(a => a.ref?.note || a.ref?.role_id ? <button type="button" key={a.id} class="nx-btn sm ghost"
          onClick={() => a.ref.note ? openNote(a.ref.note) : navigate({ tab: "work", item: "role:" + a.ref.role_id })}>{t("查看来源")} · {a.title}</button> : null)}
      </div>
      {!!warnings.paths.length && <details class="nx-mem-sources">
        <summary>{t("查看来源")} · {warnings.paths.length}</summary>
        {warnings.paths.map(path => <button type="button" key={path} class="nx-link" onClick={() => openNote(path)}>{path}</button>)}
      </details>}
    </div>}
    {receipt && <ReceiptLine value={{ ...receipt, message: receipt.message + " · " + t("剩余 {0} 条", live.length) }} close={() => setReceipt(null)} />}
    {expanded && !!live.length && <div class="nx-mem-panel">
      <div class="nx-mem-line">
        <Filters labels={scopes} counts={scopeCount} current={currentScope} change={k => { setScope(k); switchPage(0); }} />
        <Filters labels={kinds} counts={kindCount} current={currentKind} change={k => { setKind(k); switchPage(0); }} />
      </div>
      <div class="nx-mem-line">
        {!!rows.length && <label><input type="checkbox" class="nx-td-pick" checked={selected.length === rows.length}
          onChange={e => setPicked(e.currentTarget.checked ? rows.map(r => r.item.id) : [])} />{t("选中本页")}</label>}
        {selected.length > 1 && !!sharedTargets.length && <label>{t("批量指定位置")}
          <select value={sharedKey || ""} disabled={busy} onChange={e => assignTarget(e.currentTarget.value)}>
            <option value="" disabled>{t(selected.every(r => r.target) ? "按各条位置" : "请选择目标")}</option>
            {sharedTargets.map(x => <option key={x.key} value={x.key}>{t(x.label)}</option>)}
          </select>
        </label>}
        {!!selected.length && buttons(selected, true)}
        {!!deferred.length && <button type="button" class="nx-link" onClick={() => { setLater(later.filter(id => !deferred.some(x => x.id === id))); switchPage(0); }}>{t("显示稍后处理的 {0} 条", deferred.length)}</button>}
        {pages > 1 && <><span class="nx-spacer" />
          <button type="button" class="nx-btn sm ghost" disabled={!index} onClick={() => switchPage(index - 1)}>{t("上一页")}</button>
          <span>{index + 1} / {pages}</span>
          <button type="button" class="nx-btn sm ghost" disabled={index + 1 >= pages} onClick={() => switchPage(index + 1)}>{t("下一页")}</button>
        </>}
      </div>
      {rows.map(row => {
        const { item, target, invalid } = row;
        const { id } = item;
        const draft = drafts[id];
        const editing = draft?.text !== undefined;
        return <div key={id} class="nx-mem-item">
          <div class="nx-mem-line">
            <label><input type="checkbox" class="nx-td-pick" checked={picked.includes(id)}
              onChange={e => setPicked(e.currentTarget.checked ? [...picked, id] : picked.filter(x => x !== id))} />
              {[item.kind !== "global" && item.owner, types.has(item.type) ? t(types.get(item.type)!) : item.type, item.date].filter(Boolean).join(" · ")}
            </label>
          </div>
          {editing ? <>
            <textarea class="nx-td-draft-text" aria-label={t("编辑候选")} value={draft.text} disabled={busy}
              onInput={e => edit(id, { text: e.currentTarget.value })} />
            {invalid && <div role="alert" class="nx-td-err">{t("请输入 1 至 1000 个字符。")}</div>}
          </> : <div class="nx-mem-text">{item.text}</div>}
          <details>
            <summary>{t("原文与证据")}</summary>
            {editing && <div class="nx-td-evidence">{item.text}</div>}
            <div class="nx-td-evidence">{item.evidence || t("无原文证据")}</div>
            <button type="button" class="nx-link" onClick={() => openNote(item.source)}>{item.source}</button>
          </details>
          {item.warning && <div class="nx-mem-warn">{t(item.warning)}</div>}
          <div class="nx-mem-line">
            <label>{t("写入位置")}
              <select value={target?.key || ""} disabled={busy} onChange={e => edit(id, { target: e.currentTarget.value })}>
                <option value="">{t("请选择目标")}</option>
                {item.targets.map(x => <option key={x.key} value={x.key}>{t(x.label)}</option>)}
              </select>
            </label>
            {target && <span class="nx-mem-path">{target.path}</span>}
          </div>
          {failures[id] && <div class="nx-td-err" role="alert">
            {failures[id].msg}
            {failures[id].path && <button type="button" class="nx-link" onClick={() => openNote(failures[id].path!)}>{t("查看正式笔记")}</button>}
            <button type="button" class="nx-link" disabled={busy} onClick={reload}>{t("刷新")}</button>
          </div>}
          <div class="nx-mem-line">
            {buttons([row])}
            {item.kind === "global" && <button type="button" class="nx-btn sm ghost" disabled={busy}
              onClick={() => edit(id, { text: editing ? undefined : item.text })}>{t(editing ? "取消编辑" : "编辑后采纳")}</button>}
            <span class="nx-spacer" />
            <button type="button" class="nx-btn sm ghost" disabled={busy} title={t("本次暂时隐藏，保留候选与提醒")}
              onClick={() => { setLater([...later, id]); setPicked(picked.filter(x => x !== id)); }}>{t("稍后处理")}</button>
          </div>
        </div>;
      })}
    </div>}
  </Card>;
}
