// 角色列表页（item=roles）：分组（项目 Owner / 领域 / 跨项目）、含归档开关、搜索、项目候选待审汇总、
// 跨项目角色建议（采纳 / 忽略——人点了才建）、新建角色 / 新建领域角色（领域角色走 /api/roles/domain，scope 建了就定死）。
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { ListSkeleton } from "../skeleton.tsx";
import { navigate } from "../router.ts";
import { toast } from "../state/toast.ts";
import { DraftHead } from "../new/Draft.tsx";
import { api, fullError, fullRoles, loadFullRoles, loadProjects, loadSuggestions, scopes, setShowArchived, showArchived, suggestions } from "./data.ts";
import { roleKind } from "./model.ts";
import { pendingSummary, roleEngineIsDefault, roleEngineText, roleMeta, roleSections, scopeLabel } from "./page-model.ts";
import { RoleBadge } from "./ui.tsx";

import { NEW_ROLE_ITEM } from "./store.ts";
export { NEW_ROLE_ITEM };

function DomainForm({ onDone }: { onDone: () => void }) {
  const sc = scopes.value;
  const [name, setName] = useState(""), [scope, setScope] = useState(sc.list[0] || ""), [slug, setSlug] = useState(""), [desc, setDesc] = useState(""), [busy, setBusy] = useState(false), [err, setErr] = useState("");
  const submit = async () => {
    if (!name.trim()) { setErr(t("先写个名字")); return; }
    setBusy(true); setErr("");
    const r = await api.domain({ name: name.trim(), scope, slug: slug.trim() || undefined, description: desc.trim() || undefined });
    setBusy(false);
    if (!r.ok) { setErr(r.msg); return; }
    toast(r.msg || t("已建"));
    onDone();
    if (r.role?.id) navigate({ item: `role:${r.role.id}` });
  };
  return (
    <form class="nx-callout nx-rl-domain" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div><b>{t("新建领域角色")}</b> <span class="nx-dim">{t("管没有代码仓库的那类活（业务运营、设备运维…）")}</span></div>
      <input class="nx-search" value={name} maxLength={30} placeholder={t("名字，如：业务运营")} aria-label={t("名字")} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
      {sc.on && <select class="nx-select" value={scope} aria-label={t("归属 scope")} onChange={(e) => setScope((e.target as HTMLSelectElement).value)}>{sc.list.map((s) => <option key={s} value={s}>{t(scopeLabel(s) || "默认")}</option>)}</select>}
      <input class="nx-search mono" value={slug} maxLength={31} placeholder={t("英文短名（vault 文件夹名），如：biz-ops；留空自动起")} aria-label={t("英文短名")} onInput={(e) => setSlug((e.target as HTMLInputElement).value)} />
      <input class="nx-search" value={desc} maxLength={200} placeholder={t("这类活包括什么，如：周报整理、工单跟进、会议复盘")} aria-label={t("描述")} onInput={(e) => setDesc((e.target as HTMLInputElement).value)} />
      {err && <div class="nx-alert" data-kind="error" role="alert">{t("没建成：{0}", err)}</div>}
      <div class="nx-pane-acts">
        <button type="submit" class="nx-btn sm primary" disabled={busy}>{t(busy ? "建…" : "建")}</button>
        <button type="button" class="nx-btn sm ghost" onClick={onDone}>{t("取消")}</button>
      </div>
    </form>
  );
}

function Suggestions() {
  const list = suggestions.value;
  const [busy, setBusy] = useState("");
  if (!list.length) return null;
  const accept = async (key: string, dirs: string[]) => {
    setBusy(key);
    const r = await api.cross(dirs);
    setBusy("");
    toast(r.ok ? r.msg || t("已建角色") : t("没建成：{0}", r.msg), r.ok ? "info" : "bad");
    if (!r.ok) return;
    suggestions.value = suggestions.value.filter((x) => x.key !== key);
    if (r.role?.id) navigate({ item: `role:${r.role.id}` });
  };
  const dismiss = async (key: string) => {
    setBusy(key);
    const r = await api.dismissSuggestion(key);
    setBusy("");
    if (!r.ok) { toast(t("忽略失败：{0}", r.msg), "bad"); return; }
    suggestions.value = suggestions.value.filter((x) => x.key !== key);
  };
  return (
    <div class="nx-callout nx-rl-suggest">
      <b>{t("发现跨项目的工作")}</b>
      {list.map((s) => (
        <div key={s.key} class="nx-rl-suggest-item">
          <div>{s.labels.join(" + ")}</div>
          <div class="nx-dim">{t("{0} 次任务同时动了这几个项目，还没有角色同时管它们", s.count)}{s.scope ? ` · ${t(scopeLabel(s.scope))}` : ""}</div>
          <div class="nx-pane-acts">
            <button type="button" class="nx-btn sm" disabled={busy === s.key} onClick={() => void accept(s.key, s.dirs)}>{t("建「{0}」", s.name)}</button>
            <button type="button" class="nx-btn sm ghost" disabled={busy === s.key} onClick={() => void dismiss(s.key)}>{t("忽略")}</button>
          </div>
        </div>
      ))}
    </div>
  );
}

export function RoleList() {
  const [q, setQ] = useState(""), [domain, setDomain] = useState(false);
  useEffect(() => { void loadFullRoles(); void loadSuggestions(); void loadProjects(""); }, []);
  const list = fullRoles.value, err = fullError.value;
  const sections = list ? roleSections(list, q) : [];
  const pend = list ? pendingSummary(list) : { total: 0, roles: [] };
  return (
    <section class="nx-item nx-roles" aria-labelledby="nx-item-title">
      <DraftHead name={t("角色")} sub={t("自动按项目生成，带着记忆接活")} av={<RoleBadge icon="star" size={36} />} />
      <div class="nx-rl-bar">
        <input class="nx-search" type="search" value={q} placeholder={t("找角色：名字 / 项目")} aria-label={t("搜索角色")} onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
        <button type="button" class="nx-chip" data-on={showArchived.value ? "true" : undefined} aria-pressed={showArchived.value} onClick={() => setShowArchived(!showArchived.value)}>{t("含归档")}</button>
        <button type="button" class="nx-btn sm ghost" title={t("没有代码仓库的那类活（业务运营、设备运维…）由它接")} onClick={() => setDomain(!domain)}>{t("新建领域角色")}</button>
        <button type="button" class="nx-btn sm primary" onClick={() => navigate({ item: NEW_ROLE_ITEM })}>{t("新建角色")}</button>
      </div>
      <div class="nx-scroll"><div class="nx-rl-body">
        {domain && <DomainForm onDone={() => setDomain(false)} />}
        <Suggestions />
        {pend.total > 0 && (
          <div class="nx-callout">
            <b>{t("项目候选待审 {0} 条", pend.total)}</b>
            <div class="nx-chips">{pend.roles.map((r) => <button key={r.id} type="button" class="nx-chip" onClick={() => navigate({ item: `role:${r.id}` })}>{r.name || r.id} · {r.pendingCandidates}</button>)}</div>
          </div>
        )}
        {err && <div class="nx-state" data-state="error">{t("角色列表暂时无法载入：{0}", err)} <button type="button" class="nx-btn sm" onClick={() => void loadFullRoles()}>{t("重试")}</button></div>}
        {!list && !err && <ListSkeleton rows={8} variant="two" label={t("正在载入角色…")} />}
        {list && !list.length && <div class="nx-state">{t("还没有角色。往一个仓库派任务，就会自动生成它的项目 Owner；也可以手建一个「研发」攒跨项目的原则")}</div>}
        {list && list.length > 0 && !sections.length && <div class="nx-dim">{t("没有叫「{0}」的角色", q.trim())}</div>}
        {sections.map((s) => (
          <section key={s.key} class="nx-rl-sec" aria-label={t(s.label)}>
            <div class="nx-picker-sec">{t(s.label)}<span class="mono">{s.roles.length}</span><span class="nx-dim nx-rl-hint">{t(s.hint)}</span></div>
            {s.roles.map((r) => (
              <button key={`${r.scope || ""}/${r.id}`} type="button" class="nx-contact nx-rl-row" data-archived={r.status === "archived" ? "true" : undefined} onClick={() => navigate({ item: `role:${r.id}` })}>
                <RoleBadge icon={r.icon} color={r.color} size={34} />
                <span class="nx-contact-t">
                  <span class="nx-contact-n">{r.name || r.id}
                    <span class="nx-tag">{t(roleKind(r))}</span>
                    {r.status === "archived" && <span class="nx-tag">{t("已归档")}</span>}
                    {r.conflict && <span class="nx-tag" data-tone="bad">{t("冲突")}</span>}
                    {(r.pendingCandidates || 0) > 0 && <span class="nx-tag" data-tone="warn">{t("{0} 待审", r.pendingCandidates || 0)}</span>}
                    {r.parentMissing && <span class="nx-tag" data-tone="warn">{t("上级失联")}</span>}
                  </span>
                  <span class="nx-contact-s">{r.description || t("（没写描述）")}</span>
                  {r.conflict && <span class="nx-contact-s" data-warn="true">{r.conflictMsg || t("这个角色有歧义，接口一概拒绝操作")}</span>}
                  <span class="nx-contact-s mono">{r.id}{r.scope ? ` · ${t(scopeLabel(r.scope))}` : ""} · {t(roleMeta(r))}</span>
                  <span class="nx-contact-s mono">{roleEngineIsDefault(r) ? <span class="nx-dim">{t("默认引擎")}</span> : roleEngineText(r)}</span>
                </span>
              </button>
            ))}
          </section>
        ))}
      </div></div>
    </section>
  );
}
