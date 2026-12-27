// 指定目录派任务（地址 item=new:dir）：旧「派新任务」弹窗的全部字段与行为，移到中间栏。
// 目录（手输 / 浏览 / 最近目录）· 附加目录 · 角色（自动匹配 / 不用 / 指定；预览 /api/roles/resolve，跨项目提议、领域候选手选）·
// 任务描述 · 图片（W1a images.ts 同一条压缩流水线）/ 文件（/api/uploads）· 后台 / 引擎 / worktree · 模型 / 深度 / 权限（能力表 catalog.ts）。
// 引擎选择跟随 /api/state 的 activeEngine，目录与权限来自 dispatchDefaults；派发 → POST /api/work，被拒就把服务端原话摆在表单里（规则 9）。
// 方案论证（Vet）：按钮用当前目录 / 描述 / 引擎 / 点名的角色发起（vets/start.ts，import()），成了打开论证抽屉；
// 论证「带约束派发」结案时会把目录与完善后的描述预填进来（vets/prefill.ts），派出去了才把那条论证结案。
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { isRemoteSession } from "../desktop-bridge.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { daemonState } from "../state.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import type { RolePreview } from "../types.ts";
import { imageFits, prepareImage, type ComposerImage } from "../work/images.ts";
import { RoleAv } from "../roles/bits.tsx";
import { loadRoles, roles } from "../roles/store.ts";
import { capOf, caps, defaultProvider, dialogChoice, modelDisplayName, providerEfforts, PROVIDERS, providerEnabled, refreshCatalog } from "./catalog.ts";
import { DirPicker } from "./DirPicker.tsx";
import { ComposerQuota } from "../work/meters.tsx";
import { DraftHead } from "./Draft.tsx";
import { dirsKey, dispatchBody, MATCHING_MSG, PICK_MSG, pickCandidates, roleHint, roleOptions, roleSubmit, validateDispatch } from "./dispatch-model.ts";
import { addUploads, clearUploads, kb, removeUpload, uploadsFor } from "./uploads.ts";

type Proj = { name: string; dir: string };
const say = (m: [string, ...Array<string | number>] | []) => (m.length ? t(...(m as [string, ...Array<string | number>])) : "");

export function DispatchForm() {
  const d = (daemonState.value?.dispatchDefaults || {}) as { dir?: string; provider?: string; codex?: boolean; model?: string; effort?: string; permission?: string };
  const full = daemonState.value?.allowFullAccess === true;
  const remote = isRemoteSession();
  const c = caps.value;
  const [dir, setDir] = useState(d.dir || ""), [extra, setExtra] = useState<string[]>([]), [task, setTask] = useState("");
  const [bg, setBg] = useState(true), [worktree, setWorktree] = useState(true);
  // 新版 daemon 的「自动」由服务端结合角色解析。人手选前，草稿实时跟随侧栏。
  const active = daemonState.value?.activeEngine;
  const [selection, setSelection] = useState<{ provider: string; model?: string; effort?: string } | null>(null);
  const inherited = active ?? { ...d, provider: defaultProvider(c, d) };
  const requested = selection ?? inherited;
  const provider = providerEnabled(c, requested.provider) ? requested.provider : "";
  const ch = dialogChoice(c, provider, provider ? requested : {});
  const [perm, setPerm] = useState(d.permission && !(d.permission === "bypass" && !full) ? d.permission : "");
  const [choice, setChoice] = useState("auto"), [preview, setPreview] = useState<{ p: RolePreview | null; task: string; dirs: string; err: string }>({ p: null, task: "", dirs: "", err: "" });
  const [crossSkip, setCrossSkip] = useState<string[]>([]);
  const [images, setImages] = useState<ComposerImage[]>([]), [projects, setProjects] = useState<Proj[]>([]);
  const [picker, setPicker] = useState<"" | "dir" | "extra">(""), [busy, setBusy] = useState(false), [fail, setFail] = useState("");
  const up = useMemo(() => uploadsFor("work"), []);
  const imgInput = useRef<HTMLInputElement>(null), fileInput = useRef<HTMLInputElement>(null);
  const seq = useRef(0), timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), retries = useRef(0);

  useEffect(() => {
    void loadRoles();
    getJSON<Proj[]>("/api/projects").then((p) => { if (Array.isArray(p)) setProjects(p); }, () => { /* 没有最近目录也能手输 */ });
    // 目录刷新后按当前选择重画：选中的型号还有效就留着
    void refreshCatalog();
  }, []);
  const key = dirsKey(dir, extra, bg);
  /** 角色预览：目录 / 附加目录 / 后台开关一变就问（防抖），按描述匹配时描述变了也问；模型还没判完最多再问三次 */
  const ask = (delay: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      const dd = dir.trim(), mine = ++seq.current;
      if (!dd) { setPreview({ p: null, task: "", dirs: key, err: "" }); return; }
      const ex = bg ? extra.filter((x) => x !== dd) : [], tk = task.trim();
      if (tk !== preview.task || key !== preview.dirs) retries.current = 0;
      const r = await postResult<RolePreview>("/api/roles/resolve", { dir: dd, extraDirs: ex, task: tk });
      if (mine !== seq.current) return;
      if (!r.ok) { setPreview({ p: null, task: tk, dirs: key, err: r.msg || t("匹配角色失败") }); return; }
      setPreview({ p: r, task: tk, dirs: key, err: "" });
      if (r.auto?.pending && retries.current < 3) { retries.current++; ask(4000); }
    }, delay);
  };
  useEffect(() => { ask(dir.trim() ? 400 : 0); return () => clearTimeout(timer.current); }, [key]);
  useEffect(() => { if (preview.p?.auto?.by === "task") ask(800); }, [task]);

  const rl = roles.value || [];
  const ctx = { choice, preview: preview.p, previewTask: preview.task, previewDirs: preview.dirs, dirs: key };
  // 自动匹配已确定角色时可以预览其额度，不把预览结果写入提交参数。
  const resolvedRole = roleSubmit(ctx, task.trim());
  const roleId = "role" in resolvedRole ? (resolvedRole.role === "auto" ? preview.p?.auto?.roleId : resolvedRole.role) : undefined;
  const quota = provider ? { provider, model: ch.model } : rl.find(r => r.id === roleId)?.draftEngine;
  const hint = preview.err ? { text: preview.err, tone: "warn" as const } : roleHint(ctx, rl, !!dir.trim(), t);
  const cands = pickCandidates(ctx);
  const cross = choice === "auto" && preview.p?.cross && !crossSkip.includes(preview.p.cross.slugs.join("+")) ? preview.p.cross : null;

  /** 点名一个角色：它登记了工作目录就替人填好（第一个主目录、其余附加）；领域角色不绑目录，主目录已填就不改 */
  const choose = (v: string) => {
    setChoice(v);
    const r = rl.find((x) => x.id === v), dirs = (r?.dirs || []).filter(Boolean);
    if (!r || !dirs.length || (r.origin === "domain" && dir.trim())) return;
    setDir(dirs[0]);
    if (bg) setExtra(dirs.slice(1)); else if (dirs.length > 1) toast(t("terminal 模式不支持附加目录，只填了主目录"));
  };
  const addExtra = (v: string) => {
    const x = v.trim(); if (!x) return;
    if (x === dir.trim()) { toast(t("附加目录不能和主目录相同"), "bad"); return; }
    if (!extra.includes(x)) setExtra([...extra, x]);
  };
  const createCross = async () => {
    if (!cross) return;
    const r = await postResult<{ msg?: string; role?: { id: string } }>("/api/roles/cross", { dirs: cross.dirs });
    toast(t(r.msg || (r.ok ? "已建角色" : "没建成")), r.ok ? "info" : "bad");
    if (!r.ok) return;
    await loadRoles();
    if (r.role?.id) setChoice(r.role.id);
    ask(0);
  };
  const addImages = async (files: File[]) => {
    for (const f of files) {
      const r = await prepareImage(f);
      if (!r.ok) { toast(say(r.msg), "bad"); continue; }
      setImages((cur) => { const bad = imageFits(cur, r.image.size); if (bad.length) { toast(say(bad), "bad"); return cur; } return [...cur, r.image]; });
    }
  };
  const isImg = (f: File) => f.type.startsWith("image/") || /\.hei[cf]$/i.test(f.name);
  const takeFiles = (files: File[]) => { const im = files.filter(isImg), rest = files.filter((f) => !isImg(f)); if (im.length) void addImages(im); if (rest.length) void addUploads(up, rest); };

  const submit = async () => {
    setFail("");
    if (up.uploading.value > 0) { toast(t("文件还在上传，请稍候"), "bad"); return; }
    const activeModelDiffers = !!active && !!ch.model && ch.model !== (active.model || "");
    const activeEffortDiffers = !!active && !!ch.effort && ch.effort !== (active.effort || "");
    const explicit = provider && (selection || !active || activeModelDiffers || activeEffortDiffers);
    const fields = {
      dir, task, extraDirs: bg ? extra : [], bg, worktree, permission: perm, images,
      provider: explicit ? provider : "", model: explicit ? ch.model : "", effort: explicit ? ch.effort : "",
      uploadScope: up.files.value.length ? up.scope : undefined,
    };
    const bad = validateDispatch({ ...fields, extraDirs: extra }, ch.efforts);
    if (bad) { toast(t(bad), "bad"); return; }
    const rs = roleSubmit(ctx, task.trim());
    if ("block" in rs) { toast(t(rs.block), "bad"); if (rs.block !== PICK_MSG) ask(0); return; }
    setBusy(true);
    const body = dispatchBody(fields, rs.role);
    const r = await postResult<{ msg?: string; task?: { id: string } }>("/api/work",
      (selection || activeModelDiffers || activeEffortDiffers) && provider ? { ...body, model: ch.model, effort: ch.effort } : body);
    setBusy(false);
    if (!r.ok) { setFail(r.msg || t("派发失败")); toast(t(r.msg || "派发失败"), "bad"); return; }
    toast(r.msg || t("已派发"));
    setTask(""); setSelection(null); setImages([]); clearUploads(up);
    navigate(r.task?.id ? { item: r.task.id, view: "chat", turn: null } : { item: null }, { replace: true });
    void refreshWork();
  };

  const opts = roleOptions(rl), files = up.files.value, uploading = up.uploading.value;
  const recentDirs = projects.slice(0, 12);
  return (
    <section class="nx-item nx-dispatch" aria-labelledby="nx-item-title">
      <DraftHead name={t("指定目录派任务")} sub={t("自己选目录、引擎和模型，派一个任务")} av={<RoleAv name="⌂" kind="dir" size={36} />} />
      <div class="nx-scroll">
        <form class="nx-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}
          onDragOver={(e) => { if (e.dataTransfer?.types.includes("Files")) e.preventDefault(); }}
          onDrop={(e) => { const fs = [...(e.dataTransfer?.files || [])]; if (fs.length) { e.preventDefault(); takeFiles(fs); } }}>
          <label class="nx-f-label" for="nx-w-dir">{t("项目目录")}</label>
          <div class="nx-f-row">
            <input id="nx-w-dir" class="nx-search mono" value={dir} placeholder="~/workspace/some-repo" spellcheck={false} list="nx-w-dirs" onInput={(e) => setDir((e.target as HTMLInputElement).value)} />
            <button type="button" class="nx-btn" onClick={() => setPicker("dir")}>{t("浏览…")}</button>
          </div>
          <datalist id="nx-w-dirs">{projects.map((p) => <option key={p.dir} value={p.dir} />)}</datalist>
          {recentDirs.length > 0 && <div class="nx-chips" aria-label={t("最近目录")}>{recentDirs.map((p) => <button key={p.dir} type="button" class="nx-chip" data-on={p.dir === dir.trim() ? "true" : undefined} title={p.dir} onClick={() => setDir(p.dir)}>{p.name || p.dir}</button>)}</div>}

          <div class="nx-f-label">{t("附加目录（可选）")}<span class="nx-dim">{bg ? t("后台 agent 可同时读写多个项目") : t("terminal 模式不支持")}</span></div>
          <div class="nx-chips">
            {extra.map((x, i) => <span key={x} class="nx-chip nx-chip-x" title={x}>{x.split("/").filter(Boolean).at(-1) || x}<button type="button" aria-label={t("移除附加目录：{0}", x)} onClick={() => setExtra(extra.filter((_, j) => j !== i))}>✕</button></span>)}
            <button type="button" class="nx-chip" disabled={!bg} onClick={() => setPicker("extra")}>＋ {t("添加")}</button>
          </div>

          <label class="nx-f-label" for="nx-w-role">{t("角色")}</label>
          <div class="nx-f-row">
            <select id="nx-w-role" class="nx-select" value={choice} onChange={(e) => choose((e.target as HTMLSelectElement).value)} aria-label={t("接这个任务的角色")}>
              <option value="auto">{t("自动匹配（推荐）")}</option>
              {opts.map((g) => <optgroup key={g.label} label={t(g.label)}>{g.roles.map((r) => <option key={r.id} value={r.id}>{r.name || r.id}</option>)}</optgroup>)}
              <option value="none">{t("不用角色")}</option>
            </select>
            <span class="nx-role-hint" data-tone={hint.tone || undefined}>{t(hint.text)}</span>
          </div>
          {cands.length > 0 && <div class="nx-chips">{cands.map((x) => <button key={x.id} type="button" class="nx-btn sm" onClick={() => choose(x.id)}>{x.name || x.id}</button>)}<button type="button" class="nx-btn sm ghost" onClick={() => choose("none")}>{t("不用角色")}</button></div>}
          {cross && (
            <div class="nx-callout">
              {cross.possible ? <>
                <div>{t("这次任务跨了 {0} 个项目（{1}），还没有角色同时管它们。要建一个能同时读这几个项目记忆的角色来接吗？", cross.labels.length, cross.labels.join("、"))}</div>
                <div class="nx-chips"><button type="button" class="nx-btn sm" onClick={() => void createCross()}>{t("建「{0}」并由它接手", cross.name)}</button>
                  <button type="button" class="nx-btn sm ghost" onClick={() => setCrossSkip([...crossSkip, cross.slugs.join("+")])}>{t("不用，只带主项目的")}</button></div>
              </> : <div class="nx-dim">{t("{0}，这次只带主项目的记忆", cross.reason)}</div>}
            </div>
          )}

          <label class="nx-f-label" for="nx-w-task">{t("任务描述")}</label>
          <textarea id="nx-w-task" class="nx-textarea" rows={5} value={task} placeholder={t("修复登录页闪退…（可粘贴 / 拖入图片或文件，仅后台任务）")}
            onInput={(e) => setTask((e.target as HTMLTextAreaElement).value)}
            onPaste={(e) => { const fs = [...(e.clipboardData?.items || [])].filter((it) => it.kind === "file").map((it) => it.getAsFile()).filter((f): f is File => !!f); if (fs.length) { e.preventDefault(); takeFiles(fs); } }} />
          {(images.length > 0 || files.length > 0 || uploading > 0) && (
            <div class="nx-thumbs nx-f-att">
              {images.map((im, i) => <span class="nx-thumb" key={`i${i}`}><img src={`data:${im.media_type};base64,${im.data}`} alt="" /><button type="button" aria-label={t("移除")} onClick={() => setImages(images.filter((_, j) => j !== i))}>✕</button></span>)}
              {files.map((f) => <span key={f.name} class="nx-chip nx-chip-x nx-file-chip" title={f.name}><span class="nx-file-name">{f.name}</span> <span class="nx-dim">{kb(f.bytes)}</span><button type="button" aria-label={t("移除 {0}", f.name)} onClick={() => void removeUpload(up, f.name)}>✕</button></span>)}
              {uploading > 0 && <span class="nx-chip nx-dim">{t("正在上传 {0} 个文件…", uploading)}</span>}
            </div>
          )}
          <div class="nx-f-row nx-dim">
            <button type="button" class="nx-btn sm ghost" onClick={() => imgInput.current?.click()}>{t("添加图片")}</button>
            <button type="button" class="nx-btn sm ghost" onClick={() => fileInput.current?.click()}>{t("添加文件")}</button>
            <span>{t("图片直接进消息；文件落盘后把路径交给 agent（terminal 模式不授权目录）")}</span>
          </div>
          <input ref={imgInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif" multiple hidden onChange={(e) => { const el = e.target as HTMLInputElement; void addImages([...(el.files || [])]); el.value = ""; }} />
          <input ref={fileInput} type="file" multiple hidden onChange={(e) => { const el = e.target as HTMLInputElement; void addUploads(up, [...(el.files || [])]); el.value = ""; }} />

          <div class="nx-f-grid">
            <label class="nx-check-l"><input type="checkbox" checked={remote ? true : bg} disabled={remote} onChange={(e) => { const v = (e.target as HTMLInputElement).checked; setBg(v); if (!v && extra.length) { setExtra([]); toast(t("terminal 模式已清除附加目录")); } }} /> {t("后台运行")}</label>
            <label class="nx-check-l"><input type="checkbox" checked={worktree} onChange={(e) => setWorktree((e.target as HTMLInputElement).checked)} /> {t("worktree 隔离")}</label>
            <label class="nx-field">{t("引擎")}<select class="nx-select" value={provider} onChange={(e) => { const provider = e.currentTarget.value; setSelection(provider ? { provider } : null); }}>
              <option value="">{t("跟随全局默认")}</option>{PROVIDERS.filter((p) => providerEnabled(c, p)).map((p) => <option key={p} value={p}>{p}</option>)}</select></label>
            <label class="nx-field">{t("模型")}<select class="nx-select" disabled={!provider || (!ch.model && !capOf(c, provider).models.length)} value={ch.model} onChange={(e) => {
              const nextModel = e.currentTarget.value;
              const nextEffs = providerEfforts(c, provider, nextModel);
              setSelection({ provider, model: nextModel, ...(ch.effort && nextEffs.includes(ch.effort) ? { effort: ch.effort } : {}) });
            }}>
              {!provider ? <option value="">{t("未指定")}</option>
                : !ch.model && !capOf(c, provider).models.length ? <option value="">{t("未检测到可用模型")}</option>
                : !ch.model ? <option value="" disabled>{t("未指定")}</option> : null}
              {[...ch.customModel, ...capOf(c, provider).models].map((m) => <option key={m} value={m}>{modelDisplayName(c, provider, m)}</option>)}</select></label>
            <label class="nx-field">{t("思考深度")}<select class="nx-select" disabled={!provider || !ch.efforts.length} value={ch.effort} onChange={(e) => setSelection({ provider, model: ch.model, effort: e.currentTarget.value })}>
              {!provider ? <option value="">{t("未指定")}</option>
                : !ch.efforts.length ? <option value="">{t("无档位")}</option>
                : !ch.effort ? <option value="" disabled>{t("未指定")}</option> : null}
              {ch.efforts.map((m) => <option key={m} value={m}>{m}</option>)}</select></label>
            <label class="nx-field">{t("权限")}<select class="nx-select" value={perm} onChange={(e) => setPerm((e.target as HTMLSelectElement).value)}>
              <option value="">{t(full && d.permission !== "safe" ? "默认（全部放行）" : "默认（要审批）")}</option>{full && <option value="bypass">{t("全部放行（bypass）")}</option>}<option value="safe">{t("需要审批（safe）")}</option></select></label>
          </div>
          <div class="nx-dim">{remote ? t("远程客户端仅支持后台运行（默认 worktree 隔离）") : t("后台任务默认 worktree 隔离；terminal 模式会在本机拉起终端窗口")}</div>
          {fail && <div class="nx-alert" data-kind="error" role="alert">{t("没派出去：{0}", fail)}</div>}
          <div class="nx-f-acts">
            {(bg || remote) && quota && <ComposerQuota provider={quota.provider} model={quota.model} showProvider={!provider} />}
            <button type="button" class="nx-btn ghost" onClick={() => navigate({ item: null })}>{t("取消")}</button>
            <button type="submit" class="nx-btn primary" disabled={busy || uploading > 0}>{t(busy ? "派发中…" : "派发")}</button>
          </div>
          {preview.p?.auto?.by === "task" && preview.task !== task.trim() && <div class="nx-dim">{t(MATCHING_MSG)}</div>}
        </form>
      </div>
      {picker && <DirPicker start={dir.trim() || null} onClose={() => setPicker("")} onPick={(p) => { if (picker === "dir") setDir(p); else addExtra(p); setPicker(""); }} />}
    </section>
  );
}
