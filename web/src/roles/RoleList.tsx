// 角色列表页（item=roles）：居中发丝线面板布局（对齐插件中心），含分组筛选、搜索、含归档开关、
// 项目候选待审暖色摘要、跨项目角色建议（采纳 / 忽略——人点了才建）、新建角色 / 新建领域角色。
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { ListSkeleton } from "../skeleton.tsx";
import { navigate } from "../router.ts";
import { toast } from "../state/toast.ts";
import { BackButton } from "../work/BackButton.tsx";
import { api, fullError, fullRoles, loadFullRoles, loadProjects, loadSuggestions, scopes, setShowArchived, showArchived, suggestions } from "./data.ts";
import { roleKind, type RoleGroupKey } from "./model.ts";
import { isAutoRoleDesc, pendingSummary, roleEngineIsDefault, roleEngineText, roleMeta, roleSections, scopeLabel } from "./page-model.ts";
import { RoleBadge } from "./ui.tsx";

import { NEW_ROLE_ITEM } from "./store.ts";
export { NEW_ROLE_ITEM };

const GROUP_SHORT: Record<RoleGroupKey, string> = {
  owner: "项目 Owner",
  domain: "领域",
  cross: "跨项目",
};

function DomainForm({ onDone }: { onDone: () => void }) {
  const sc = scopes.value;
  const [name, setName] = useState(""), [scope, setScope] = useState(sc.list[0] || ""), [slug, setSlug] = useState(""), [desc, setDesc] = useState(""), [busy, setBusy] = useState(false), [err, setErr] = useState("");
  useEffect(() => {
    if (sc.on && (!scope || !sc.list.includes(scope)) && sc.list[0]) setScope(sc.list[0]);
  }, [sc.on, sc.list.join(","), scope]);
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
    <form class="nx-rl-panel-card nx-rl-domain" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div class="nx-rl-card-head">
        <div>
          <strong>{t("新建领域角色")}</strong>
          <p class="nx-dim">{t("管没有代码仓库的那类活（业务运营、设备运维…）")}</p>
        </div>
        <button type="button" class="nx-icon-btn" aria-label={t("取消")} onClick={onDone}>×</button>
      </div>
      <div class="nx-rl-domain-grid">
        <label class="nx-rl-field">
          <span>{t("名称")}</span>
          <input class="nx-search" value={name} maxLength={30} placeholder={t("名字，如：业务运营")} aria-label={t("名字")} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        </label>
        {sc.on && (
          <label class="nx-rl-field">
            <span>{t("归属 scope")}</span>
            <select class="nx-select" value={scope} aria-label={t("归属 scope")} onChange={(e) => setScope((e.target as HTMLSelectElement).value)}>
              {sc.list.map((s) => <option key={s} value={s}>{t(scopeLabel(s) || "默认")}</option>)}
            </select>
          </label>
        )}
        <label class="nx-rl-field">
          <span>{t("英文短名")}</span>
          <input class="nx-search mono" value={slug} maxLength={31} placeholder={t("英文短名（vault 文件夹名），如：biz-ops；留空自动起")} aria-label={t("英文短名")} onInput={(e) => setSlug((e.target as HTMLInputElement).value)} />
        </label>
        <label class="nx-rl-field nx-rl-field-wide">
          <span>{t("描述")}</span>
          <input class="nx-search" value={desc} maxLength={200} placeholder={t("这类活包括什么，如：周报整理、工单跟进、会议复盘")} aria-label={t("描述")} onInput={(e) => setDesc((e.target as HTMLInputElement).value)} />
        </label>
      </div>
      {err && <div class="nx-alert" data-kind="error" role="alert">{t("没建成：{0}", err)}</div>}
      <div class="nx-rl-card-foot">
        <button type="button" class="nx-btn sm ghost" onClick={onDone}>{t("取消")}</button>
        <button type="submit" class="nx-btn sm primary" disabled={busy}>{t(busy ? "建…" : "建")}</button>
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
    <div class="nx-rl-panel-card nx-rl-suggest">
      <div class="nx-rl-card-head">
        <strong>{t("发现跨项目的工作")}</strong>
        <span class="nx-rl-sec-cnt mono">{list.length}</span>
      </div>
      <div class="nx-rl-suggest-list">
        {list.map((s) => (
          <div key={s.key} class="nx-rl-suggest-item">
            <div class="nx-rl-suggest-copy">
              <div class="nx-rl-suggest-title">{s.labels.join(" + ")}</div>
              <div class="nx-dim">{t("{0} 次任务同时动了这几个项目，还没有角色同时管它们", s.count)}{s.scope ? ` · ${t(scopeLabel(s.scope))}` : ""}</div>
            </div>
            <div class="nx-pane-acts">
              <button type="button" class="nx-btn sm" disabled={busy === s.key} onClick={() => void accept(s.key, s.dirs)}>{t("建「{0}」", s.name)}</button>
              <button type="button" class="nx-btn sm ghost" disabled={busy === s.key} onClick={() => void dismiss(s.key)}>{t("忽略")}</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function RoleList() {
  const [q, setQ] = useState("");
  const [group, setGroup] = useState<"all" | RoleGroupKey>("all");
  const [domain, setDomain] = useState(false);
  useEffect(() => { void loadFullRoles(); void loadSuggestions(); void loadProjects(""); }, []);
  const list = fullRoles.value, err = fullError.value;
  const allSections = list ? roleSections(list, "") : [];
  const searched = list ? roleSections(list, q) : [];
  const sections = group === "all" ? searched : searched.filter((s) => s.key === group);
  const pend = list ? pendingSummary(list) : { total: 0, roles: [] };
  const totalCount = list?.length ?? 0;

  return (
    <section class="nx-item nx-roles" aria-labelledby="nx-item-title">
      <div class="nx-scroll nx-rl-scroll">
        <div class="nx-rl-sheet">
          <header class="nx-rl-page-head">
            <div class="nx-rl-head-main">
              <div class="nx-rl-title-row">
                <BackButton />
                <h1 id="nx-item-title" class="nx-item-title">{t("角色")}</h1>
              </div>
              <p class="nx-rl-summary">
                <span>{t("自动按项目生成，带着记忆接活")}</span>
                {list && totalCount > 0 && <>
                  <span class="nx-rl-sep" aria-hidden="true">·</span>
                  <span>{t("{0} 个角色", totalCount)}</span>
                </>}
                {pend.total > 0 && <>
                  <span class="nx-rl-sep" aria-hidden="true">·</span>
                  <span class="nx-rl-summary-attn">{t("{0} 条待审", pend.total)}</span>
                </>}
              </p>
            </div>
            <div class="nx-rl-page-acts">
              <button
                type="button"
                class="nx-btn"
                data-on={domain ? "true" : undefined}
                aria-expanded={domain}
                title={t("没有代码仓库的那类活（业务运营、设备运维…）由它接")}
                onClick={() => setDomain(!domain)}
              >
                {t("新建领域角色")}
              </button>
              <button type="button" class="nx-btn nx-rl-cta" onClick={() => navigate({ item: NEW_ROLE_ITEM })}>
                <svg class="nx-rl-plus-ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6" /></svg>
                {t("新建角色")}
              </button>
            </div>
          </header>

          <div class="nx-rl-bar">
            <label class="nx-rl-search-box">
              <svg class="nx-rl-search-ic" viewBox="0 0 20 20" aria-hidden="true">
                <circle cx="8.8" cy="8.8" r="5.2" />
                <path d="m13 13 3.8 3.8" />
              </svg>
              <input
                class="nx-search"
                type="search"
                value={q}
                placeholder={t("找角色：名字 / 项目")}
                aria-label={t("搜索角色")}
                onInput={(e) => setQ((e.target as HTMLInputElement).value)}
              />
              {q && (
                <button type="button" class="nx-rl-search-clear" aria-label={t("清空搜索")} onClick={() => setQ("")}>
                  ×
                </button>
              )}
            </label>
            <div class="nx-rl-filter-acts">
              {allSections.length > 1 && (
                <div class="nx-segctl" role="tablist" aria-label={t("按分组筛选")}>
                  <button type="button" role="tab" aria-selected={group === "all"} data-on={group === "all" ? "true" : undefined} onClick={() => setGroup("all")}>
                    {t("全部")}
                  </button>
                  {allSections.map((s) => (
                    <button key={s.key} type="button" role="tab" aria-selected={group === s.key} data-on={group === s.key ? "true" : undefined} onClick={() => setGroup(s.key)}>
                      {t(GROUP_SHORT[s.key])}
                    </button>
                  ))}
                </div>
              )}
              <button
                type="button"
                class="nx-chip nx-rl-arch-toggle"
                data-on={showArchived.value ? "true" : undefined}
                aria-pressed={showArchived.value}
                onClick={() => setShowArchived(!showArchived.value)}
              >
                {t("含归档")}
              </button>
            </div>
          </div>

          {domain && <DomainForm onDone={() => setDomain(false)} />}
          <Suggestions />

          {pend.total > 0 && (
            <section class="nx-rl-pending" aria-label={t("项目候选待审 {0} 条", pend.total)}>
              <div class="nx-rl-pending-h">
                <svg class="nx-rl-pending-ic" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3.5 16.5 10 10 16.5 3.5 10z" /></svg>
                <strong>{t("项目候选待审 {0} 条", pend.total)}</strong>
                <span class="nx-rl-pending-hint">{t("点击角色进入记忆审阅")}</span>
              </div>
              <div class="nx-rl-pending-chips">
                {pend.roles.map((r) => (
                  <button key={r.id} type="button" class="nx-rl-pend-pill" onClick={() => navigate({ item: `role:${r.id}` })}>
                    <span class="nx-rl-pend-name">{r.name || r.id}</span>
                    <span class="nx-rl-pend-cnt mono">{r.pendingCandidates}</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {err && (
            <div class="nx-rl-panel-card nx-rl-empty-card">
              <div class="nx-state" data-state="error">{t("角色列表暂时无法载入：{0}", err)}</div>
              <button type="button" class="nx-btn sm" onClick={() => void loadFullRoles()}>{t("重试")}</button>
            </div>
          )}

          {!list && !err && (
            <div class="nx-rl-panel">
              <ListSkeleton rows={6} variant="two" label={t("正在载入角色…")} />
            </div>
          )}

          {list && !list.length && (
            <div class="nx-rl-panel-card nx-rl-empty-card">
              <div class="nx-state">{t("还没有角色。往一个仓库派任务，就会自动生成它的项目 Owner；也可以手建一个「研发」攒跨项目的原则")}</div>
            </div>
          )}

          {list && list.length > 0 && !sections.length && (
            <div class="nx-rl-panel-card nx-rl-empty-card">
              <div class="nx-dim">{q.trim() ? t("没有叫「{0}」的角色", q.trim()) : t("这个分组下还没有角色")}</div>
              {(q.trim() || group !== "all") && (
                <button type="button" class="nx-btn sm" onClick={() => { setQ(""); setGroup("all"); }}>{t("查看全部角色")}</button>
              )}
            </div>
          )}

          {sections.map((s) => (
            <section key={s.key} class="nx-rl-sec" aria-label={t(s.label)}>
              <div class="nx-rl-sec-h">
                <div class="nx-rl-sec-title">
                  <span class="nx-rl-sec-bar" aria-hidden="true" />
                  <h2>{t(s.label)}</h2>
                  <span class="nx-rl-sec-cnt mono">{s.roles.length}</span>
                </div>
                <span class="nx-rl-sec-hint">{t(s.hint)}</span>
              </div>
              <div class="nx-rl-panel">
                {s.roles.map((r) => {
                  const kind = roleKind(r);
                  const showKind = kind !== s.label;
                  const meta = t(roleMeta(r));
                  const scope = r.scope ? t(scopeLabel(r.scope)) : "";
                  const autoDesc = !r.description || isAutoRoleDesc(r.description);
                  const defaultEng = roleEngineIsDefault(r);
                  const norm = (v: string) => v.toLowerCase().replace(/_/g, "-");
                  const redundantId = !!r.primaryProject && norm(r.id) === norm(`owner-${r.primaryProject}`);
                  return (
                    <button
                      key={`${r.scope || ""}/${r.id}`}
                      type="button"
                      class="nx-rl-row"
                      data-archived={r.status === "archived" ? "true" : undefined}
                      onClick={() => navigate({ item: `role:${r.id}` })}
                    >
                      <RoleBadge icon={r.icon} color={r.color} size={34} />
                      <span class="nx-rl-row-main">
                        <span class="nx-rl-row-top">
                          <span class="nx-rl-row-name">{r.name || r.id}</span>
                          {showKind && <span class="nx-tag">{t(kind)}</span>}
                          {r.status === "archived" && <span class="nx-tag">{t("已归档")}</span>}
                          {r.conflict && <span class="nx-tag" data-tone="bad">{t("冲突")}</span>}
                          {(r.pendingCandidates || 0) > 0 && <span class="nx-tag" data-tone="warn">{t("{0} 待审", r.pendingCandidates || 0)}</span>}
                          {r.parentMissing && <span class="nx-tag" data-tone="warn">{t("上级失联")}</span>}
                        </span>
                        <span class="nx-rl-row-desc" data-muted={autoDesc ? "true" : undefined}>
                          {r.description || t("（没写描述）")}
                        </span>
                        {r.conflict && <span class="nx-rl-row-warn">{r.conflictMsg || t("这个角色有歧义，接口一概拒绝操作")}</span>}
                      </span>
                      <span class="nx-rl-row-meta">
                        <span class="nx-rl-meta-line">
                          {scope && <span class="nx-rl-scope">{scope}</span>}
                          <span class="nx-rl-meta-proj mono" title={`${r.id} · ${meta}`}>
                            {redundantId ? meta : `${r.id} · ${meta}`}
                          </span>
                        </span>
                        <span class="nx-rl-meta-eng mono" data-default={defaultEng ? "true" : undefined}>
                          {defaultEng ? t("默认引擎") : roleEngineText(r)}
                        </span>
                      </span>
                      <svg class="nx-rl-row-chev" viewBox="0 0 20 20" aria-hidden="true"><path d="m7.5 5 5 5-5 5" /></svg>
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      </div>
    </section>
  );
}
