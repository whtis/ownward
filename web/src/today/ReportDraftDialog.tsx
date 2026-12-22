// 报告草稿审阅弹窗（如 work-daily-curator 产出的日会周表草稿）：
// 默认展示安全渲染的 Markdown 预览（含差异表、昨日结果与今日计划），可随时切换到编辑原文；
// 写入飞书文档仅由用户显式点击「写入飞书」触发（红线 4），点击后直接执行并在核验成功后自动收口。
import { signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { mdHtml, safeUrl } from "../conversation/md.ts";
import { closeModalDialog, DialogCloseButton, openModalDialog, useBackdropClose } from "../dialog.tsx";
import { t } from "../i18n.ts";
import { navigate, route } from "../router.ts";
import { toast } from "../state/toast.ts";
import { formatTime } from "../time.ts";
import type { ReportDraftDetailView } from "../types.ts";
import { openLocalFile, parseLocalLineAttr } from "../work/local-file-modal.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { loadToday } from "./store.ts";

type Ctx = { draft: ReportDraftDetailView };
const ctx = signal<Ctx | null>(null);

export async function openReportDraft(jobId: string, date: string): Promise<boolean> {
  try {
    const res = await getJSON<{ ok?: boolean; draft?: ReportDraftDetailView; msg?: string }>(
      `/api/report-drafts/${encodeURIComponent(jobId)}/${encodeURIComponent(date)}`,
    );
    if (!res?.ok || !res.draft) {
      toast(res?.msg || t("找不到该草稿"), "bad");
      return false;
    }
    ctx.value = { draft: res.draft };
    return true;
  } catch (e) {
    toast(String((e as Error)?.message || t("读取草稿失败")), "bad");
    return false;
  }
}

export function closeReportDraft() {
  ctx.value = null;
  if (route.value.tab === "today" && route.value.draft) {
    navigate({ draft: null }, { replace: true });
  }
}

export function ReportDraftDialog() {
  const c = ctx.value;
  const ref = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [text, setText] = useState("");
  const [savedText, setSavedText] = useState("");
  const [stamp, setStamp] = useState<{ text: string; bad?: boolean }>({ text: "" });
  const [busy, setBusy] = useState(false);
  const backdrop = useBackdropClose(ref, closeReportDraft, busy);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (c) {
      setMode("preview");
      setText(c.draft.content || "");
      setSavedText(c.draft.content || "");
      setStamp({ text: "" });
      openModalDialog(d);
    } else {
      closeModalDialog(d);
    }
  }, [c]);
  useEffect(() => { const d = ref.current; return () => { if (d) closeModalDialog(d); }; }, []);

  const dirty = text !== savedText;

  const save = async (): Promise<boolean> => {
    if (!c) return false;
    if (!dirty) return true;
    setBusy(true);
    try {
      const r = await postResult<{ draft?: ReportDraftDetailView; msg?: string }>(
        `/api/report-drafts/${encodeURIComponent(c.draft.jobId)}/${encodeURIComponent(c.draft.date)}`,
        { content: text },
      );
      if (r.ok) {
        setSavedText(text);
        setStamp({ text: t("已保存 {0}", formatTime(Date.now(), "time")) });
        await loadToday({ quiet: true });
        return true;
      }
      setStamp({ text: r.msg || t("保存失败"), bad: true });
      toast(r.msg || t("保存失败"), "bad");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const approveWrite = async () => {
    if (!c || busy) return;
    if (dirty && !(await save())) return;
    setBusy(true);
    try {
      const r = await postResult<{ taskId?: string; msg?: string }>(
        `/api/report-drafts/${encodeURIComponent(c.draft.jobId)}/${encodeURIComponent(c.draft.date)}/approve`,
        {},
      );
      toast(r.ok ? (r.msg || t("已开始写入飞书，完成后自动收口")) : (r.msg || t("派发失败")), r.ok ? "info" : "bad");
      if (r.ok) {
        closeReportDraft();
        await loadToday({ quiet: true });
      }
    } finally {
      setBusy(false);
    }
  };

  const skip = async () => {
    if (!c || busy) return;
    setBusy(true);
    try {
      const r = await postResult<{ msg?: string }>(
        `/api/report-drafts/${encodeURIComponent(c.draft.jobId)}/${encodeURIComponent(c.draft.date)}/skip`,
        {},
      );
      toast(r.ok ? (r.msg || t("已跳过本次草稿")) : (r.msg || t("操作失败")), r.ok ? "info" : "bad");
      if (r.ok) {
        closeReportDraft();
        await loadToday({ quiet: true });
      }
    } finally {
      setBusy(false);
    }
  };

  const docUrl = c ? safeUrl(c.draft.docUrl) : "";

  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      class="nx-dialog nx-td-draft"
      aria-labelledby="nx-td-draft-title"
      {...backdrop}
      onCancel={(e) => { e.preventDefault(); if (!busy) closeReportDraft(); }}
    >
      {c && (
        <>
          <div class="nx-dialog-head">
            <b id="nx-td-draft-title">{c.draft.title}</b>
            <div class="nx-td-draft-head-acts">
              <div class="nx-segctl" role="group" aria-label={t("草稿视图")}>
                <button type="button" data-on={mode === "preview" ? "true" : undefined} aria-pressed={mode === "preview"} onClick={() => setMode("preview")}>{t("预览")}</button>
                <button type="button" data-on={mode === "edit" ? "true" : undefined} aria-pressed={mode === "edit"} onClick={() => setMode("edit")}>{t("编辑")}</button>
              </div>
              <DialogCloseButton disabled={busy} onClick={closeReportDraft} />
            </div>
          </div>
          <div class="nx-td-draft-body">
            {c.draft.diffSummary && <div class="nx-td-draft-meta">{c.draft.diffSummary}</div>}
            {c.draft.lastError && <div class="nx-td-err">{c.draft.lastError}</div>}
            {mode === "preview" ? (
              <div
                class="nx-td-draft-preview nx-md"
                onClick={(e) => {
                  const el = (e.target as HTMLElement | null)?.closest?.<HTMLElement>("button.nx-local-file[data-local-file]");
                  if (!el?.dataset.localFile) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const { lineStart, lineEnd } = parseLocalLineAttr(el.dataset.localLine);
                  openLocalFile(el.dataset.localFile, { label: el.querySelector(".nx-lf-name")?.textContent?.trim() || undefined, lineStart, lineEnd, modal: true });
                }}
                dangerouslySetInnerHTML={{ __html: mdHtml(text) }}
              />
            ) : (
              <textarea
                class="nx-td-draft-text"
                aria-label={t("草稿正文")}
                value={text}
                disabled={busy}
                onInput={(e) => {
                  setText((e.currentTarget as HTMLTextAreaElement).value);
                  setStamp({ text: t("有未保存修改") });
                }}
              />
            )}
          </div>
          <div class="nx-dialog-foot nx-td-draft-foot">
            <div class="nx-td-acts">
              {stamp.text && <span class="nx-dim" data-bad={stamp.bad ? "true" : undefined} role="status">{stamp.text}</span>}
              {docUrl && <a class="nx-btn sm ghost" href={safeUrl(c.draft.docUrl)} target="_blank" rel="noopener">{t("打开原文档")}</a>}
              {c.draft.sourceTaskId && (
                <button type="button" class="nx-btn sm ghost" onClick={() => { closeReportDraft(); navigate({ tab: "work", item: c.draft.sourceTaskId! }); }}>
                  {t("查看生成记录")}
                </button>
              )}
              {c.draft.writeTaskId && (c.draft.status === "writing" || !!c.draft.lastError) && (
                <button type="button" class="nx-btn sm ghost" onClick={() => { closeReportDraft(); navigate({ tab: "work", item: c.draft.writeTaskId! }); }}>
                  {t("查看写入任务")}
                </button>
              )}
              <span class="nx-spacer" />
              <ConfirmButton cls="nx-btn ghost" disabled={busy || c.draft.status === "writing"} label={t("跳过本次")} ask={t("已手动填过或本期不写了？")} onConfirm={skip} />
              {dirty && (
                <button type="button" class="nx-btn" disabled={busy} onClick={() => void save()}>{t("保存草稿")}</button>
              )}
              {c.draft.status === "writing" ? (
                <span class="nx-dim" role="status">{t("正在写入飞书，完成后自动收口")}</span>
              ) : c.draft.status === "written" && !dirty ? (
                <span class="nx-dim" role="status">{t("已写入飞书")}</span>
              ) : (
                <button type="button" class="nx-btn primary" disabled={busy} onClick={() => void approveWrite()}>
                  {busy ? t("写入中…") : c.draft.lastError ? t("重试写入飞书") : t("写入飞书")}
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </dialog>
  );
}
