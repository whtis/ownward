// 派发：派发默认值、Worktree（保留天数 + 清理工具）、高级里的卡住巡检 / 上下文压缩 / 自动放行 / Worktree 根目录（placement.ts BLOCKS.dispatch）。
// Worktree 清理（旧 web/system.js loadWorktrees 的移植）：后台编码任务的隔离目录只增不减，这里看清单并清理。2026-11-09 重排前是单独一节，现在是「派发 → Worktree」块里的工具。
// 口径见 src/worktrees.ts：删目录不删分支，会一起没的只有未提交改动和被 gitignore 忽略的本地文件。清单要对每个目录跑 du，展开才拉。
import { useState } from "preact/hooks";
import { postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { toast } from "../state/toast.ts";
import { ageText } from "../time.ts";
import { askConfirm } from "./Confirm.tsx";
import { Failed, KV, Loading } from "./bits.tsx";
import { Blocks } from "./ControlFields.tsx";
import { rawGet } from "./net.ts";
import type { WorktreeEntry, WorktreesReply } from "./types.ts";

export const gb = (kb: number) => kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)}G` : `${Math.round(kb / 1024)}M`;
const LABEL: Record<string, string> = { busy: "运行中", dirty: "有未提交改动", unmerged: "未落地", orphan: "游离目录", clean: "可清理" };
const tr = (k: string, ...a: (string | number)[]) => t(k, ...a);

export function DispatchSection() {
  return <Blocks sec="dispatch" slots={{ worktrees: <WorktreeCleanup /> }} />;
}

function WorktreeCleanup() {
  const [open, setOpen] = useState(false), [r, setR] = useState<WorktreesReply | null | undefined>(undefined), [err, setErr] = useState(""), [busy, setBusy] = useState("");
  const load = async () => {
    setR(undefined);
    const x = await rawGet<WorktreesReply>("/api/worktrees");
    if (x.ok && x.body?.ok) { setR(x.body); setErr(""); } else { setR(null); setErr(x.body?.msg || x.message || t("无法读取 worktree 清单")); }
  };
  const remove = async (body: { names?: string[]; states?: string[]; force?: boolean }, key: string) => {
    setBusy(key);
    const res = await postResult<{ msg?: string; results?: { ok: boolean; msg?: string }[] }>("/api/worktrees/remove", body);
    setBusy("");
    toast(res.ok ? (body.names?.length === 1 ? res.results?.[0]?.msg : undefined) || res.msg || t("已提交") : res.msg, res.ok ? "info" : "bad");
    void load();
  };
  const clean = r?.entries.filter((e) => e.state === "clean") || [], cleanKb = clean.reduce((s, e) => s + e.sizeKb, 0);
  const one = async (e: WorktreeEntry) => {
    const force = !e.removable;
    if (!await askConfirm({ title: force ? t("强制删除 {0}？", e.name) : t("清理 {0}？", e.name), body: force ? t("未提交改动会一起没。") : t("分支保留。"), ok: force ? t("强制删除") : t("清理"), danger: force })) return;
    void remove({ names: [e.name], force }, e.name);
  };
  const all = async () => {
    if (!await askConfirm({ title: t("清理 {0} 个「可清理」worktree（{1}）？", clean.length, gb(cleanKb)), body: t("分支保留，有未提交改动的目录不动。"), ok: t("清理") })) return;
    void remove({ states: ["clean"] }, "all");
  };
  return (
    <div class="nx-set-wt">
      {!open ? <button type="button" class="nx-btn sm" onClick={() => { setOpen(true); void load(); }}>{t("展开清单（要算目录大小，稍慢）")}</button>
        : r === undefined ? <Loading text="正在统计目录大小…" />
        : r === null ? <Failed text={err} retry={() => void load()} />
        : <>
          <KV k="目录"><span class="mono nx-set-ellipsis" title={r.root}>{r.root}</span></KV>
          <KV k="合计">{t("{0} 个 · {1}", r.entries.length, gb(r.totalKb))}</KV>
          <KV k="自动清理">{r.retentionDays ? t("{0} 天没动过就删（只删「可清理」）", r.retentionDays) : t("关闭（config dispatch.worktreeRetentionDays）")}</KV>
          <div class="nx-set-acts"><button type="button" class="nx-btn sm" disabled={!clean.length || !!busy} onClick={() => void all()}>{busy === "all" ? t("清理中…") : t("一键清理 {0} 个可清理项（{1}）", clean.length, gb(cleanKb))}</button>
            <button type="button" class="nx-btn sm ghost" onClick={() => void load()}>{t("刷新")}</button></div>
          <p class="nx-dim">{t("会一起没的是未提交改动和被 gitignore 忽略的本地文件（node_modules、构建产物、dev config.json）。")}</p>
          {!r.entries.length ? <div class="nx-dim">{t("{0} 下没有 worktree", r.root)}</div> : (
            <ul class="nx-set-list">{r.entries.map((e) => (
              <li key={e.name} data-state={e.state}>
                <span class="nx-tag" data-tone={e.state === "dirty" ? "bad" : e.state === "unmerged" || e.state === "orphan" ? "warn" : undefined}>{t(LABEL[e.state] || e.state)}</span>
                <b class="mono">{e.name}</b>
                <span class="nx-dim mono">{gb(e.sizeKb)} · {ageText(e.lastActiveAt, Date.now(), tr)}</span>
                <span class="nx-dim">{e.branch ? `${e.branch} · ` : ""}{e.reason}</span>
                {e.tasks.length > 0 && <span class="nx-dim nx-set-clamp">{e.tasks.map((x) => `${x.id} ${x.title}`).join(" · ")}</span>}
                {e.state !== "busy" && <button type="button" class={`nx-btn sm ${e.removable ? "ghost" : "danger"}`} disabled={busy === e.name} onClick={() => void one(e)}>{e.removable ? t("清理") : t("强制清理")}</button>}
              </li>
            ))}</ul>
          )}
        </>}
    </div>
  );
}
