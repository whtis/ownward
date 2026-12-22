// 可复用本地文件预览与操作视图：同时承载「右侧多标签分栏」与「弹窗回退（如弹层内点击 file://）」。
// 支持 Markdown 渲染/源码、JSON 格式化/原文、行号定位与点选行引用到输入框、位图预览、压缩包/二进制下载与访达定位。
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { DialogCloseButton } from "../dialog.tsx";
import { isRemoteSession } from "../desktop-bridge.ts";
import { t } from "../i18n.ts";
import { formatFileLineQuote } from "../side-pane/model.ts";
import { toast } from "../state/toast.ts";
import { formatTime } from "../time.ts";
import { Md } from "./bits.tsx";
import { OutputFileSave } from "./OutputFileSave.tsx";
import {
  copyLocalFilePath,
  downloadLocalFile,
  fetchLocalFileApi,
  formatFileBytes,
  isWinHost,
  openLocalFileExternal,
  revealLocalFile,
  type LocalFileKind,
  type LocalFilePreviewDto,
} from "./local-file-state.ts";

const MAX_NUMBERED_LINES = 8000;

export function LocalFileKindIcon({ kind }: { kind: LocalFileKind }) {
  switch (kind) {
    case "markdown":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 2.75h5.5L15.25 6.5v10a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3.75a1 1 0 0 1 1-1Z" /><path d="M11.5 2.75V6.5h3.75M7.5 10.5h5M7.5 13.5h3.5" /></svg>;
    case "json":
    case "text":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7.25 6.5 3.75 10l3.5 3.5M12.75 6.5 16.25 10l-3.5 3.5M11.25 5.25 8.75 14.75" /></svg>;
    case "archive":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 4.5h12a1 1 0 0 1 1 1v2H3v-2a1 1 0 0 1 1-1ZM4.5 7.5h11v7.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V7.5ZM8.5 10.75h3" /></svg>;
    case "image":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3.25" y="4.25" width="13.5" height="11.5" rx="1.5" /><path d="M3.5 13.5 7.5 9.75l3 2.75 2-1.75 4 3.25" /><circle cx="7.25" cy="7.5" r=".75" fill="currentColor" stroke="none" /></svg>;
    case "directory":
      return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.25 5.5a1.5 1.5 0 0 1 1.5-1.5h3.6l1.7 1.75h5.2a1.5 1.5 0 0 1 1.5 1.5v7.25a1.5 1.5 0 0 1-1.5 1.5H4.75a1.5 1.5 0 0 1-1.5-1.5V5.5Z" /></svg>;
    default:
      return <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 2.75h5.5L15.25 6.5v10a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3.75a1 1 0 0 1 1-1Z" /><path d="M11.5 2.75V6.5h3.75" /></svg>;
  }
}

async function copyQuoteFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand?.("copy") === true;
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function CodeLines({
  text,
  lineStart,
  lineEnd,
  jumpSeq,
  selRange,
  onSelectLine,
}: {
  text: string;
  lineStart?: number;
  lineEnd?: number;
  jumpSeq?: number;
  selRange: { start: number; end: number } | null;
  onSelectLine?: (lineNo: number, extend: boolean) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => text.replace(/\r\n?/g, "\n").split("\n"), [text]);

  useEffect(() => {
    if (!lineStart || !wrapRef.current) return;
    const hit = wrapRef.current.querySelector<HTMLElement>(`[data-line="${lineStart}"]`);
    hit?.scrollIntoView?.({ block: "center" });
  }, [lineStart, jumpSeq, text]);

  if (lines.length > MAX_NUMBERED_LINES) {
    return <pre class="nx-lf-pre">{text}</pre>;
  }

  return (
    <div ref={wrapRef} class="nx-lf-code" role="region" aria-label={t("文件内容")}>
      {lines.map((line, idx) => {
        const no = idx + 1;
        const hi = lineStart !== undefined && no >= lineStart && no <= (lineEnd ?? lineStart);
        const sel = selRange !== null && no >= selRange.start && no <= selRange.end;
        return (
          <div
            key={no}
            class="nx-lf-cline"
            data-line={no}
            data-hi={hi ? "true" : undefined}
            data-sel={sel ? "true" : undefined}
          >
            {onSelectLine ? (
              <button
                type="button"
                class="nx-lf-gutter nx-lf-gutter-btn mono"
                data-line-pick={no}
                aria-pressed={sel}
                title={t("点击选中第 {0} 行（Shift+点击选范围），用于引用到对话", no)}
                onClick={(e) => onSelectLine(no, e.shiftKey)}
              >
                {no}
              </button>
            ) : (
              <span class="nx-lf-gutter mono" aria-hidden="true">{no}</span>
            )}
            <span class="nx-lf-ctext mono">{line || " "}</span>
          </div>
        );
      })}
    </div>
  );
}

export interface LocalFileViewProps {
  path: string;
  label?: string;
  output?: boolean;
  lineStart?: number;
  lineEnd?: number;
  jumpSeq?: number;
  embedded?: boolean;
  dialogTitleId?: string;
  onDialogClose?: () => void;
}

export function LocalFileView({
  path,
  label,
  output,
  lineStart: propLineStart,
  lineEnd: propLineEnd,
  jumpSeq = 0,
  embedded = false,
  dialogTitleId,
  onDialogClose,
}: LocalFileViewProps) {
  const remote = isRemoteSession();
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "ready"; data: LocalFilePreviewDto }
    | { status: "error"; msg: string; code?: string }
  >({ status: "loading" });
  const [reloadSeq, setReloadSeq] = useState(0);
  const [mdView, setMdView] = useState<"rendered" | "source">(propLineStart ? "source" : "rendered");
  const [jsonView, setJsonView] = useState<"pretty" | "raw">("pretty");
  const [busyAct, setBusyAct] = useState<string | null>(null);
  const [selRange, setSelRange] = useState<{ start: number; end: number } | null>(null);
  const anchorLineRef = useRef<number | null>(null);

  useEffect(() => {
    setState({ status: "loading" });
    setMdView(propLineStart ? "source" : "rendered");
    setJsonView("pretty");
    setSelRange(null);
    anchorLineRef.current = null;
    const ctrl = new AbortController();
    const qPath = propLineStart
      ? `${path}#L${propLineStart}${propLineEnd && propLineEnd > propLineStart ? `-L${propLineEnd}` : ""}`
      : path;
    void fetchLocalFileApi<LocalFilePreviewDto>(`/api/local-files/preview?path=${encodeURIComponent(qPath)}`, {
      signal: ctrl.signal,
    }).then((res) => {
      if (ctrl.signal.aborted) return;
      if (!res.ok) {
        if (res.code === "ABORTED") return;
        setState({ status: "error", msg: res.msg, code: res.code });
        return;
      }
      setState({ status: "ready", data: res.data });
    });
    return () => ctrl.abort();
  }, [path, propLineStart, propLineEnd, reloadSeq]);

  // 同一文件再次点击新行号时切到源码视图并清掉旧手动选区，确保滚动到最新目标行
  useEffect(() => {
    if (!jumpSeq) return;
    if (propLineStart) setMdView("source");
    setSelRange(null);
    anchorLineRef.current = null;
  }, [jumpSeq, propLineStart]);

  const formattedJson = useMemo(() => {
    if (state.status !== "ready" || state.data.mode !== "json" || state.data.truncated) return null;
    try {
      return JSON.stringify(JSON.parse(state.data.content), null, 2);
    } catch {
      return null;
    }
  }, [state]);

  const info = state.status === "ready" ? state.data.info : null;
  const needsPicker = output && state.status === "error" && state.code === "OUTSIDE_ALLOWED_ROOTS";
  const fallbackName = label || path.split("/").pop() || path;
  const titleName = info?.name || fallbackName;
  const displayPath = info?.displayPath || path;
  const canonicalPath = info?.path || path;
  const lineStart = info?.lineStart ?? propLineStart;
  const lineEnd = info?.lineEnd ?? propLineEnd;
  const isBinaryLike = state.status === "ready" && (state.data.mode === "binary" || state.data.mode === "directory");

  const activeTextForLines = useMemo(() => {
    if (state.status !== "ready") return null;
    const d = state.data;
    if (d.mode === "text") return d.content;
    if (d.mode === "markdown") return mdView === "source" ? d.content : null;
    if (d.mode === "json") return jsonView === "pretty" && formattedJson !== null ? formattedJson : d.content;
    return null;
  }, [state, mdView, jsonView, formattedJson]);

  const activeLines = useMemo(
    () => (activeTextForLines !== null ? activeTextForLines.replace(/\r\n?/g, "\n").split("\n") : null),
    [activeTextForLines],
  );

  const handleSelectLine = (lineNo: number, extend: boolean) => {
    if (extend && anchorLineRef.current !== null) {
      const a = Math.min(anchorLineRef.current, lineNo);
      const b = Math.max(anchorLineRef.current, lineNo);
      setSelRange({ start: a, end: b });
      return;
    }
    if (selRange && selRange.start === lineNo && selRange.end === lineNo) {
      setSelRange(null);
      anchorLineRef.current = null;
      return;
    }
    anchorLineRef.current = lineNo;
    setSelRange({ start: lineNo, end: lineNo });
  };

  const quoteTarget = selRange ?? (activeLines && lineStart ? { start: lineStart, end: lineEnd ?? lineStart } : null);
  const quoteLabel = quoteTarget
    ? (quoteTarget.end > quoteTarget.start ? `L${quoteTarget.start}-L${quoteTarget.end}` : `L${quoteTarget.start}`)
    : "";

  const handleQuoteLines = async () => {
    if (!quoteTarget) return;
    const snippet = activeLines && quoteTarget.start === quoteTarget.end ? activeLines[quoteTarget.start - 1] : undefined;
    const quote = formatFileLineQuote(displayPath, quoteTarget.start, quoteTarget.end, snippet);
    try {
      const mod = await import("./Composer.tsx");
      if (mod.hasActiveComposer()) {
        mod.insertIntoComposer(quote);
        toast(t("已引用到输入框"));
        return;
      }
    } catch { /* 退回剪贴板 */ }
    const ok = await copyQuoteFallback(quote.trim());
    toast(t(ok ? "已复制行引用" : "复制路径失败"), ok ? "info" : "bad");
  };

  const runAct = async (key: string, fn: () => Promise<boolean>) => {
    setBusyAct(key);
    try { await fn(); } finally { setBusyAct(null); }
  };

  const metaBits: string[] = [];
  if (info) {
    if (info.isDirectory) metaBits.push(t("目录"));
    else if (info.ext) metaBits.push(info.ext);
    if (!info.isDirectory) metaBits.push(formatFileBytes(info.bytes));
    if (info.mtime) metaBits.push(formatTime(info.mtime, "short"));
  }
  if (lineStart) {
    metaBits.push(lineEnd && lineEnd > lineStart ? `L${lineStart}-L${lineEnd}` : `L${lineStart}`);
  }

  return (
    <div class={embedded ? "nx-lf-view nx-lf-embedded" : "nx-lf-view"}>
      {!embedded ? (
        <div class="nx-dialog-head nx-lf-head">
          <span class="nx-lf-head-ico" aria-hidden="true">
            <LocalFileKindIcon kind={info?.kind ?? "binary"} />
          </span>
          <div class="nx-lf-head-meta">
            <b id={dialogTitleId} class="nx-dialog-title">{titleName}</b>
            <div class="nx-lf-head-sub mono" title={canonicalPath}>
              {metaBits.length > 0 && <span class="nx-lf-meta-bits">{metaBits.join(" · ")}</span>}
              <span class="nx-lf-meta-path">{displayPath}</span>
            </div>
          </div>
          {onDialogClose && <DialogCloseButton onClick={onDialogClose} />}
        </div>
      ) : (
        <div class="nx-sp-pathbar" title={canonicalPath}>
          <span class="nx-lf-meta-path mono">{displayPath}</span>
          {metaBits.length > 0 && <span class="nx-lf-meta-bits mono">{metaBits.join(" · ")}</span>}
        </div>
      )}

      <div class="nx-lf-bar">
        <div class="nx-lf-bar-l">
          {state.status === "ready" && state.data.mode === "markdown" && (
            <div class="nx-segctl" role="group" aria-label={t("预览模式")}>
              <button type="button" data-on={mdView === "rendered" ? "true" : undefined} aria-pressed={mdView === "rendered"} onClick={() => setMdView("rendered")}>{t("渲染")}</button>
              <button type="button" data-on={mdView === "source" ? "true" : undefined} aria-pressed={mdView === "source"} onClick={() => setMdView("source")}>{t("源码")}</button>
            </div>
          )}
          {state.status === "ready" && state.data.mode === "json" && formattedJson !== null && (
            <div class="nx-segctl" role="group" aria-label={t("预览模式")}>
              <button type="button" data-on={jsonView === "pretty" ? "true" : undefined} aria-pressed={jsonView === "pretty"} onClick={() => setJsonView("pretty")}>{t("格式化")}</button>
              <button type="button" data-on={jsonView === "raw" ? "true" : undefined} aria-pressed={jsonView === "raw"} onClick={() => setJsonView("raw")}>{t("原文")}</button>
            </div>
          )}
          {quoteTarget && activeLines && (
            <button
              type="button"
              class="nx-btn sm ghost nx-lf-quote-btn"
              data-act="lf-quote"
              title={t("把选中行号引用插入到当前对话输入框")}
              onClick={() => void handleQuoteLines()}
            >
              {t("引用 {0}", quoteLabel)}
            </button>
          )}
        </div>
        <div class="nx-lf-bar-r">
          <button
            type="button"
            class="nx-btn sm ghost"
            data-act="lf-refresh"
            disabled={state.status === "loading"}
            title={t("重新读取磁盘内容")}
            onClick={() => setReloadSeq((n) => n + 1)}
          >
            {t("刷新")}
          </button>
          {info && info.canDownload && (
            <button
              type="button"
              class={isBinaryLike && !output ? "nx-btn sm primary" : "nx-btn sm"}
              data-act="lf-download"
              disabled={busyAct !== null}
              onClick={() => void runAct("download", () => downloadLocalFile(canonicalPath, info.name))}
            >
              {t("下载")}
            </button>
          )}
          {info && info.canOpen && !remote && (
            <button
              type="button"
              class="nx-btn sm"
              data-act="lf-open"
              disabled={busyAct !== null}
              onClick={() => void runAct("open", () => openLocalFileExternal(canonicalPath))}
            >
              {t("默认应用打开")}
            </button>
          )}
          {info && info.canReveal && !remote && (
            <button
              type="button"
              class="nx-btn sm"
              data-act="lf-reveal"
              disabled={busyAct !== null}
              onClick={() => void runAct("reveal", () => revealLocalFile(canonicalPath))}
            >
              {t(isWinHost() ? "在资源管理器中显示" : "在访达中显示")}
            </button>
          )}
          <button
            type="button"
            class="nx-btn sm ghost"
            data-act="lf-copy"
            onClick={() => void copyLocalFilePath(canonicalPath)}
          >
            {t("复制路径")}
          </button>
        </div>
      </div>

      <div class="nx-lf-body">
        {output && info?.canDownload && !info.isDirectory && (
          <OutputFileSave path={path} info={info} />
        )}
        {state.status === "loading" && (
          <div class="nx-lf-skel" aria-busy="true" aria-label={t("正在读取文件")}>
            <div class="nx-lf-skel-line" style="width:62%" />
            <div class="nx-lf-skel-line" style="width:94%" />
            <div class="nx-lf-skel-line" style="width:86%" />
            <div class="nx-lf-skel-line" style="width:74%" />
            <div class="nx-lf-skel-line" style="width:52%" />
          </div>
        )}

        {needsPicker && (
          <div class="nx-lf-state">
            <div class="nx-lf-state-title">{titleName}</div>
            <div class="nx-lf-state-path mono">{path}</div>
            <OutputFileSave path={path} info={null} />
          </div>
        )}
        {state.status === "error" && !needsPicker && (
          <div class="nx-lf-state" data-tone="bad">
            <div class="nx-lf-state-title">{t("无法打开该本地文件")}</div>
            <div class="nx-lf-state-msg">{t(state.msg)}</div>
            <div class="nx-lf-state-path mono">{path}</div>
            <div class="nx-lf-state-acts">
              <button type="button" class="nx-btn sm" onClick={() => setReloadSeq((n) => n + 1)}>{t("重试")}</button>
              <button type="button" class="nx-btn sm ghost" onClick={() => void copyLocalFilePath(path)}>{t("复制路径")}</button>
            </div>
          </div>
        )}

        {state.status === "ready" && (state.data.mode === "markdown" || state.data.mode === "json" || state.data.mode === "text") && (
          <>
            {state.data.truncated && (
              <div class="nx-lf-trunc">
                {t("文件较大（{0}），仅预览前 {1}，可下载或用默认应用查看完整内容。", formatFileBytes(state.data.totalBytes), formatFileBytes(state.data.shownBytes))}
              </div>
            )}
            {state.data.mode === "markdown" && mdView === "rendered" ? (
              <div class="nx-lf-md-wrap">
                <Md text={state.data.content} class="nx-doc" />
              </div>
            ) : state.data.mode === "json" && jsonView === "pretty" && formattedJson !== null ? (
              <CodeLines text={formattedJson} selRange={selRange} onSelectLine={handleSelectLine} />
            ) : (
              <CodeLines
                text={state.data.content}
                lineStart={lineStart}
                lineEnd={lineEnd}
                jumpSeq={jumpSeq}
                selRange={selRange}
                onSelectLine={handleSelectLine}
              />
            )}
          </>
        )}

        {state.status === "ready" && state.data.mode === "image" && (
          <div class="nx-lf-img-wrap">
            {state.data.imageUrl.startsWith("/api/local-files/raw?") && (
              <img class="nx-lf-img" src={state.data.imageUrl} alt={state.data.info.name} />
            )}
          </div>
        )}

        {state.status === "ready" && (state.data.mode === "binary" || state.data.mode === "directory") && (
          <div class="nx-lf-state">
            <div class="nx-lf-state-ico" aria-hidden="true">
              <LocalFileKindIcon kind={state.data.info.kind} />
            </div>
            <div class="nx-lf-state-title">{state.data.info.name}</div>
            <div class="nx-lf-state-msg">
              {state.data.mode === "directory"
                ? t(isWinHost() ? "目录不支持页内预览，可在资源管理器中显示或复制路径。" : "目录不支持页内预览，可在访达中显示或复制路径。")
                : t(isWinHost() ? "此文件格式不支持页内预览，可直接下载或在资源管理器中定位。" : "此文件格式不支持页内预览，可直接下载或在访达中定位。")}
            </div>
            <dl class="nx-lf-kv">
              {!state.data.info.isDirectory && <>
                <dt>{t("大小")}</dt>
                <dd class="mono">{formatFileBytes(state.data.info.bytes)}</dd>
              </>}
              {state.data.info.ext && <>
                <dt>{t("格式")}</dt>
                <dd class="mono">{state.data.info.ext}</dd>
              </>}
              {state.data.info.mtime > 0 && <>
                <dt>{t("修改时间")}</dt>
                <dd class="mono">{formatTime(state.data.info.mtime, "datetime")}</dd>
              </>}
              <dt>{t("路径")}</dt>
              <dd class="mono">{state.data.info.path}</dd>
            </dl>
            {state.data.info.openBlockedReason && !remote && (
              <div class="nx-lf-note">{t(state.data.info.openBlockedReason)}</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
