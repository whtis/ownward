// 角色页（item=role:<id>）：居中 960px 版心，合并顶栏与名片头部消除重复；
// 包含名片（类型 / 主项目 / 附属项目 / 上级或下属 / 职责 / 图标与主色 / 曾用名 / 工作目录 / 运行时）、
// 项目记忆候选审阅（按来源日期筛；晋升一条 / 丢弃一条 / 批量记入 / 批量丢弃）、最近自动记入（可撤销）、角色候选、定时职责、外部会话、最近会话、编辑、归档 / 恢复。
// 候选只能由人点「晋升」才写进正式 markdown（规则 2，人工门之一）：每个晋升 / 丢弃 / 撤销 / 归档都先在页内确认，确认后才打接口——
// 页面上没有任何自动晋升 / 自动写入的路径，加功能时也别加。
import { Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { botForRole, ensureLarkBotsLoaded, larkBots } from "../lark/bots-store.ts";
import { LazyLarkBotModal } from "../lark/LarkBotModalHost.tsx";
import { navigate, route, TODAY_CALENDAR } from "../router.ts";
import { nextRoleTab } from "../role-workspace/store.ts";
import { toast } from "../state/toast.ts";
import { ageText, formatTime } from "../time.ts";
import type { DevRecentItem } from "../types.ts";
import { RoleObservations } from "../observe/ObserveSidebar.tsx";
import { BackButton } from "../work/BackButton.tsx";
import { api, fullRoles, loadFullRoles, loadRoleDetail, projectTargets, roleTargets } from "./data.ts";
import { roleKind } from "./model.ts";
import { batchIds, CAND_KIND_LABEL, CAND_SOURCE_TYPE_LABEL, candidateSource, PC_RECENT_DAYS, pcFiltered, PROJ_DOCS, PROJ_TARGET_LABEL, projectDocPath, projectTargetDest, recentForRole, ROLE_DOCS, roleDocPath, roleEngineIsDefault, roleEngineText, roleTypeOf, scopeLabel, TARGET_LABEL, type PcFilter } from "./page-model.ts";
import { RoleForm } from "./RoleForm.tsx";
import type { ProjectCandidate, RoleCandidate, RoleDetailResponse } from "./types.ts";
import { Confirm, RoleBadge } from "./ui.tsx";

type AskResult = {
  ok: boolean; msg?: string; partial?: boolean; accepted?: number; duplicates?: number; missing?: string[];
  conflicted?: Array<{ id: string; text: string; existing: string; reason: string }>;
};
type Ask = { key: string; text: string; yes: string; tone?: "danger" | "primary"; run: () => Promise<AskResult>; okMsg: string; after?: (r: AskResult) => void };

function Source({ c }: { c: { sourceChat: string; createdAt: string } }) {
  const s = candidateSource(c.sourceChat);
  return (
    <span class="nx-dim">
      {c.createdAt ? ageText(c.createdAt, Date.now(), t) : t("时间未知")}
      {" · "}{s.kind === "digest" ? t("来自 {0} 的日报", s.date) : s.kind === "chat" ? t("来自对话") : t("来源未知")}
    </span>
  );
}

export function RolePage({ id, onTimeline }: { id: string; onTimeline?: () => void }) {
  const [d, setD] = useState<{ data: RoleDetailResponse | null; error: string; status: number } | null>(null);
  const [recent, setRecent] = useState<DevRecentItem[] | null>(null);
  const [shifts, setShifts] = useState<{ id: string; name: string; enabled: boolean; roleId?: string; schedule: { kind: string; expr?: string; tz?: string; everyMs?: number; at?: string; dates?: string[] }; state?: { nextRunAtMs?: number | null; lastStatus?: string; consecutiveErrors?: number } }[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [larkBindOpen, setLarkBindOpen] = useState(false);
  const [testingBot, setTestingBot] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null), [busy, setBusy] = useState(false);
  const [statusBusy, setStatusBusy] = useState(false);
  const [batchNote, setBatchNote] = useState<{ text: string; warn: boolean } | null>(null);
  const [pcFilter, setPcFilter] = useState<PcFilter>("all"), [sel, setSel] = useState<Set<string>>(new Set());
  const reload = async () => { const r = await loadRoleDetail(id); setD(r); };
  useEffect(() => {
    setD(null); setEditing(false); setAsk(null); setBatchNote(null); setSel(new Set()); setPcFilter("all");
    void reload();
    ensureLarkBotsLoaded();
    if (!fullRoles.value) void loadFullRoles();
    getJSON<DevRecentItem[]>("/api/dev/recent").then((r) => setRecent(Array.isArray(r) ? r : null), () => setRecent(null));
    getJSON<{ shifts?: typeof shifts }>("/api/shifts").then((r) => setShifts(Array.isArray(r?.shifts) ? r.shifts : null), () => setShifts(null));
  }, [id]);

  const doAsk = async () => {
    if (!ask) return;
    setBusy(true);
    const r = await ask.run();
    setBusy(false);
    const hasConflict = Array.isArray(r.conflicted) && r.conflicted.length > 0;
    const zeroAcceptedWithConflict = r.ok && hasConflict && (r.accepted ?? 0) === 0 && (r.duplicates ?? 0) === 0;
    toast(
      r.ok ? (r.msg || t(ask.okMsg)) : t(r.partial ? "部分完成（需注意）：{0}" : "没办成：{0}", r.msg || ""),
      !r.ok || zeroAcceptedWithConflict ? "bad" : "info",
    );
    if (!r.ok) {
      if (r.partial) {
        setAsk(null);
        ask.after?.(r);
        void reload();
      }
      return;
    }
    setAsk(null);
    ask.after?.(r);
    void reload();
  };
  const confirmFor = (key: string) => ask?.key === key ? <Confirm text={ask.text} yes={ask.yes} tone={ask.tone} busy={busy} onYes={() => void doAsk()} onNo={() => setAsk(null)} /> : null;

  const backToRoles = () => route.value.tab === "roles"
    ? navigate({ tab: "roles", item: null, drawer: null, turn: null })
    : navigate({ tab: "work", item: "roles", drawer: null, turn: null });

  if (!d) return <section class="nx-item nx-empty"><div class="nx-empty-inner"><div class="nx-state" data-state="loading">{t("正在载入角色…")}</div></div></section>;
  const role = d.data?.role;
  if (!role) {
    const listed = (fullRoles.value || []).find((x) => x.id === id && x.status !== "archived");
    return (
      <section class="nx-item nx-empty"><div class="nx-empty-inner">
        <div class="nx-state" data-state="error">{d.error || t("角色详情暂时无法载入")}</div>
        <div class="nx-pane-acts">
          {d.status === 409 && listed && !ask && <button type="button" class="nx-btn sm danger" onClick={() => setAsk({ key: "archive", text: t("归档这一份「{0}」？它会从默认列表消失；历史对话和 vault 文件都保留，随时可以恢复。", listed.name || id), yes: "确认归档", run: () => api.archive(id, true), okMsg: "已归档" })}>{t("归档这一份")}</button>}
          <button type="button" class="nx-btn sm ghost" onClick={backToRoles}>{t("回角色列表")}</button>
        </div>
        {confirmFor("archive")}
      </div></section>
    );
  }
  const archived = role.status === "archived";
  const roleBot = botForRole(role.id);
  const larkSnap = larkBots.value;
  const expert = roleTypeOf(role) === "project";
  const org = d.data?.org || { parent: null, parentMissing: false, parentMsg: "", children: [] };
  const pcs = d.data?.projectCandidates || [], pcView = pcFiltered(pcs, pcFilter), selIds = batchIds(pcs, pcFilter, sel);
  const autos = d.data?.autoDecisions || [], cands = d.data?.candidates || [];
  const projStatus = d.data?.projectStatus || null;
  const mine = recent ? recentForRole(recent, role) : null;
  const roleShifts = shifts ? shifts.filter((s) => s.roleId === role.id) : null;
  const shiftSchedText = (sc: { kind: string; expr?: string; tz?: string; everyMs?: number; at?: string; dates?: string[] }) =>
    sc.kind === "cron" ? `Cron ${sc.expr || ""}${sc.tz ? ` (${sc.tz})` : ""}`
      : sc.kind === "every" ? t("每 {0} 分钟", Math.max(1, Math.round((sc.everyMs || 60_000) / 60_000)))
      : sc.kind === "dates" ? t("精确时间表 · {0} 个时间", sc.dates?.length || 0)
      : sc.at ? formatTime(sc.at) : t("单次");
  const slug = role.primaryProject || t("项目");
  const extra = (role.projects || []).filter((p) => !(expert && p === role.primaryProject));

  if (editing) {
    return (
      <section class="nx-item nx-roles" aria-labelledby="nx-item-title">
        <div class="nx-scroll nx-rl-scroll">
          <div class="nx-rl-sheet nx-rl-sheet-narrow">
            <header class="nx-rl-page-head">
              <div class="nx-rl-head-main">
                <div class="nx-rl-title-row">
                  <RoleBadge icon={role.icon} color={role.color} size={32} />
                  <h1 id="nx-item-title" class="nx-item-title">{t("编辑角色 · {0}", role.name || role.id)}</h1>
                </div>
                <p class="nx-rl-summary mono">{role.id}</p>
              </div>
            </header>
            <RoleForm role={role} onCancel={() => setEditing(false)} onDone={() => { setEditing(false); void reload(); }} />
          </div>
        </div>
      </section>
    );
  }

  const promoteProj = (c: ProjectCandidate, target: string) => setAsk({
    key: `pc:${c.id}`, yes: t("确认晋升为{0}", t(PROJ_TARGET_LABEL[target] || target)), tone: "primary",
    text: t("把这条候选晋升为「{0}」？内容会写入 {1}，候选随即删除——这一步不可撤销（想反悔就去笔记里删那一行）。", t(PROJ_TARGET_LABEL[target] || target), projectTargetDest(slug, target)),
    run: () => api.promoteProjCand(role.id, c.id, target), okMsg: "已晋升",
  });
  const refreshStatus = async (force = false) => {
    setStatusBusy(true);
    const r = await api.refreshProjStatus(role.id, force);
    setStatusBusy(false);
    toast(r.ok ? (r.msg || t("已刷新自动现状")) : t("刷新失败：{0}", r.msg || ""), r.ok ? "info" : "bad");
    if (r.ok) void reload();
  };
  const toggleStatusPaused = async (paused: boolean) => {
    setStatusBusy(true);
    const r = await api.toggleProjStatus(role.id, paused);
    setStatusBusy(false);
    toast(r.ok ? (r.msg || t(paused ? "已暂停自动现状" : "已开启自动现状")) : t("操作失败：{0}", r.msg || ""), r.ok ? "info" : "bad");
    if (r.ok) void reload();
  };
  const dismissProj = (c: ProjectCandidate) => setAsk({
    key: `pc:${c.id}`, yes: "确认丢弃", text: t("丢弃这条项目候选？候选文件会被删除，无法恢复（项目正式记忆不受影响）。"),
    run: () => api.dismissProjCand(role.id, c.id), okMsg: "已丢弃",
  });
  const promoteRole = (c: RoleCandidate, target: string) => setAsk({
    key: `rc:${c.id}`, yes: t("确认晋升为{0}", t(TARGET_LABEL[target] || target)), tone: "primary",
    text: t("把这条候选晋升为「{0}」？内容会追加进 {1}.md，候选随即删除——这一步不可撤销（想反悔就去笔记里删那一行）。", t(TARGET_LABEL[target] || target), target),
    run: () => api.promoteRoleCand(role.id, c.id, target), okMsg: "已晋升",
  });
  const dismissRole = (c: RoleCandidate) => setAsk({
    key: `rc:${c.id}`, yes: "确认丢弃", text: t("丢弃这条候选？候选文件会被删除，无法恢复（正式记忆不受影响）。"),
    run: () => api.dismissRoleCand(role.id, c.id), okMsg: "已丢弃",
  });
  const toggleSel = (cid: string, on: boolean) => { const n = new Set(sel); if (on) n.add(cid); else n.delete(cid); setSel(n); };
  const openNote = (path: string) => { if (path) navigate({ tab: "notes", path }); };
  const openRole = (targetId: string) => {
    if (route.value.tab === "roles") {
      nextRoleTab.value = "profile";
      navigate({ tab: "roles", item: `role-chat:${targetId}`, drawer: null, turn: null });
    } else {
      navigate({ tab: "work", item: `role:${targetId}`, drawer: null, turn: null });
    }
  };
  // 按时间线看：留在角色会话时间线（内嵌在 RoleChat 里直接切回「角色对话」页签，独立资料页跳到该角色的 role-chat），不再误跳主对话
  const timeline = () => {
    if (onTimeline) {
      onTimeline();
      return;
    }
    nextRoleTab.value = "sessions";
    navigate({ tab: "roles", item: `role-chat:${role.id}`, drawer: null, turn: null });
  };
  return (
    <section class="nx-item nx-roles" aria-labelledby="nx-item-title">
      <div class="nx-scroll nx-rl-scroll">
        <div class="nx-rl-sheet">
          <div class="nx-rl-crumb-bar">
            <BackButton />
            <button type="button" class="nx-btn sm ghost nx-rl-all-btn" onClick={backToRoles}>{t("全部角色")}</button>
          </div>

          {confirmFor("archive")}
          {archived && <div class="nx-alert" data-kind="warning">{t("已归档：不出现在默认列表，也不能派任务给它。历史对话与 vault 文件都还在，点「恢复」即可继续用。")}</div>}

          <div class="nx-rolecard nx-rl-card">
            <div class="nx-rl-hero-top">
              <div class="nx-rolecard-h">
                <RoleBadge icon={role.icon} color={role.color} size={44} />
                <div class="nx-rolecard-t">
                  <h1 id="nx-item-title" class="nx-item-title">{role.name || role.id}</h1>
                  <span class="nx-chips">
                    <span class="nx-tag">{t(roleKind(role))}</span>
                    {role.origin === "auto" && <span class="nx-tag" title={t("Ownward 派任务时自动建的：工作目录会自动登记，内容照样可以改")}>{t("自动")}</span>}
                    <span class="nx-tag mono">{role.id}</span>
                    {role.scope && <span class="nx-tag">{t(scopeLabel(role.scope))}</span>}
                    <span class="nx-tag" data-tone={archived ? undefined : "ok"}>{t(archived ? "已归档" : "启用中")}</span>
                    {role.updatedAt && <span class="nx-dim">{t("更新于 {0}", ageText(role.updatedAt, Date.now(), t))}</span>}
                  </span>
                </div>
              </div>
              <div class="nx-rl-hero-acts">
                {!archived && <button type="button" class="nx-btn sm nx-rl-cta" onClick={() => navigate({ tab: "work", item: `new:role:${role.id}`, drawer: null, turn: null })}>{t("派任务给它")}</button>}
                <button type="button" class="nx-btn sm" onClick={timeline}>{t("按时间线看 ›")}</button>
                <button type="button" class="nx-btn sm ghost" onClick={() => setEditing(true)}>{t("编辑")}</button>
                {archived
                  ? <button type="button" class="nx-btn sm" disabled={busy} onClick={() => setAsk({ key: "archive", text: t("恢复角色「{0}」？它会回到默认列表，可以继续派任务。", role.name || role.id), yes: "确认恢复", tone: "primary", run: () => api.archive(role.id, false), okMsg: "已恢复" })}>{t("恢复")}</button>
                  : <button type="button" class="nx-btn sm danger" disabled={busy} onClick={() => setAsk({ key: "archive", text: t("归档角色「{0}」？它会从默认列表消失，也不能再派任务给它。历史对话和 vault 文件都保留，随时可以恢复。", role.name || role.id), yes: "确认归档", run: () => api.archive(role.id, true), okMsg: "已归档" })}>{t("归档")}</button>}
              </div>
            </div>

            <p class="nx-rolecard-d">{role.description || t("（还没写描述——编辑里补一句这个角色是干什么的）")}</p>

            <dl class="nx-kvlist nx-rl-kv">
              <div class="nx-rl-kv-item"><dt>{t("类型")}</dt><dd>{t(roleKind(role))}</dd></div>
              {expert && <div class="nx-rl-kv-item"><dt>{t("主项目")}</dt><dd class="mono">{role.primaryProject || <span class="nx-dim">{t("未设置（编辑里补上）")}</span>}</dd></div>}
              <div class="nx-rl-kv-item"><dt>{t(expert ? "附属项目" : "关联项目")}</dt><dd>{extra.length ? extra.join("、") : <span class="nx-dim">{t("没有")}</span>}</dd></div>
              {expert && <div class="nx-rl-kv-item"><dt>{t("上级")}</dt><dd>{org.parent ? <button type="button" class="nx-link" onClick={() => openRole(org.parent!.id)}>{org.parent.name || org.parent.id}</button> : <span class="nx-dim">{t("未挂靠（可选）")}</span>}
                {org.parentMissing && <div class="nx-decision-err">{t("{0}——在编辑里改挂或清空", org.parentMsg || t("上级不可用"))}</div>}</dd></div>}
              {!expert && <div class="nx-rl-kv-item"><dt>{t("下属")}</dt><dd>{org.children.length ? org.children.map((k, i) => <Fragment key={k.id}>{i > 0 && "、"}<button type="button" class="nx-link" onClick={() => openRole(k.id)}>{k.name || k.id}{k.status === "archived" ? ` · ${t("已归档")}` : ""}</button></Fragment>) : <span class="nx-dim">{t("名下还没有项目专家")}</span>}</dd></div>}
              {(role.history || []).length > 0 && <div class="nx-rl-kv-item nx-rl-kv-wide"><dt>{t("曾用名")}</dt><dd>{(role.history || []).join("、")}<div class="nx-dim">{t("改名之前的记录作为历史一起读；与现状冲突时以现状为准")}</div></dd></div>}
              <div class="nx-rl-kv-item nx-rl-kv-wide"><dt>{t("工作目录")}</dt><dd class="mono">{(role.dirs || []).length ? (role.dirs || []).map((x, i) => <div key={x} title={x}>{x}{i === 0 ? ` · ${t("主目录")}` : ""}</div>)
                : <span class="nx-dim">{t(role.origin === "auto" ? "还没登记——往它的项目派一次任务就会记上" : role.origin === "domain" ? "领域角色不绑目录：派任务时用默认目录" : "手建的角色不自动登记目录：派任务时选")}</span>}</dd></div>
              <div class="nx-rl-kv-item nx-rl-kv-wide"><dt>{t("运行时")}</dt><dd class="mono">{roleEngineIsDefault(role) ? <span class="nx-dim">{t("默认引擎（没配引擎 / 型号 / 档位）")}</span> : roleEngineText(role)}
                <div class="nx-dim">{t("改的是 role.json 的 engine / model / effort，只影响之后新建的会话")}</div></dd></div>
              <div class="nx-rl-kv-item nx-rl-kv-wide"><dt>{t("飞书机器人")}</dt><dd>
                <div class="nx-lb-row">
                  {roleBot ? (
                    <>
                      <span>
                        <span class="nx-lb-dot" data-on={roleBot.enabled && larkSnap?.enabled ? "true" : undefined} aria-hidden="true" />
                        <strong>{roleBot.label || roleBot.profile}</strong>
                        {roleBot.appId && <span class="nx-dim mono"> · {roleBot.appId}</span>}
                        <span class="nx-dim"> · {roleBot.enabled ? t("已启用") : t("已停用")}</span>
                      </span>
                      <button type="button" class="nx-btn sm" data-act="role-profile-lark-manage" onClick={() => setLarkBindOpen(true)}>{t("管理")}</button>
                      {!larkSnap?.staging && (
                        <button type="button" class="nx-btn sm ghost" disabled={testingBot} onClick={async () => {
                          setTestingBot(true);
                          try {
                            const r = await postResult<{ msg?: string }>("/api/lark/bots/test", { id: roleBot.id });
                            toast(r.ok ? (r.msg || t("测试卡已发到飞书，请点击卡片上的按钮验证回调")) : (r.msg || t("发送测试卡失败")), r.ok ? "info" : "bad");
                          } finally { setTestingBot(false); }
                        }}>{testingBot ? t("发送中…") : t("发测试卡")}</button>
                      )}
                    </>
                  ) : (
                    <>
                      <span class="nx-dim">{t("未绑定（绑定后可在飞书直接私聊该角色并接收该角色任务的审批/放行卡）")}</span>
                      {!archived && <button type="button" class="nx-btn sm" data-act="role-profile-lark-bind" onClick={() => setLarkBindOpen(true)}>{t("绑定飞书机器人")}</button>}
                    </>
                  )}
                </div>
              </dd></div>
            </dl>

            <div class="nx-rl-card-sub">
              <div class="nx-pane-sec">{t("职责边界")}</div>
              <div class="nx-rl-prose">{role.instructions || <span class="nx-dim">{t("还没写。写清「负责什么、不负责什么」，模型的回答会稳很多。")}</span>}</div>
            </div>

            <div class="nx-rl-card-sub">
              <div class="nx-pane-sec">{t("正式记忆（vault 里的 markdown 就是真相）")}</div>
              <div class="nx-chips nx-rl-doc-chips">
                {ROLE_DOCS.map((x) => <button key={x.key} type="button" class="nx-chip" onClick={() => openNote(roleDocPath(role, x.file))}>{t(x.title)}</button>)}
                {expert && role.primaryProject && PROJ_DOCS.map((x) => <button key={x.key} type="button" class="nx-chip" onClick={() => openNote(projectDocPath(role, x.file))}>{t(x.title)}</button>)}
              </div>
            </div>
          </div>

          {expert && role.primaryProject && projStatus && (
            <section class="nx-rl-block" id="nx-rl-status" aria-label={t("自动项目现状")}>
              <div class="nx-rl-sec-h">
                <div class="nx-rl-sec-title">
                  <span class="nx-rl-sec-bar" data-tone={projStatus.externallyEdited ? "warn" : undefined} aria-hidden="true" />
                  <h2>{t("自动项目现状")}</h2>
                  <span class="nx-tag mono">status.md</span>
                  {projStatus.externallyEdited && <span class="nx-tag" data-tone="warn">{t("外部已修改 · 已暂停覆写")}</span>}
                  {!projStatus.externallyEdited && projStatus.paused && <span class="nx-tag">{t("已暂停")}</span>}
                  {!projStatus.externallyEdited && !projStatus.paused && !projStatus.globalEnabled && <span class="nx-tag">{t("全局已关闭")}</span>}
                  {!projStatus.externallyEdited && projStatus.exists && projStatus.freshness === "fresh" && projStatus.asOf && (
                    <span class="nx-tag" data-tone="ok">{t("截至 {0}", projStatus.asOf)}</span>
                  )}
                  {!projStatus.externallyEdited && projStatus.exists && projStatus.freshness === "stale" && (
                    <span class="nx-tag">{t("截至 {0} · 可能过时", projStatus.asOf)}</span>
                  )}
                  {!projStatus.externallyEdited && projStatus.exists && projStatus.freshness === "expired" && (
                    <span class="nx-tag">{t("截至 {0} · 超 {1} 天未注入", projStatus.asOf, projStatus.expireDays || 30)}</span>
                  )}
                </div>
                <div class="nx-rl-status-acts">
                  <button type="button" class="nx-btn sm" disabled={statusBusy || busy} onClick={() => void refreshStatus(false)}>{statusBusy ? t("刷新中…") : t("立即刷新")}</button>
                  <button type="button" class="nx-btn sm ghost" disabled={statusBusy || busy} onClick={() => void toggleStatusPaused(!projStatus.paused)}>
                    {t(projStatus.paused ? "开启自动现状" : "暂停自动现状")}
                  </button>
                  {projStatus.exists && <button type="button" class="nx-btn sm ghost" onClick={() => openNote(projectDocPath(role, "status.md"))}>{t("查看 status.md")}</button>}
                  <button type="button" class="nx-btn sm ghost" onClick={() => openNote(projectDocPath(role, "README.md"))}>{t("编辑 README.md")}</button>
                </div>
              </div>
              <div class="nx-rl-panel-card nx-rl-block-body">
                <div class="nx-dim">{t("由系统基于主干已合入提交与近期收割记录自动维护（只读，不改动人工 README.md）；长期定位、架构与已知陷阱请在 README.md 维护。")}</div>
                {projStatus.externallyEdited && (
                  <div class="nx-rl-cand-conflict">
                    <strong>{t("检测到外部手工改动：")}</strong>
                    {t("已自动暂停覆写 status.md，避免盖掉你在 Obsidian 中的编辑。")}
                    <div class="nx-pane-acts">
                      <button type="button" class="nx-btn sm" disabled={statusBusy || busy} onClick={() => setAsk({
                        key: "status-force",
                        yes: "确认恢复自动生成",
                        text: t("用系统自动生成的最新版本覆盖 {0}/status.md？你在外部手工修改的内容会被替换。", slug),
                        run: () => api.refreshProjStatus(role.id, true),
                        okMsg: "已恢复自动生成",
                      })}>{t("恢复自动生成")}</button>
                    </div>
                  </div>
                )}
                {confirmFor("status-force")}
                {projStatus.exists && projStatus.preview
                  ? <pre class="nx-rl-status-preview">{projStatus.preview}</pre>
                  : <div class="nx-dim">{t("暂未生成 status.md（近 {0} 天有主干提交或收割记录时会自动生成，也可点右上角「立即刷新」）。", projStatus.expireDays || 30)}</div>}
              </div>
            </section>
          )}

          {expert && (
            <section class="nx-rl-block" id="nx-rl-pcands" aria-label={t("项目候选记忆")}>
              <div class="nx-rl-sec-h">
                <div class="nx-rl-sec-title">
                  <span class="nx-rl-sec-bar" data-tone={pcs.length > 0 ? "warn" : undefined} aria-hidden="true" />
                  <h2>{t("项目候选记忆")}</h2>
                  {pcs.length > 0 && <span class="nx-rl-sec-cnt mono" data-tone="warn">{pcs.length}</span>}
                </div>
                <span class="nx-rl-sec-hint">{t("晋升进 {0}/decisions.md · operations.md · README.md（## 已知陷阱）", slug)}</span>
              </div>
              <div class="nx-rl-panel-card nx-rl-block-body">
                <div class="nx-dim">{t("你自己开发记录里经原文证据核验且无冲突的决策会自动记入 decisions.md（见下方「最近自动记入」）；这里保留外部协作、对话提议、证据不严密或与已有决策冲突的候选，等你拍板。")}</div>
                {d.data?.projectCandidatesMsg && <div class="nx-alert" data-kind="warning">{d.data.projectCandidatesMsg}</div>}
                {pcs.length > 0 && (
                  <div class="nx-rl-pcbar">
                    <select class="nx-select" value={pcFilter} aria-label={t("按来源日期筛")} onChange={(e) => { setPcFilter((e.target as HTMLSelectElement).value as PcFilter); setSel(new Set()); }}>
                      <option value="all">{t("全部来源")}</option>
                      <option value="recent">{t("近 {0} 天来源", PC_RECENT_DAYS)}</option>
                      <option value="old">{t("更早来源（回填/积压）")}</option>
                    </select>
                    <label class="nx-check-l"><input type="checkbox" checked={pcView.length > 0 && selIds.length === pcView.length} onChange={(e) => setSel(new Set((e.target as HTMLInputElement).checked ? pcView.map((c) => c.id) : []))} /> {t("全选当前 {0} 条", pcView.length)}</label>
                    <div class="nx-rl-pcbar-acts">
                      <button type="button" class="nx-btn sm" disabled={!selIds.length || busy} onClick={() => setAsk({
                        key: "batch", tone: "primary", yes: "确认记入",
                        text: t("把选中的 {0} 条记入 {1}/decisions.md？完全一致的重复项会清理，疑似与已有决策冲突的会保留在待审列表供你逐条核对。", selIds.length, slug),
                        run: () => api.acceptProjBatch(role.id, selIds),
                        okMsg: "已记入",
                        after: (r) => {
                          const keep = new Set((r.conflicted || []).map((x) => x.id));
                          setSel(keep);
                          const acc = r.accepted ?? 0, dup = r.duplicates ?? 0, conf = r.conflicted?.length ?? 0, miss = r.missing?.length ?? 0;
                          if (conf > 0 || !r.ok || miss > 0) {
                            setBatchNote({
                              warn: true,
                              text: t("批量结果：记入 {0} 条，清理重复 {1} 条，保留冲突 {2} 条{3}", acc, dup, conf, miss ? t("，未找到 {0} 条", miss) : ""),
                            });
                          } else {
                            setBatchNote(null);
                          }
                        },
                      })}>{t("记入决策")}{selIds.length ? `（${selIds.length}）` : ""}</button>
                      <button type="button" class="nx-btn sm danger" disabled={!selIds.length || busy} onClick={() => setAsk({ key: "batch", yes: "确认丢弃",
                        text: t("丢弃选中的 {0} 条项目候选？候选文件会被删除，无法恢复（项目正式记忆不受影响）。", selIds.length), run: () => api.dismissProjBatch(role.id, selIds), okMsg: "已丢弃", after: () => { setSel(new Set()); setBatchNote(null); } })}>{t("丢弃所选")}{selIds.length ? `（${selIds.length}）` : ""}</button>
                    </div>
                  </div>
                )}
                {batchNote && <div class={batchNote.warn ? "nx-rl-cand-conflict" : "nx-dim"} role="status">{batchNote.text}</div>}
                {confirmFor("batch")}
                {pcView.length ? (
                  <ul class="nx-rl-cands">{pcView.map((c) => (
                    <li key={c.id} class="nx-rl-cand" data-cand={c.id}>
                      <label class="nx-rl-cand-t"><input type="checkbox" checked={sel.has(c.id)} aria-label={t("选中这条")} onChange={(e) => toggleSel(c.id, (e.target as HTMLInputElement).checked)} /><span>{c.text}</span></label>
                      {c.conflictsWith && (
                        <div class="nx-rl-cand-conflict" role="note" data-kind={c.conflictKind || "conflict"}>
                          <strong>{t(c.conflictKind === "exact" ? "已有相同决策" : "疑似与已有决策冲突")}</strong>
                          {c.conflictReason ? `（${c.conflictReason}）` : ""}：{c.conflictsWith}
                        </div>
                      )}
                      {c.evidence && <details class="nx-rl-ev"><summary>{t("原文证据")}</summary><div>{c.evidence}</div></details>}
                      <div class="nx-rl-cand-meta">
                        {c.kind && <span class="nx-tag">{t(CAND_KIND_LABEL[c.kind] || c.kind)}</span>}
                        {c.sourceType && <span class="nx-tag">{t(CAND_SOURCE_TYPE_LABEL[c.sourceType] || c.sourceType)}</span>}
                        <Source c={c} />
                        {c.sourceDate && <span class="nx-dim">· {t("来源日期 {0}", c.sourceDate)}</span>}
                      </div>
                      <div class="nx-pane-acts">
                        {projectTargets.value.map((tg) => <button key={tg} type="button" class="nx-btn sm" data-act="promote" data-target={tg} disabled={busy} onClick={() => promoteProj(c, tg)}>{t("晋升为{0}", t(PROJ_TARGET_LABEL[tg] || tg))}</button>)}
                        <button type="button" class="nx-btn sm danger" data-act="dismiss" disabled={busy} onClick={() => dismissProj(c)}>{t("丢弃")}</button>
                      </div>
                      {confirmFor(`pc:${c.id}`)}
                    </li>
                  ))}</ul>
                ) : pcs.length ? <div class="nx-dim">{t("这个筛选下没有候选。")}</div> : !d.data?.projectCandidatesMsg && <div class="nx-dim">{t("没有待审的项目候选。")}</div>}

                {autos.length > 0 && (
                  <details class="nx-rl-auto" open>
                    <summary>{t("最近自动记入的决策")} <span class="nx-tag">{autos.length}</span> <span class="nx-dim">{t("近 14 天，记错了就撤销")}</span></summary>
                    <ul class="nx-rl-cands">{autos.map((a) => (
                      <li key={a.id} class="nx-rl-cand">
                        <div>{a.text}</div>
                        <div class="nx-rl-cand-f"><span class="nx-dim">{a.source}{a.addedAt ? ` · ${formatTime(a.addedAt, "short")}` : ""}</span>
                          <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => setAsk({ key: `auto:${a.id}`, yes: "确认撤销", text: t("撤销这条自动记入的决策？会从 decisions.md 里删掉这一条（连同来源和证据行）。"), run: () => api.undoAuto(role.id, a.id), okMsg: "已撤销" })}>{t("撤销")}</button></div>
                        {confirmFor(`auto:${a.id}`)}
                      </li>
                    ))}</ul>
                  </details>
                )}
              </div>
            </section>
          )}

          <section class="nx-rl-block" aria-label={t("角色候选记忆")}>
            <div class="nx-rl-sec-h">
              <div class="nx-rl-sec-title">
                <span class="nx-rl-sec-bar" data-tone={cands.length > 0 ? "warn" : undefined} aria-hidden="true" />
                <h2>{t("角色候选记忆")}</h2>
                {cands.length > 0 && <span class="nx-rl-sec-cnt mono" data-tone="warn">{cands.length}</span>}
              </div>
              <span class="nx-rl-sec-hint">{t("人工晋升才进正式记忆")}</span>
            </div>
            <div class="nx-rl-panel-card nx-rl-block-body">
              {cands.length ? (
                <ul class="nx-rl-cands">{cands.map((c) => (
                  <li key={c.id} class="nx-rl-cand" data-cand={c.id}>
                    <div>{c.text}</div>
                    {c.evidence && <details class="nx-rl-ev"><summary>{t("原文证据")}</summary><div>{c.evidence}</div></details>}
                    <div><Source c={c} /></div>
                    <div class="nx-pane-acts">
                      {roleTargets.value.map((tg) => <button key={tg} type="button" class="nx-btn sm" disabled={busy} onClick={() => promoteRole(c, tg)}>{t("晋升为{0}", t(TARGET_LABEL[tg] || tg))}</button>)}
                      <button type="button" class="nx-btn sm danger" disabled={busy} onClick={() => dismissRole(c)}>{t("丢弃")}</button>
                    </div>
                    {confirmFor(`rc:${c.id}`)}
                  </li>
                ))}</ul>
              ) : <div class="nx-dim">{t("还没有候选。在对话里把 AI 的结论存为候选，会先落在这里等你确认。")}</div>}
            </div>
          </section>

          {roleShifts && (
            <section class="nx-rl-block" aria-label={t("定时职责")}>
              <div class="nx-rl-sec-h">
                <div class="nx-rl-sec-title">
                  <span class="nx-rl-sec-bar" aria-hidden="true" />
                  <h2>{t("定时职责（Shift）")}</h2>
                  {roleShifts.length > 0 && <span class="nx-rl-sec-cnt mono">{roleShifts.length}</span>}
                </div>
                <div class="nx-rl-sec-acts">
                  <button type="button" class="nx-link" onClick={() => navigate({ ...TODAY_CALENDAR })}>{t("查看日历 ›")}</button>
                  <button type="button" class="nx-link" onClick={() => navigate({ ...TODAY_CALENDAR, item: `shift:new:${role.id}` })}>{t("新建 Shift")}</button>
                </div>
              </div>
              {roleShifts.length ? (
                <div class="nx-rl-panel">
                  {roleShifts.map((s) => (
                    <div key={s.id} class="nx-rl-shift-row">
                      <div class="nx-rl-shift-info">
                        <strong>
                          <span>{s.name}</span>
                          <span class="nx-tag" data-tone={s.enabled ? "ok" : undefined}>{t(s.enabled ? "启用中" : "已停用")}</span>
                          {(s.state?.consecutiveErrors || 0) > 0 && <span class="nx-tag" data-tone="bad">{t("失败 {0} 次", s.state?.consecutiveErrors ?? 0)}</span>}
                        </strong>
                        <span class="nx-dim mono">
                          {shiftSchedText(s.schedule)}
                          {s.state?.nextRunAtMs ? ` · ${t("下次 {0}", formatTime(s.state.nextRunAtMs))}` : ""}
                        </span>
                      </div>
                      <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ ...TODAY_CALENDAR, item: `shift:edit:${s.id}` })}>{t("编辑")}</button>
                    </div>
                  ))}
                </div>
              ) : <div class="nx-rl-panel-card nx-dim">{t("该角色暂无绑定的定时职责。")}</div>}
            </section>
          )}

          {expert && !archived && <RoleObservations roleId={role.id} onOpen={(item) => navigate({ tab: "work", item, drawer: null, turn: null })} />}

          {mine && (
            <section class="nx-rl-block" aria-label={t("会话")}>
              <div class="nx-rl-sec-h">
                <div class="nx-rl-sec-title">
                  <span class="nx-rl-sec-bar" aria-hidden="true" />
                  <h2>{t("会话")}</h2>
                  {mine.length > 0 && <span class="nx-rl-sec-cnt mono">{mine.length}</span>}
                </div>
                {mine.length > 0 && <button type="button" class="nx-link" onClick={timeline}>{t("按时间线看 ›")}</button>}
              </div>
              {mine.length ? (
                <div class="nx-rl-panel">
                  {mine.map((s) => (
                    <button key={s.id} type="button" class="nx-rl-row nx-rl-sess-row" onClick={() => navigate({ tab: "work", item: s.id, drawer: null, turn: null })}>
                      <span class="nx-rl-row-main">
                        <span class="nx-rl-row-top">
                          <span class="nx-rl-row-name">{s.askTitle || s.title || s.id}</span>
                          {s.runnerState?.turn === "running" && <span class="nx-tag">{t("正在工作")}</span>}
                        </span>
                      </span>
                      <span class="nx-rl-row-meta">
                        <span class="nx-rl-meta-eng mono">{s.project ? `${s.project} · ` : ""}{ageText(s.lastAt, Date.now(), t)}</span>
                      </span>
                      <svg class="nx-rl-row-chev" viewBox="0 0 20 20" aria-hidden="true"><path d="m7.5 5 5 5-5 5" /></svg>
                    </button>
                  ))}
                </div>
              ) : <div class="nx-rl-panel-card nx-dim">{t("还没有会话。点「派任务给它」开一个。")}</div>}
            </section>
          )}
        </div>
      </div>
      {larkBindOpen && (
        <LazyLarkBotModal
          target={{ kind: "role", roleId: role.id }}
          targetName={role.name || role.id}
          editing={roleBot}
          onClose={() => setLarkBindOpen(false)}
        />
      )}
    </section>
  );
}
