// 设置 → 审批（W6，DESIGN.md §9.5–9.6；画板 docs/design/v3-workbench/Settings-Approvals.dc.html）：
// ① 四道人工门（AGENTS.md 红线 4：永远不能被记住、不受任何规则影响）；② 策略——config.approval 四个键，走控制面草稿 → 审阅 → 事务化重启；
// ③ 已记住的授权一张表：范围 · 命令模式 · 角色·项目 · 批于（在哪件事里批的，链到那件事）· 撤销；「导出旧规则并清空」只动 W6 之前
//    不知道来源的那些（legacyRules）；④ 最近已决定（审计尾巴）。撤销只影响之后的请求。
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { toast } from "../state/toast.ts";
import { ageText, formatTime } from "../time.ts";
import type { ApprovalRevokeManyResult, ApprovalRuleView, DecisionView } from "../types.ts";
import { legacyRules, outcomeText, ruleScopeKind } from "../work/decision-model.ts";
import { askConfirm } from "./Confirm.tsx";
import { auditTail } from "./run-model.ts";
import { Failed, Loading, Panel } from "./bits.tsx";
import { draft, fields, frozen, loadControl, loadErr, schema, setField, shownAt, snap } from "./control-store.ts";

const tr = (k: string, ...a: (string | number)[]) => t(k, ...a);

/** 四道人工门（AGENTS.md 红线 4）：文案照画板 */
const GATES: { n: number; title: string; desc: string }[] = [
  { n: 1, title: "evolve 上线", desc: "自我改动必须人工 promote 到生产" },
  { n: 2, title: "routine 草稿写入", desc: "日报 / 周报写进 vault 前要你审" },
  { n: 3, title: "记忆候选合并", desc: "_candidates/ 升为项目真相要你确认" },
  { n: 4, title: "预制草稿外发", desc: "飞书 / 邮件发送永远要你点" },
];
function Gates() {
  return (
    <section class="nx-set-gates-wrap" aria-labelledby="nx-set-gates-h">
      <h3 id="nx-set-gates-h" class="nx-set-h">
        <svg class="nx-set-h-ic" viewBox="0 0 20 20" aria-hidden="true"><rect x="4" y="9" width="12" height="8" rx="2" /><path d="M7 9V6.5a3 3 0 0 1 6 0V9" /></svg>
        {t("四道人工门")} <span class="nx-dim">{t("不会出现在「总是允许」里，也不受任何规则影响")}</span>
      </h3>
      <div class="nx-set-gates">
        {GATES.map((g) => <div key={g.n} class="nx-set-gate"><b>{g.n}</b><span><b>{t(g.title)}</b><br />{t(g.desc)}</span></div>)}
      </div>
    </section>
  );
}

/** 策略：四个配置键（config.approval，AGENTS.md 配置表）。和其它设置同一条路：改了进草稿 → 校验 → 底部「审阅并应用」→ 批准 → 事务化重启生效。
 *  高危只有两档：只许本任务 / 每次都问——没有比「本任务」更宽的高危档位（红线）。预审引擎固定使用 Codex。
 *  每行带 data-field（空格分隔的 pointer）：?field= 定位到这一行 */
const P = { defaultPermission: "/dispatch/defaults/permission", highRisk: "/approval/highRisk", precheck: "/approval/precheck/enabled", timeout: "/approval/precheck/timeoutSec", quick: "/approval/mobileQuickAllow", one: "/approval/oneAtATime" } as const;
const DEFAULT_PERM: [string, string][] = [["", "全部放行（默认）"], ["safe", "需要审批（safe）"]];
const HIGH_RISK: [string, string][] = [["session", "只许记到本任务"], ["always-ask", "每次都问"]];

function Switch({ pointer, label }: { pointer: string; label: string }) {
  const on = shownAt(pointer) === true;
  return <label class="nx-set-switch"><input type="checkbox" checked={on} disabled={frozen.value} aria-label={t(label)} data-ptr={pointer} onChange={(e) => setField(pointer, (e.currentTarget as HTMLInputElement).checked)} /><span>{on ? t("已开启") : t("已关闭")}</span></label>;
}
function Row({ title, desc, pointers, children }: { title: string; desc: string; pointers: string[]; children: ComponentChildren }) {
  const dirty = pointers.some((p) => draft.value.has(p));
  return (
    <div class="nx-set-policy-row" data-field={pointers.join(" ")} data-dirty={dirty ? "true" : undefined}>
      <div><b>{t(title)}{dirty && <em class="nx-set-policy-dirty"> · {t("待应用")}</em>}</b><span>{t(desc)}</span></div>
      <div class="nx-set-policy-ctl">{children}</div>
    </div>
  );
}
function Policy() {
  useEffect(() => { void loadControl(); }, []);
  const body = (() => {
    if (loadErr.value) return <Failed text={t(loadErr.value)} retry={() => void loadControl(true)} />;
    if (!schema.value || !snap.value) return <Loading text="正在读取设置…" />;
    if (!fields.value.some((f) => f.pointer === P.highRisk)) return <div class="nx-dim">{t("这个 daemon 还没有审批策略配置键，升级后再来改")}</div>;
    const hasDefaultPerm = fields.value.some((f) => f.pointer === P.defaultPermission);
    const dp = shownAt(P.defaultPermission) === "safe" ? "safe" : "";
    const hr = shownAt(P.highRisk) === "always-ask" ? "always-ask" : "session";
    const tv = shownAt(P.timeout), timeout = tv == null || tv === "" ? 45 : Number(tv);   // 草稿里填了 0 就显示 0（服务端会拒），不能被 || 换回 45
    return (
      <div class="nx-set-policy">
        {hasDefaultPerm && (
          <Row title="新会话默认权限" pointers={[P.defaultPermission]} desc="默认「全部放行」：新建任务、主助手与接管会话不再逐条弹窗审批；切到「需要审批（safe）」后，新会话才启用下方的策略与记住规则">
            <div class="nx-segctl" role="radiogroup" aria-label={t("新会话默认权限")}>
              {DEFAULT_PERM.map(([v, l]) => <button key={v || "bypass"} type="button" role="radio" aria-checked={dp === v} data-on={dp === v ? "true" : undefined} data-val={v} disabled={frozen.value} onClick={() => { if (dp !== v) setField(P.defaultPermission, v); }}>{t(l)}</button>)}
            </div>
          </Row>
        )}
        <Row title="高危命令" pointers={[P.highRisk]} desc="rm -rf、force-push、pkill、sudo、curl | sh 之类。「只许记到本任务」：你可以记住到这一件事，没有「2 小时」和「总是」；「每次都问」：连本任务也不能记，每次都来问你">
          <div class="nx-segctl" role="radiogroup" aria-label={t("高危命令")}>
            {HIGH_RISK.map(([v, l]) => <button key={v} type="button" role="radio" aria-checked={hr === v} data-on={hr === v ? "true" : undefined} data-val={v} disabled={frozen.value} onClick={() => { if (hr !== v) setField(P.highRisk, v); }}>{t(l)}</button>)}
          </div>
        </Row>
        <Row title="Codex 预审" pointers={[P.precheck, P.timeout]} desc="请求到你之前先让 Codex 判一次风险，结果写在坞的「为什么问你」里">
          <Switch pointer={P.precheck} label="Codex 预审" />
          {/* 超时也走同一份草稿（评审 L1）；1–600 整数秒的范围由服务端校验，错了底部条写「需要处理」。解析不了的输入在失焦/回车时退回当前值，编辑中途允许清空重输 */}
          <TimeoutInput timeout={Number(timeout)} disabled={frozen.value} onCommit={(n) => setField(P.timeout, n)} />
          <span class="nx-dim">{t("预审引擎固定为 Codex")}</span>
        </Row>
        <Row title="手机胶囊一键放行" pointers={[P.quick]} desc="开着时，手机工作列表底部的胶囊对策略判「问」且非高危的请求给「允许一次」；关掉后胶囊只给「看」，进卡片再批。高危永远只给「看」">
          <Switch pointer={P.quick} label="手机胶囊一键放行" />
        </Row>
        <Row title="一次只问一件" pointers={[P.one]} desc="开着时，同一件事同时只显示一个待处理请求，后面的排队；关掉后同一件事的请求一起列出。跨事的请求按等待时长排在「需要你」里">
          <Switch pointer={P.one} label="一次只问一件" />
        </Row>
      </div>
    );
  })();
  return <Panel title="策略" desc="改完点底部「审阅并应用」：批准后 Ownward 事务化重启，重启完才生效">{body}</Panel>;
}

function TimeoutInput({ timeout, disabled, onCommit }: { timeout: number; disabled: boolean; onCommit: (n: number) => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const timeoutRef = useRef(timeout);
  timeoutRef.current = timeout;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const prevTimeout = useRef(timeout);
  useEffect(() => {
    if (prevTimeout.current !== timeout) {
      prevTimeout.current = timeout;
      setEditing((cur) => (cur !== null && cur.trim() !== "" && Number(cur.trim()) === timeout ? cur : null));
    }
  }, [timeout]);
  const finish = (raw: string, el?: HTMLInputElement | null) => {
    const trimmed = raw.trim();
    const n = Number(trimmed);
    if (trimmed !== "" && Number.isFinite(n)) onCommitRef.current(n);
    else if (el) el.value = String(timeoutRef.current);
    setEditing(null);
  };
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const onNativeChange = () => finish(el.value, el);
    el.addEventListener("change", onNativeChange);
    return () => el.removeEventListener("change", onNativeChange);
  }, []);
  return (
    <label class="nx-set-policy-num">{t("超时（秒）")}
      <input
        ref={inputRef}
        class="nx-set-input"
        type="text"
        inputMode="numeric"
        data-ptr={P.timeout}
        disabled={disabled}
        value={editing ?? String(timeout)}
        spellcheck={false}
        onInput={(e) => {
          const raw = (e.currentTarget as HTMLInputElement).value;
          setEditing(raw);
          const trimmed = raw.trim();
          if (trimmed !== "" && trimmed !== "-" && !/\.$/.test(trimmed)) {
            const n = Number(trimmed);
            if (Number.isFinite(n)) onCommit(n);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.isComposing && editing !== null) finish(editing, e.currentTarget as HTMLInputElement);
        }}
        onBlur={(e) => {
          if (editing !== null) finish((e.currentTarget as HTMLInputElement).value, e.currentTarget as HTMLInputElement);
        }}
      />
    </label>
  );
}

/** 导出：浏览器下载一份 JSON（若宿主 App 注入了原生保存器则优先等待其完成；happy-dom / 旧浏览器退成 data: 链接） */
export function downloadJson(name: string, text: string): void | boolean | Promise<boolean> {
  const win = typeof window !== "undefined" ? (window as unknown as { __ownwardSaveExport?: (n: string, mime: string, body: string, isBase64: boolean) => Promise<boolean> }) : null;
  if (win && typeof win.__ownwardSaveExport === "function") {
    return win.__ownwardSaveExport(name, "application/json", text, false);
  }
  const a = document.createElement("a");
  let url = "";
  try { url = URL.createObjectURL(new Blob([text], { type: "application/json" })); } catch { url = `data:application/json;charset=utf-8,${encodeURIComponent(text)}`; }
  a.href = url; a.download = name; a.rel = "noopener";
  document.body.appendChild(a); a.click(); a.remove();
  if (url.startsWith("blob:")) setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* 已经回收 */ } }, 1000);
}

/** 测试里把下载桩掉 */
export const io = { download: downloadJson };

function TaskLink({ id, text }: { id: string; text?: string }) {
  return <a class="nx-set-rule-task" href={`?tab=work&item=${encodeURIComponent(id)}&view=chat`} title={id} onClick={(e) => { e.preventDefault(); navigate({ tab: "work", item: id, view: "chat" }); }}>{text || id}</a>;
}

function Rules() {
  const [rules, setRules] = useState<ApprovalRuleView[] | null | undefined>(undefined);
  const load = () => getJSON<ApprovalRuleView[]>("/api/approvals").then((r) => setRules(Array.isArray(r) ? r : []), () => setRules(null));
  useEffect(() => { void load(); }, []);
  const revokeMany = async (ids: string[]) => {
    const res = await postResult<ApprovalRevokeManyResult>("/api/approvals/revoke-many", { ids });
    toast(res.ok ? res.msg || t("已撤销 {0} 条", res.revoked) : res.msg, res.ok ? "info" : "bad");
    void load();
  };
  const all = rules || [], legacy = legacyRules(all);
  const exportAndClear = async () => {
    if (!legacy.length) return;
    const ok = await askConfirm({
      title: t("导出 {0} 条旧规则并清空？", legacy.length),
      body: <p>{t("这些是 W6 之前记的、不知道在哪件事里批的授权。先下载一份 JSON，再把它们从规则表里撤掉（整张表撤之前会备份到 data/）；之后的请求不再被它们放行，正在等的审批不受影响。")}</p>,
      ok: t("导出并清空"), danger: true,
    });
    if (!ok) return;
    const saved = await io.download(`approval-rules-legacy-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ exportedAt: new Date().toISOString(), rules: legacy }, null, 2));
    if (saved === false) {
      toast(t("导出文件未保存，已保留原规则"), "bad");
      return;
    }
    await revokeMany(legacy.map((r) => r.id));
  };
  const revokeAll = async () => {
    if (!all.length) return;
    if (!await askConfirm({ title: t("撤销全部 {0} 条授权？", all.length), body: <p>{t("之后的请求都会重新问你；整张表撤之前会备份到 data/。")}</p>, ok: t("全部撤销"), danger: true })) return;
    await revokeMany(all.map((r) => r.id));
  };
  const revoke = async (r: ApprovalRuleView) => {
    if (!await askConfirm({ title: t("撤销这条规则？"), body: <code class="mono">{r.pattern}</code>, ok: t("撤销"), danger: true })) return;
    const res = await postResult<{ msg?: string }>("/api/approvals/revoke", { id: r.id });
    toast(res.ok ? t("已撤销") : res.msg, res.ok ? "info" : "bad"); void load();
  };
  const actions = rules && rules.length > 0 ? (
    <>
      <span class="nx-dim mono" aria-label={t("共 {0} 条", rules.length)}>{rules.length}</span>
      {legacy.length > 0 && <button type="button" class="nx-btn sm" data-act="export-clear" onClick={() => void exportAndClear()}>{t("导出旧规则（{0} 条）并清空", legacy.length)}</button>}
      <button type="button" class="nx-btn sm ghost" data-act="revoke-all" onClick={() => void revokeAll()}>{t("全部撤销")}</button>
    </>
  ) : undefined;
  return (
    <Panel title="已记住的授权" desc="每条授权都记着它是在哪一件事里批的；撤销只影响之后的请求" actions={actions}>
      {rules === undefined ? <Loading /> : rules === null ? <Failed text={t("批准规则暂时无法载入")} retry={() => void load()} /> : !rules.length ? (
        <div class="nx-dim">{t("没有记住的授权；请求坞里点「本任务都允许」「2 小时」「总是允许」后会显示在这里")}</div>
      ) : (
        <div class="nx-set-table-wrap"><table class="nx-set-table nx-set-rules">
          <thead><tr><th>{t("范围")}</th><th>{t("命令模式")}</th><th>{t("角色 · 项目")}</th><th>{t("批于")}</th><th aria-label={t("操作")} /></tr></thead>
          <tbody>{rules.map((r) => {
            const kind = ruleScopeKind(r), o = r.origin, taskId = r.taskId || (r.scope === "session" ? r.sessionId : "");
            const who = o?.roleName || o?.project ? [o.roleName, o.project].filter(Boolean).join(" · ") : "";
            return (
              <tr key={r.id} data-legacy={r.taskId ? undefined : "true"}>
                <td><span class="nx-set-scope" data-scope={kind}>{t(kind === "session" ? "本任务" : kind === "window" ? "2 小时" : "总是")}</span></td>
                <td><code class="mono">{r.pattern}</code>{r.kind === "tool" && <span class="nx-dim"> {t("工具")}</span>}{(r.hits ?? 0) > 0 && <span class="nx-dim"> · {t("命中 {0} 次", r.hits ?? 0)}</span>}</td>
                <td class="nx-set-rule-who">{who || <span class="nx-dim">{r.taskId ? "—" : t("旧规则，不知道在哪件事里批的")}</span>}</td>
                <td class="nx-set-rule-at">
                  <span class="mono" title={formatTime(r.createdAt)}>{formatTime(r.createdAt, "short")}</span>
                  {kind === "window" && r.expiresAt && <span class="nx-dim"> · {t("还剩 {0} 分钟", Math.max(1, Math.round((Date.parse(r.expiresAt) - Date.now()) / 60000)))}</span>}
                  {taskId && <> · <TaskLink id={taskId} text={o?.title} /></>}
                </td>
                <td><button type="button" class="nx-btn sm ghost" onClick={() => void revoke(r)}>{t("撤销")}</button></td>
              </tr>
            );
          })}</tbody>
        </table></div>
      )}
    </Panel>
  );
}

function Audit() {
  const [list, setList] = useState<DecisionView[] | null | undefined>(undefined);
  const load = () => getJSON<DecisionView[]>("/api/decisions?state=decided").then((r) => setList(Array.isArray(r) ? auditTail(r) : []), () => setList(null));
  useEffect(() => { void load(); }, []);
  if (list === undefined) return <Loading />;
  if (list === null) return <Failed text={t("审计记录暂时无法载入")} retry={() => void load()} />;
  if (!list.length) return <div class="nx-dim">{t("还没有已决定的审批")}</div>;
  return (
    <div class="nx-set-table-wrap"><table class="nx-set-table nx-set-audit">
      <thead><tr><th>{t("时间")}</th><th>{t("什么")}</th><th>{t("谁答的")}</th><th>{t("结果")}</th><th>{t("任务")}</th></tr></thead>
      <tbody>{list.map((d) => {
        const o = outcomeText(d), at = d.outcome?.at || d.requestedAt;
        return (
          <tr key={d.id}>
            <td class="mono" title={formatTime(at)}>{ageText(at, Date.now(), tr)}</td>
            <td>{d.kind === "question" ? d.subject.question || d.subject.brief : d.subject.command || d.subject.brief}</td>
            <td>{t(o.by)}</td><td>{t(o.what)}</td>
            <td class="mono"><TaskLink id={d.taskId} /></td>
          </tr>
        );
      })}</tbody>
    </table></div>
  );
}

export function ApprovalsSection() {
  return <>
    <p class="nx-set-lead">{t("默认所有新会话与主助手均为「全部放行」，不再逐条弹窗审批；只在你明确切到「需要审批」时，下方的审批策略与已记住规则才会生效。单个会话可在输入框底栏或右侧「任务」面板随时切换。")}</p>
    <Gates />
    <Policy />
    <Rules />
    <Panel title="最近已决定" desc="最近 50 条：谁答的（策略 / 规则 / 你 / 超时）、答了什么"><Audit /></Panel>
  </>;
}
