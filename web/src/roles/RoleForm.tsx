// 新建 / 编辑角色（照旧 web/index.html 的 role modal）：模板（只预填）、id（新建才有，建后不可改）、scope（开了分流且新建才有）、
// 类型（职能负责人 / 项目专家）、主项目 + 上级（项目专家才有）、名称、描述、图标、主色、职责边界、关联项目。
// 换 scope = 换了一整套可选项目与可选上级，旧选择一律作废；主项目恒在关联项目里、点不掉。保存被拒把服务端原话摆在表单里。
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { toast } from "../state/toast.ts";
import { api, fullRoles, loadFullRoles, loadProjects, roleIcons, scopes } from "./data.ts";
import { formFromRole, parentOptions, ROLE_COLORS, ROLE_ICON_LABEL, ROLE_ICON_PATHS, ROLE_TEMPLATES, rolePayload, safeColor, scopeLabel, type RoleForm as Form } from "./page-model.ts";
import { caps, capOf, knownDefaultEffort, providerEfforts, providerEnabled, PROVIDERS, refreshCatalog } from "../new/catalog.ts";
import type { RoleFull } from "./types.ts";
import { RoleIcon } from "./ui.tsx";

export function RoleForm({ role, initialName, onDone, onCancel }: { role: RoleFull | null; initialName?: string; onDone: (id: string) => void; onCancel: () => void }) {
  const editing = !!role;
  const [f, setF] = useState<Form>(() => {
    const form = formFromRole(role, scopes.value.list[0] || "");
    if (!role && initialName) form.name = initialName.trim();
    return form;
  });
  const [projects, setProjects] = useState<string[] | null>(null), [projErr, setProjErr] = useState("");
  const [busy, setBusy] = useState(false), [err, setErr] = useState("");
  const set = (patch: Partial<Form>) => setF((cur) => ({ ...cur, ...patch }));
  useEffect(() => { if (!fullRoles.value) void loadFullRoles(); }, []);
  // 引擎 / 模型 / 档位全部来自 /api/providers/catalog（与派发表单同一份能力表），不在这里写死任何一家的型号
  useEffect(() => { void refreshCatalog(); }, []);
  useEffect(() => {
    let live = true;
    setProjects(null);
    loadProjects(f.scope).then((r) => {
      if (!live) return;
      setProjects(r.projects); setProjErr(r.error);
      const nextScopes = scopes.value;
      if (!editing && nextScopes.on && (!f.scope || !nextScopes.list.includes(f.scope)) && nextScopes.list[0]) {
        set({ scope: nextScopes.list[0] });
      }
    });
    return () => { live = false; };
  }, [f.scope]);

  const expert = f.type === "project";
  const sc = scopes.value;
  const leads = parentOptions(fullRoles.value || [], f.scope, role?.id || null);
  const icons = (roleIcons.value.length ? roleIcons.value : Object.keys(ROLE_ICON_PATHS)).filter((i) => ROLE_ICON_PATHS[i]);
  const plist = projects || [];
  // 引擎能力表（/api/providers/catalog）：关掉的引擎不摆出来，但已配在角色上的要留着，否则一保存就被悄悄改掉
  const engineOptions = PROVIDERS.filter((id) => providerEnabled(caps.value, id) || f.engine === id);
  const modelsFor = capOf(caps.value, f.engine || "claude").models;
  const effortsFor = providerEfforts(caps.value, f.engine || "claude", f.model);
  const toggleProject = (s: string) => {
    if (expert && s === f.primary) { toast(t("主项目不能取消关联，换主项目请改上面的下拉")); return; }
    set({ projects: f.projects.includes(s) ? f.projects.filter((x) => x !== s) : [...f.projects, s] });
  };
  const save = async () => {
    setErr("");
    const p = rolePayload(f, editing, sc.on);
    if ("error" in p) { setErr(t(p.error)); (document.getElementById(`nx-rf-${p.field}`) as HTMLElement | null)?.focus(); return; }
    setBusy(true);
    const r = editing ? await api.update(role!.id, p.body) : await api.create(p.body);
    setBusy(false);
    if (!r.ok) { setErr(r.msg); return; }
    toast(t(editing ? "已保存" : "角色已创建"));
    onDone(r.role?.id || role?.id || String(p.body.id || ""));
  };

  return (
    <form class="nx-form nx-rl-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div class="nx-rl-panel-card nx-rl-form-sec">
        <div class="nx-rl-form-sec-h">{t("基本资料")}</div>
        {!editing && (
          <div class="nx-rl-field">
            <span class="nx-f-label">{t("从模板开始（可选）")}</span>
            <div class="nx-chips">{ROLE_TEMPLATES.map((tp) => (
              <button key={tp.id} type="button" class="nx-chip" onClick={() => set({ id: tp.id, name: tp.name, description: tp.description, instructions: tp.instructions, color: tp.color, icon: tp.icon })}><RoleIcon icon={tp.icon} size={14} /> {t(tp.name)}</button>
            ))}</div>
          </div>
        )}
        {!editing && (
          <div class="nx-rl-form-grid">
            <div class="nx-rl-field">
              <label class="nx-f-label" for="nx-rf-id">{t("角色 id（小写字母/数字/连字符，2–40 位，创建后不可改）")}</label>
              <input id="nx-rf-id" class="nx-search mono" value={f.id} placeholder="dev" spellcheck={false} autocomplete="off" onInput={(e) => set({ id: (e.target as HTMLInputElement).value })} />
            </div>
            {sc.on && (
              <div class="nx-rl-field">
                <label class="nx-f-label" for="nx-rf-scope">{t("归属 scope（创建后不可改，跨 scope 不共享记忆）")}</label>
                <select id="nx-rf-scope" class="nx-select" value={f.scope} onChange={(e) => set({ scope: (e.target as HTMLSelectElement).value, projects: [], primary: "", parent: "" })}>
                  {sc.list.map((s) => <option key={s} value={s}>{t(scopeLabel(s) || "默认")}</option>)}
                </select>
              </div>
            )}
          </div>
        )}
        <div class="nx-rl-field">
          <label class="nx-f-label" for="nx-rf-type">{t("类型")}</label>
          <select id="nx-rf-type" class="nx-select" value={f.type} onChange={(e) => { const v = (e.target as HTMLSelectElement).value === "project" ? "project" : "lead"; set(v === "lead" ? { type: v, primary: "", parent: "" } : { type: v }); }}>
            <option value="lead">{t("职能负责人（跨项目的原则与决策）")}</option>
            <option value="project">{t("项目专家（完整理解一个主项目）")}</option>
          </select>
          <div class="nx-dim">{t(expert ? "项目专家：一个主项目的开发入口，主项目 README 每轮必注入；项目结论存进项目候选，不进角色。" : "职能负责人：管跨项目的原则与决策，不绑主项目；名下可以挂项目专家。")}</div>
        </div>
        {expert && (
          <div class="nx-rl-form-grid">
            <div class="nx-rl-field">
              <label class="nx-f-label" for="nx-rf-primary">{t("主项目（必选，对话强制注入它的 README）")}</label>
              <select id="nx-rf-primary" class="nx-select" value={f.primary} onChange={(e) => { const v = (e.target as HTMLSelectElement).value; set({ primary: v, projects: v && !f.projects.includes(v) ? [...f.projects, v] : f.projects }); }}>
                <option value="">{t("（请选择主项目）")}</option>
                {plist.map((s) => <option key={s} value={s}>{s}</option>)}
                {/* 编辑旧角色时主项目目录可能已被改名：留着它，别让「保存」把它悄悄换成别的项目 */}
                {f.primary && !plist.includes(f.primary) && <option value={f.primary}>{t("{0}（vault 里已找不到这个目录）", f.primary)}</option>}
              </select>
            </div>
            <div class="nx-rl-field">
              <label class="nx-f-label" for="nx-rf-parent">{t("上级职能负责人（可选，只能选同 scope 的在岗负责人）")}</label>
              <select id="nx-rf-parent" class="nx-select" value={f.parent} onChange={(e) => set({ parent: (e.target as HTMLSelectElement).value })}>
                <option value="">{t("（不挂靠）")}</option>
                {leads.map((r) => <option key={r.id} value={r.id}>{r.name || r.id}</option>)}
                {f.parent && !leads.some((r) => r.id === f.parent) && <option value={f.parent}>{t("{0}（当前上级，已不在可选列表）", f.parent)}</option>}
              </select>
            </div>
          </div>
        )}
        <div class="nx-rl-form-grid">
          <div class="nx-rl-field">
            <label class="nx-f-label" for="nx-rf-name">{t("名称")}</label>
            <input id="nx-rf-name" class="nx-search" value={f.name} maxLength={30} placeholder={t("研发")} onInput={(e) => set({ name: (e.target as HTMLInputElement).value })} />
          </div>
          <div class="nx-rl-field">
            <label class="nx-f-label" for="nx-rf-desc">{t("一句话描述")}</label>
            <input id="nx-rf-desc" class="nx-search" value={f.description} maxLength={200} placeholder={t("负责 Ownward 与 desk 的工程实现")} onInput={(e) => set({ description: (e.target as HTMLInputElement).value })} />
          </div>
        </div>
      </div>

      <div class="nx-rl-panel-card nx-rl-form-sec">
        <div class="nx-rl-form-sec-h">{t("图标与运行时")}</div>
        <div class="nx-rl-form-grid nx-rl-appearance-grid">
          <div class="nx-rl-field">
            <div class="nx-f-label">{t("图标")}</div>
            <div class="nx-chips" role="radiogroup" aria-label={t("图标")}>{icons.map((i) => (
              <button key={i} type="button" role="radio" aria-checked={f.icon === i} class="nx-rl-iconopt" data-on={f.icon === i ? "true" : undefined} title={t(ROLE_ICON_LABEL[i] || i)} aria-label={t(ROLE_ICON_LABEL[i] || i)} onClick={() => set({ icon: i })}><RoleIcon icon={i} /></button>
            ))}</div>
          </div>
          <div class="nx-rl-field">
            <div class="nx-f-label">{t("主色")}</div>
            <div class="nx-chips nx-rl-colors" role="radiogroup" aria-label={t("主色")}>
              {ROLE_COLORS.map((c) => <button key={c} type="button" role="radio" aria-checked={safeColor(f.color).toLowerCase() === c} class="nx-rl-coloropt" data-on={safeColor(f.color).toLowerCase() === c ? "true" : undefined} style={`--rc:${c}`} title={c} aria-label={t("主色 {0}", c)} onClick={() => set({ color: c })} />)}
              <input class="nx-rl-colorpick" type="color" value={safeColor(f.color)} aria-label={t("自定义主色")} onInput={(e) => set({ color: (e.target as HTMLInputElement).value })} />
            </div>
          </div>
        </div>
        <div class="nx-rl-field">
          <div class="nx-f-label">{t("运行时")}<span class="nx-dim">{t("引擎 / 模型 / 思考深度")}</span></div>
          <div class="nx-f-row">
            <select id="nx-rf-engine" class="nx-select" aria-label={t("引擎")} value={f.engine} onChange={(e) => {
              // 换引擎 = 换一整套型号与档位，旧的型号留着必然非法：一起清空并切到目标引擎已声明的真实档位
              const v = (e.target as HTMLSelectElement).value;
              set({ engine: v, model: "", effort: v ? knownDefaultEffort(caps.value, v, "") : "" });
            }}>
              <option value="">{t("默认引擎")}</option>
              {engineOptions.map((id) => <option key={id} value={id}>{capOf(caps.value, id).label}</option>)}
            </select>
            <input id="nx-rf-model" class="nx-search mono" list="nx-rf-models" value={f.model} spellcheck={false} autocomplete="off"
              aria-label={t("模型")} placeholder={t("模型（留空用该引擎的默认）")} onInput={(e) => {
                const nextModel = (e.target as HTMLInputElement).value;
                const activeEng = f.engine || "claude";
                const nextEffs = providerEfforts(caps.value, activeEng, nextModel);
                const nextEffort = nextEffs.length > 0
                  ? (f.effort && nextEffs.includes(f.effort) ? f.effort : (f.engine || f.effort ? knownDefaultEffort(caps.value, activeEng, nextModel) : ""))
                  : f.effort;
                set({ model: nextModel, effort: nextEffort });
              }} />
            <datalist id="nx-rf-models">{modelsFor.map((m) => <option key={m} value={m} />)}</datalist>
            <select id="nx-rf-effort" class="nx-select" aria-label={t("思考深度")} disabled={!effortsFor.length} value={f.effort} onChange={(e) => set({ effort: (e.target as HTMLSelectElement).value })}>
              {!effortsFor.length ? <option value="">{t("无档位")}</option>
                : (!f.engine || !f.effort) ? <option value="" disabled={!!f.engine}>{t("未指定")}</option> : null}
              {f.effort && !effortsFor.includes(f.effort) && <option value={f.effort}>{f.effort}</option>}
              {effortsFor.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
          </div>
          <div class="nx-dim">{t("这三项写进 role.json 的 engine / model / effort，只影响之后新建的会话；已经在跑的主会话按原样继续。留空 = 默认引擎、不带型号与档位参数。")}</div>
        </div>
      </div>

      <div class="nx-rl-panel-card nx-rl-form-sec">
        <div class="nx-rl-form-sec-h">{t("职责与关联项目")}</div>
        <div class="nx-rl-field">
          <label class="nx-f-label" for="nx-rf-ins">{t("职责边界（会注入对话，最多 2000 字）")}</label>
          <textarea id="nx-rf-ins" class="nx-textarea" rows={5} maxLength={2000} value={f.instructions} placeholder={t("负责什么、不负责什么")} onInput={(e) => set({ instructions: (e.target as HTMLTextAreaElement).value })} />
        </div>
        <div class="nx-rl-field">
          <div class="nx-f-label">{t("关联项目")}{sc.on && <span class="nx-dim">{t("（只列 {0} scope 下的项目）", t(scopeLabel(f.scope) || "本"))}</span>}</div>
          {projects === null ? <div class="nx-dim">{t("正在读项目…")}</div>
            : projErr ? <div class="nx-state" data-state="error">{projErr}</div>
            : !plist.length ? <div class="nx-dim">{t("vault 里还没有项目目录（<scope>/projects/），收割过任务后会自动出现")}</div>
            : <div class="nx-chips">{plist.map((s) => {
                const locked = expert && s === f.primary;
                return <button key={s} type="button" class="nx-chip" aria-pressed={locked || f.projects.includes(s)} data-on={locked || f.projects.includes(s) ? "true" : undefined} title={locked ? t("主项目不能取消关联") : undefined} onClick={() => toggleProject(s)}>{s}{locked ? ` · ${t("主项目")}` : ""}</button>;
              })}</div>}
        </div>
      </div>

      {err && <div class="nx-alert" data-kind="error" role="alert">{t("没保存上：{0}", err)}</div>}
      <div class="nx-f-acts">
        <button type="button" class="nx-btn ghost" onClick={onCancel}>{t("取消")}</button>
        <button type="submit" class="nx-btn primary" disabled={busy}>{t(busy ? "保存中…" : "保存")}</button>
      </div>
    </form>
  );
}
