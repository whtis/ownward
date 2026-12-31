// 控制面字段编辑器：一个配置子对象 = 一组，组里的「启用」升为组头总开关（同旧 settingGroupHtml）。
// 改了只进草稿，底部条说清还差什么；「审阅并应用」打开 diff，高风险逐项勾，批准后事务化重启（ReviewDialog）。
// 每一行带 data-field=<pointer>：地址 ?tab=settings&item=<节>&field=<pointer> 按它滚到那一项并短暂高亮（SettingsPage useLocate）。
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { closeModalDialog, DialogCloseButton, openModalDialog, useBackdropClose } from "../dialog.tsx";
import { t } from "../i18n.ts";
import { navigate, route } from "../router.ts";
import { formatTime } from "../time.ts";
import { caps, refreshCatalog } from "../new/catalog.ts";
import { FORK_FIELD, TIER_FIELD, tierLabel } from "../new/codex-tier.ts";
import { forkSession, pendingFork } from "../new/relay-entry.tsx";
import { effectLabel, reloadStatus } from "./effects.ts";
import { Panel } from "./bits.tsx";
import { BLOCKS, placeOf } from "./placement.ts";
import type { SettingsSection } from "./sections.ts";
import { addChips, confirmationLabel, diffValue, fieldLabel, fieldsUnder, groupFields, groupLabel, isChipField, MULTI_OPTIONS, parseInput, pointerParts, SELECT_OPTIONS, shownValue, splitChips, toggleMulti, TZ_LIST, withoutPointer, type Field } from "./control-model.ts";
import {
  approveAndApply, bannerVisible, closeReview, discardDraft, draft, fields, footer, localIssues, frozen, loadControl, loadErr, openReview, operation, resetField, review,
  schema, setDraft, setField, shownAt, snap, toggleConfirmation, validation,
} from "./control-store.ts";
import { DurationInput, ListInput } from "./StructuredInputs.tsx";
import { codexSettingsModel, MCP_PROVIDERS, PROVIDER_LABELS, modelOptionsFor, visibleLlmField, type OptionItem, type SelectSpec } from "./model-options.ts";

function optionsFor(f: Field, currentValue: string): SelectSpec | null {
  const modelSpec = modelOptionsFor(f.pointer, currentValue, caps.value, shownAt, t);
  if (modelSpec) return modelSpec;
  if (f.pointer === "/llm/fallbackEngine") {
    const primary = shownAt("/llm/engine");
    return { options: [
      { value: "off", label: "关闭备用引擎" },
      ...MCP_PROVIDERS.map((id) => ({ value: id, label: PROVIDER_LABELS[id], raw: true, disabled: id === primary })),
    ] };
  }
  if (f.pointer === "/timezone") {
    return {
      options: [
        { value: "auto", label: "跟随系统默认" },
        ...TZ_LIST.map((z) => ({ value: z, label: z, raw: true })),
      ],
    };
  }
  if (f.pointer === "/gitHygiene/weekday") {
    const freq = String(shownAt("/gitHygiene/frequency") || "weekly");
    return {
      options: SELECT_OPTIONS.weekday!.map(([value, label]) => ({ value, label })),
      disabled: freq !== "weekly",
    };
  }
  const base = SELECT_OPTIONS[pointerParts(f.pointer).pop()!];
  return base ? { options: base.map(([value, label]) => ({ value, label })) } : null;
}

/** 输入解析不了的错（还没到服务端校验那一步）：只在本页记着，改对了就清 */
function setLocalIssue(pointer: string, msg: string) { localIssues.set(pointer, msg); setDraft(new Map(draft.value)); }
function put(pointer: string, value: unknown) { localIssues.delete(pointer); setField(pointer, value); }

function Control({ f, id }: { f: Field; id: string }) {
  const v = shownValue(f, draft.value, snap.value), off = frozen.value;
  if (f.type === "boolean") {
    return <label class="nx-set-switch"><input id={id} type="checkbox" checked={!!v} disabled={off} onChange={(e) => put(f.pointer, (e.currentTarget as HTMLInputElement).checked)} /><span>{v ? t("已开启") : t("已关闭")}</span></label>;
  }
  if (f.pointer === "/providers/agy/idleTtlMs" || f.pointer === "/assistant/consultTimeoutSec") {
    return <DurationInput id={id} milliseconds={f.pointer.endsWith("/idleTtlMs")} value={v} disabled={off} change={(value) => put(f.pointer, value)} />;
  }
  const isFallback = f.pointer === "/llm/fallbackEngine";
  const cur = isFallback && !v ? "off" : String(v ?? "");
  const spec = f.type !== "number" ? optionsFor(f, cur) : null;
  if (spec) {
    const allItems: OptionItem[] = [...spec.options, ...(spec.groups || []).flatMap((g) => g.items)];
    const known = allItems.some((o) => o.value === cur);
    const disabled = off || !!spec.disabled;
    const renderOpt = (o: OptionItem) => <option key={o.value} value={o.value} disabled={o.disabled}>{o.raw ? o.label : t(o.label)}</option>;
    const fallback = !known && cur !== ""
      ? (spec.unknownLabel ? spec.unknownLabel(cur) : { text: t("{0}（当前引擎不支持）", cur), raw: true })
      : null;
    return (<>
      <select id={id} class="nx-select" disabled={disabled} value={cur} onChange={(e) => put(f.pointer, (e.currentTarget as HTMLSelectElement).value)}>
        {!known && (cur === ""
          ? <option value="" disabled>{t(spec.emptyDisabledLabel || "未指定")}</option>
          : <option value={cur}>{fallback!.raw ? fallback!.text : t(fallback!.text)}</option>)}
        {spec.options.map(renderOpt)}
        {(spec.groups || []).map((g) => (
          <optgroup key={g.label} label={g.raw ? g.label : t(g.label)}>
            {g.items.map(renderOpt)}
          </optgroup>
        ))}
      </select>
      {isFallback && <small class="nx-set-help">{cur === shownAt("/llm/engine") ? t("与主引擎相同，无法切换。") : t("主引擎遇到可重试的错误时，才会尝试已安装的备用引擎。")}</small>}
    </>);
  }
  const multi = MULTI_OPTIONS[f.pointer];
  if (f.type === "array" && multi) {
    const list = Array.isArray(v) ? v : [];
    return (
      <div id={id} class="nx-set-multi" role="group" aria-labelledby={`${id}-l`}>
        {multi.map(([o, l]) => <label key={o} class="nx-set-switch"><input type="checkbox" checked={list.includes(o)} disabled={off} onChange={(e) => put(f.pointer, toggleMulti(f.pointer, list, o, (e.currentTarget as HTMLInputElement).checked))} /><span>{t(l)}</span></label>)}
      </div>
    );
  }
  if (isChipField(f, v)) return <ChipsInput f={f} id={id} value={(v as string[] | undefined) || []} />;
  if (f.type === "array" || f.type === "object") return <ListInput id={id} pointer={f.pointer} value={v} disabled={off || (!!f.metadata?.sensitive && draft.value.get(f.pointer)?.op === "remove")} change={(value) => put(f.pointer, value)} />;
  if (f.type === "number") return <NumberFieldInput f={f} id={id} value={v} disabled={off} />;
  return (
    <input id={id} class="nx-set-input" type="text" disabled={off} spellcheck={false} value={v === undefined || v === null ? "" : String(v)}
      onChange={(e) => { const r = parseInput("string", (e.currentTarget as HTMLInputElement).value); if (r.ok) put(f.pointer, r.value); else setLocalIssue(f.pointer, r.error); }} />
  );
}

function NumberFieldInput({ f, id, value, disabled }: { f: Field; id: string; value: unknown; disabled: boolean }) {
  const external = value === undefined || value === null ? "" : String(value);
  const [editing, setEditing] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const externalRef = useRef(external);
  externalRef.current = external;
  const pointerRef = useRef(f.pointer);
  pointerRef.current = f.pointer;
  const prevExternal = useRef(external);
  useEffect(() => {
    if (prevExternal.current !== external) {
      prevExternal.current = external;
      setEditing((cur) => (cur !== null && cur.trim() !== "" && String(Number(cur.trim())) === external ? cur : null));
    }
  }, [external]);
  const commit = (raw: string, el?: HTMLInputElement | null) => {
    const r = parseInput("number", raw);
    if (r.ok) put(pointerRef.current, r.value);
    else {
      setLocalIssue(pointerRef.current, r.error);
      if (el) el.value = externalRef.current;
    }
    setEditing(null);
  };
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const onNativeChange = () => commit(el.value, el);
    el.addEventListener("change", onNativeChange);
    return () => el.removeEventListener("change", onNativeChange);
  }, []);
  return (
    <input
      ref={inputRef}
      id={id}
      class="nx-set-input"
      type="text"
      inputMode="decimal"
      disabled={disabled}
      spellcheck={false}
      value={editing ?? external}
      onInput={(e) => {
        const raw = (e.currentTarget as HTMLInputElement).value;
        setEditing(raw);
        const trimmed = raw.trim();
        if (!trimmed || trimmed === "-" || trimmed === "." || trimmed === "-." || /\.$/.test(trimmed)) return;
        const r = parseInput("number", trimmed);
        if (r.ok) put(f.pointer, r.value);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.isComposing && editing !== null) commit(editing, e.currentTarget as HTMLInputElement);
      }}
      onBlur={(e) => {
        if (editing !== null) commit((e.currentTarget as HTMLInputElement).value, e.currentTarget as HTMLInputElement);
      }}
    />
  );
}
/** 字符串数组：芯片编辑器（W8-B3）。回车 / 失焦把输入框里的字加成一项，粘贴多行整段按行拆开；不按逗号拆（glob、带逗号的值是一项），不去重。
 *  × 删一个，输入框空着按退格删最后一个。输入框的可访问名就是字段标签（aria-labelledby），操作提示放 aria-describedby */
function ChipsInput({ f, id, value }: { f: Field; id: string; value: string[] }) {
  const [text, setText] = useState(""), off = frozen.value;
  const commit = (raw: string) => { const items = splitChips(raw); setText(""); if (items.length) put(f.pointer, addChips(value, items)); };
  return (
    <div class="nx-set-chipbox" data-disabled={off ? "true" : undefined} onClick={(e) => { if (e.target === e.currentTarget) (e.currentTarget.querySelector("input") as HTMLInputElement | null)?.focus(); }}>
      {value.map((x, i) => (
        <span key={`${i}:${x}`} class="nx-set-chip mono">{x}
          <button type="button" aria-label={t("删除 {0}", x)} disabled={off} onClick={() => put(f.pointer, value.filter((_, j) => j !== i))}>×</button>
        </span>
      ))}
      <input id={id} class="nx-set-chip-in" type="text" spellcheck={false} disabled={off} value={text} placeholder={value.length ? "" : t("回车添加一项")}
        aria-labelledby={`${id}-l`} aria-describedby={`${id}-h`}
        onInput={(e) => setText((e.currentTarget as HTMLInputElement).value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); commit(text); }
          else if (e.key === "Backspace" && !text && value.length) put(f.pointer, value.slice(0, -1));
        }}
        onPaste={(e) => { const p = e.clipboardData?.getData("text") || ""; if (/\n/.test(p)) { e.preventDefault(); commit(text + p); } }}
        onBlur={() => { if (text.trim()) commit(text); }} />
      <span id={`${id}-h`} class="nx-sr">{t("回车添加一项；粘贴多行按行拆成多项；输入框为空时退格删最后一项")}</span>
    </div>
  );
}
const fid = (p: string) => `nx-set-f-${p.replace(/[^A-Za-z0-9]/g, "_")}`;

function CodexHint({ pointer }: { pointer: string }) {
  const [busy, setBusy] = useState(false);
  if (pointer === FORK_FIELD) {
    const from = pendingFork.value;
    const ready = shownAt(FORK_FIELD) === true && !draft.value.has(FORK_FIELD);
    return <div class="nx-set-help">
      {t("从最后一轮完整对话创建分支，原会话继续运行。")}
      {from && <div>{t("新会话会沿用上下文，等你发消息后才开始。两个会话共用工作目录，修改同一文件时可能冲突。")}</div>}
      {from?.availableTier && <label class="nx-fork-tier">
        <input type="checkbox" disabled={busy} checked={!!from.tier}
          onChange={e => { pendingFork.value = { ...from, tier: e.currentTarget.checked ? from.availableTier : undefined }; }} />
        {t("本次分叉沿用 {0} 档位", tierLabel(from.availableTier))}
        <span class="nx-dim">{from.tier === "priority" ? t("Fast 可能增加用量") : t("未勾选时跟随分支首轮的默认设置")}</span>
      </label>}
      {from && <div class="nx-set-inline">
        <button type="button" class="nx-btn sm" disabled={busy}
          onClick={() => { pendingFork.value = null; navigate({ tab: "work", item: from.id, view: "chat", drawer: "task" }); }}>{t("返回原会话")}</button>
        {ready && <button type="button" class="nx-btn sm" disabled={busy}
          onClick={async () => { setBusy(true); try { await forkSession(from.id, from.tier); } finally { setBusy(false); } }}>
          {from.tier ? t("沿用 {0} 并分叉", tierLabel(from.tier)) : t("继续分叉")}</button>}
      </div>}
    </div>;
  }
  if (pointer !== TIER_FIELD) return null;
  const c = caps.value, model = codexSettingsModel(c, shownAt);
  const capability = c.codexFast?.[model];
  const setting = shownAt(TIER_FIELD);
  const selected = setting === "priority" || setting === "default" ? setting : c.codexTier?.cli;
  return <div class="nx-set-help" data-codex-tier={selected || "unknown"}>
    <b>{setting === "auto" ? t("跟随 CLI · {0}", tierLabel(selected)) : t("Ownward 默认 · {0}", tierLabel(selected))}</b>
    <div>{capability === true ? t("{0} 支持 Fast，可能增加用量。", model) : capability === false ? t("{0} 不支持 Fast。", model) : t("模型的 Fast 支持情况未知，请刷新目录。")}</div>
    {t("用于新会话和分叉首轮。续聊保留原档位。")}
  </div>;
}

function Badges({ f }: { f: Field }) {
  const source = snap.value?.provenance?.[f.pointer], effect = f.metadata?.effect;
  return <span class="nx-set-badges">
    <span>{source === "overlay" ? t("部署覆盖") : source === "override" ? t("本机覆盖") : t("沿用默认")}</span>
    {effect && <span>{effect === "restart" && !draft.value.has(f.pointer) ? reloadStatus(f.pointer) : effectLabel(effect)}</span>}
    {draft.value.has(f.pointer) && <b>{t("待应用")}</b>}
    <span class="mono nx-set-ptr">{f.pointer}</span>
  </span>;
}

function FieldActions({ f }: { f: Field }) {
  const dirty = draft.value.has(f.pointer) || localIssues.has(f.pointer), overlay = snap.value?.writeLayer === "overlay";
  const overridden = snap.value?.provenance?.[f.pointer] === (overlay ? "overlay" : "override");
  if (!dirty && (!overridden || f.pointer === "/approval/precheck/engine")) return null;
  return <span class="nx-set-field-acts">
    {dirty ? <button type="button" class="nx-btn sm ghost" onClick={() => { localIssues.delete(f.pointer); setDraft(withoutPointer(draft.value, f.pointer)); }}>{t("撤销")}</button>
      : <button type="button" class="nx-btn sm ghost" disabled={frozen.value} onClick={() => resetField(f.pointer)}>{overlay ? t("清除部署覆盖") : t("沿用默认值")}</button>}
  </span>;
}

function FieldRow({ f }: { f: Field }) {
  const dirty = draft.value.has(f.pointer);
  const issue = localIssues.get(f.pointer) || validation.value?.issues?.find((x) => x.path === f.pointer)?.message;
  return (
    <div class="nx-set-field" data-field={f.pointer} data-dirty={dirty ? "true" : undefined}>
      <div class="nx-set-field-l">
        {/* 人话标签在前；pointer 退成次级 mono，只在 hover / 键盘聚焦这一行时出现（W8-B3） */}
        <label id={`${fid(f.pointer)}-l`} for={fid(f.pointer)}>{fieldLabel(f.pointer, t)}{f.metadata?.risk && f.metadata.risk !== "low" && <span class="nx-set-risk" data-risk={f.metadata.risk}>{t("高风险")}</span>}</label>
        <Badges f={f} />
      </div>
      <div class="nx-set-field-r">
        <Control f={f} id={fid(f.pointer)} />
        <FieldActions f={f} />
        {(f.pointer === FORK_FIELD || f.pointer === TIER_FIELD) && <CodexHint pointer={f.pointer} />}
        {issue && <div class="nx-set-issue" role="alert">{t(issue)}</div>}
      </div>
    </div>
  );
}

function Group({ k, list }: { k: string; list: Field[] }) {
  const en = list.find((f) => pointerParts(f.pointer).pop() === "enabled");
  const rest = list.filter((f) => f !== en);
  if (!en && list.length === 1) return <div class="nx-set-group"><FieldRow f={list[0]!} /></div>;
  const on = en ? !!shownValue(en, draft.value, snap.value) : true;
  return (
    <section class="nx-set-group" data-enabled={on ? "true" : "false"}>
      <header class="nx-set-group-head" data-field={en?.pointer}>
        <div><b>{t(groupLabel(k))}</b>{en?.metadata?.risk === "high" && <span class="nx-set-risk">{t("高风险")}</span>}
          {en && <Badges f={en} />}</div>
        {en && <div class="nx-set-inline"><Control f={en} id={fid(en.pointer)} /><FieldActions f={en} /></div>}
      </header>
      {rest.map((f) => <FieldRow key={f.pointer} f={f} />)}
    </section>
  );
}

/** 一块里的可编辑字段：place = [节, 块]（placement.ts 归到这一块的）；或者 roots = 某几个顶层根下的全部；两个都不给 = 全部可编辑字段（搜索结果用 filter 收窄） */
export function ControlFields({ place, roots, filter, empty }: { place?: readonly [SettingsSection, string]; roots?: readonly string[]; filter?: (f: Field) => boolean; empty?: string }) {
  useEffect(() => { void loadControl(); void refreshCatalog(); }, []);
  // 路由定位后会清空 field，保留当前分节的目标直到离开。
  const pinned = useRef<string | null>(null);
  if (place?.[1] === "llm" && route.value.field?.startsWith("/llm/")) pinned.current = route.value.field;
  if (loadErr.value) return <div class="nx-state" data-state="error">{t(loadErr.value)} <button type="button" class="nx-btn sm" onClick={() => void loadControl(true)}>{t("重试")}</button></div>;
  if (!schema.value || !snap.value) return <div class="nx-state" data-state="loading">{t("正在读取设置…")}</div>;
  const base = place ? fields.value.filter((f) => { const at = f.metadata?.editable && placeOf(f.pointer); return !!at && at[0] === place[0] && at[1] === place[1]; })
    : roots ? fieldsUnder(fields.value, roots) : fields.value.filter((f) => f.metadata?.editable);
  const keepVisible = place?.[0] === "models" && place?.[1] === "llm"
    ? new Set<string>([
      ...draft.value.keys(),
      ...localIssues.keys(),
      ...(validation.value?.issues || []).map((x) => x.path),
      ...(pinned.current ? [pinned.current] : []),
    ])
    : null;
  const llmEngine = keepVisible ? String(shownAt("/llm/engine") || "claude") : "";
  const list = base.filter((f) => (!keepVisible || visibleLlmField(f.pointer, llmEngine, keepVisible)) && (!filter || filter(f)));
  if (!list.length) return <div class="nx-dim nx-set-pad">{t(empty || "这一类没有可在界面上改的字段")}</div>;
  return <div class="nx-set-groups">{groupFields(list).map(([k, xs]) => <Group key={k} k={k} list={xs} />)}</div>;
}

/** 功能节里的一行只读「用的模型：opus · 在「模型」里改」：模型只住「模型」一节（一个设置只住一处），点了跳过去定位高亮第一项。
 *  names = 每项的短名（多项时「实现 opus、评审 sonnet」）；空值 = 跟随默认 */
export function ModelRef({ pointers, names, what = "用的模型" }: { pointers: readonly string[]; names?: readonly string[]; what?: string }) {
  useEffect(() => { void loadControl(); }, []);
  if (!schema.value || !snap.value) return null;
  const val = (p: string) => {
    const v = shownAt(p);
    if (v !== undefined && v !== null && v !== "") return String(v);
    return /\/effort$/.test(p) ? t("未指定") : t("跟随默认");
  };
  const text = pointers.map((p, i) => (names?.[i] ? `${t(names[i]!)} ${val(p)}` : val(p))).join(" · ");
  return (
    <div class="nx-set-modelref" data-ref={pointers[0]}>
      <span>{t(what)}：<b class="mono">{text}</b></span>
      <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ tab: "settings", item: "models", field: pointers[0] })}>{t("在「模型」里改")}<span aria-hidden="true"> ›</span></button>
    </div>
  );
}

/** 整节照 placement.ts BLOCKS 画：普通块 = 一块面板（块头说明 + 模型只读行 + 自定义内容 + 字段），adv 块全部收进底部一个「高级」。
 *  slots 给 custom 块（语言、皮肤…）或普通块里字段上面的自定义内容（Worktree 清理、股票自选） */
export function Blocks({ sec, slots = {} }: { sec: SettingsSection; slots?: Record<string, ComponentChildren> }) {
  const all = Object.entries(BLOCKS[sec] || {});
  const one = ([b, m]: (typeof all)[number]) => (
    <Panel key={b} title={m.title} desc={m.desc}>
      {m.models && <ModelRef pointers={m.models} names={m.names} />}
      {slots[b]}
      {!m.custom && <ControlFields place={[sec, b]} />}
    </Panel>
  );
  const adv = all.filter(([, m]) => m.adv);
  return <>
    {all.filter(([, m]) => !m.adv).map(one)}
    {adv.length > 0 && <details class="nx-set-details"><summary>{t("高级（{0}）", adv.map(([, m]) => t(m.title)).join(" · "))}</summary><div class="nx-set-adv">{adv.map(one)}</div></details>}
  </>;
}

/** 底部条：草稿状态 + 全部放弃 + 审阅并应用。整页只放一个（SettingsPage 挂），所有分节的草稿合在一起提交 */
export function ApplyBar() {
  const s = footer.value;
  if (!draft.value.size && !localIssues.size && !(operation.value && bannerVisible(operation.value))) return null;
  return (
    <div class="nx-set-apply" data-tone={s.tone} role="status">
      <OpBanner />
      {(draft.value.size > 0 || localIssues.size > 0) && <div class="nx-set-apply-row">
        <span>{t(s.text)}</span><span class="nx-set-flex" />
        <button type="button" class="nx-btn sm ghost" onClick={discardDraft}>{t("全部放弃")}</button>
        <button type="button" class="nx-btn sm primary" disabled={!s.canReview} onClick={openReview}>{t("审阅并应用")}</button>
      </div>}
      <ReviewDialog />
    </div>
  );
}

function OpBanner() {
  const op = operation.value;
  if (!op || !bannerVisible(op)) return null;
  const bad = ["manual-repair", "restored"].includes(op.phase), done = op.phase === "committed";
  return (
    <div class="nx-set-op" data-state={bad ? "bad" : done ? "ok" : "busy"} role={bad ? "alert" : "status"}>
      <b>{t("设置事务")} · {op.phase}</b>
      <span>{op.error?.message ? op.error.message : op.errorCode || (done ? t("已生效 {0}", formatTime(op.updatedAt, "short")) : bad ? t("事务已结束，没有应用成功") : t("正在执行或恢复，请稍候（daemon 会重启，期间连不上是正常的）"))}</span>
      <code class="mono nx-dim">{op.id}</code>
    </div>
  );
}

function ReviewDialog() {
  const ref = useRef<HTMLDialogElement>(null), r = review.value, v = validation.value;
  const backdrop = useBackdropClose(ref, closeReview, !!r.busy);
  useEffect(() => {
    const d = ref.current; if (!d) return;
    if (r.open) openModalDialog(d);
    else closeModalDialog(d);
  }, [r.open]);
  useEffect(() => { const d = ref.current; return () => { if (d) closeModalDialog(d); }; }, []);
  const diff = v?.redactedDiff || [], need = v?.risk?.confirmations || [];
  const mayExecute = diff.some(d => /^\/providers\/[^/]+\/(enabled|command)$/.test(d.path) || d.path.endsWith("Bin"));
  const effects = v?.effects?.length ? v.effects : diff.map(d => fields.value.find(f => f.pointer === d.path)?.metadata?.effect ?? "hot");
  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      class="nx-dialog nx-set-review"
      {...backdrop}
      onCancel={(e) => { if (r.busy) e.preventDefault(); }}
      onClose={closeReview}
      aria-labelledby="nx-set-review-title"
    >
      {r.open && <>
        <div class="nx-dialog-head">
          <b id="nx-set-review-title">{t("审阅 {0} 项配置变更", diff.length)}</b>
          <DialogCloseButton disabled={!!r.busy} onClick={closeReview} />
        </div>
        <div class="nx-set-review-body">
          <div class="nx-set-diffs">
            {diff.map((d) => {
              const before = diffValue(d.before, t), after = diffValue(d.after, t);
              return (
                <div class="nx-set-diff" key={d.path} data-risk={d.risk}>
                  <div class="nx-set-diff-hd">
                    <div class="nx-set-diff-title">
                      <b>{fieldLabel(d.path, t)}</b>
                      {d.risk !== "low" && <span class="nx-set-risk" data-risk={d.risk}>{t("高风险")}</span>}
                    </div>
                    <code class="nx-set-diff-path">{d.path}</code>
                  </div>
                  <div class="nx-set-diff-v">
                    <code class="nx-set-diff-val nx-set-diff-old" data-empty={before.empty ? "true" : undefined}>{before.text}</code>
                    <span class="nx-set-diff-arrow" aria-hidden="true">→</span>
                    <code class="nx-set-diff-val nx-set-diff-new" data-empty={after.empty ? "true" : undefined}>{after.text}</code>
                  </div>
                </div>
              );
            })}
          </div>
          {need.length > 0 && <div class="nx-set-confirms">{need.map((c) => (
            <label key={c}><input type="checkbox" checked={r.checked.includes(c)} disabled={!!r.busy} onChange={(e) => toggleConfirmation(c, (e.currentTarget as HTMLInputElement).checked)} /><span>{t("我理解并确认：{0}", confirmationLabel(c, t))}</span></label>
          ))}</div>}
        </div>
        <div class="nx-set-review-meta">
          <p class="nx-set-review-note">
            {snap.value?.writeLayer === "overlay" ? t("写入部署覆盖层") : t("写入本机配置")}
            {" · "}{[...new Set(effects)].map(effectLabel).join(" · ")}
            {mayExecute && <><br />{t("保存后，模型探测或后台任务可能立即运行新命令。会话引擎需重载后才使用新启动配置。")}</>}
            {v?.restartRequired && <> · {t("保存不会中断任务。请在空闲时配对重载服务。")}</>}
          </p>
          {r.error && <div class="nx-set-issue" role="alert">{r.error}</div>}
        </div>
        <div class="nx-dialog-foot nx-set-confirm-acts">
          <button type="button" class="nx-btn ghost" disabled={!!r.busy} onClick={closeReview}>{t("取消")}</button>
          <button type="button" class="nx-btn primary" disabled={!!r.busy || frozen.value} onClick={() => void approveAndApply()}>
            {r.busy ? t("正在保存…") : t("保存配置")}
          </button>
        </div>
      </>}
    </dialog>
  );
}
