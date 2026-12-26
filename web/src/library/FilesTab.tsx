import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { formatTime } from "../time.ts";
import { LibrarySearch } from "./LibrarySearch.tsx";
import { formatShareBytes } from "./shares-model.ts";
import { base, dismiss, enqueue, filesError, filesLoading, libraryFiles, loadFiles, retry, selectedFileId, uploads, type LibraryFile } from "./files-store.ts";

function Preview({ file }: { file: LibraryFile }) {
  const [failed, setFailed] = useState(false);
  const props = { src: base + "/" + file.id + "/preview", onError: () => setFailed(true) };
  if (failed) return <p role="alert">{t("无法预览，请下载原件后查看")}</p>;
  if (file.preview.startsWith("image/")) return <img {...props} alt={file.name} />;
  if (file.preview.startsWith("audio/")) return <audio {...props} controls />;
  return <video {...props} controls playsInline preload="metadata" />;
}

function FileInfo({ file }: { file: LibraryFile }) {
  return (
    <span class="lib-file-info">
      <strong title={file.name}>{file.name}</strong>
      <span>{formatShareBytes(file.size)} · {formatTime(file.createdAt, "short")}</span>
    </span>
  );
}

function Download({ file }: { file: LibraryFile }) {
  return <a class="nx-btn" href={`/api/library/files/${encodeURIComponent(file.id)}/download`} download={file.name}>{t("下载")}</a>;
}

export function FilesTab({ query, onQueryChange, narrow }: {
  query: string; onQueryChange: (value: string) => void; narrow: boolean;
}) {
  const clear = () => onQueryChange("");
  const search = <LibrarySearch label={t("搜索文件名")} value={query} onChange={onQueryChange} />;
  const [open, setOpen] = useState("");
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const album = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const pick = (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    if (input.files?.length) clear();
    enqueue(input.files);
    input.value = "";
  };
  useEffect(() => {
    const refresh = () => { if (!document.hidden) void loadFiles(); };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  const term = query.trim().toLowerCase();
  const rows = libraryFiles.value.filter(f => f.name.toLowerCase().includes(term));
  // 只默认展示首项的元数据。预览可能是大文件，用户点选后才请求。
  const current = rows.find(file => file.id === selectedFileId.value) ?? rows[0];
  const select = (file: LibraryFile) => {
    selectedFileId.value = file.id;
    setOpen(file.preview ? file.id : "");
  };
  const detail = (file: LibraryFile) => (
    <article key={file.id} class={narrow ? "lib-file-item" : "lib-file-detail"}>
      <div class="lib-file-line">
        <svg class="lib-ic" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
          <path d="M4 2h7l5 5v11H4zM11 2v5h5M7 11h6m-6 3h4" />
        </svg>
        <FileInfo file={file} />
        {file.preview && <button type="button" class="nx-btn ghost" aria-expanded={open === file.id}
          onClick={() => open === file.id ? setOpen("") : select(file)}>{open === file.id ? t("收起") : t("预览")}</button>}
        <Download file={file} />
      </div>
      {open === file.id && <div class="lib-file-preview"><Preview file={file} /></div>}
    </article>
  );
  return (
    <section class="lib-files lib-split" aria-label={t("文件")} data-drag={dragging || undefined}
      onDragOver={e => { e.preventDefault(); setDragging(true); }}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={e => { e.preventDefault(); setDragging(false); if (e.dataTransfer?.files.length) { clear(); enqueue(e.dataTransfer.files); } }}>
      {!narrow && (
        <aside id="lib-sidebar" class="lib-file-side" data-nav-list>
          {search}
          {rows.map(file => (
            <article key={file.id} class="lib-file-item" data-on={file.id === current?.id || undefined}>
              <button type="button" class="lib-file-select" data-nav-row aria-current={file.id === current?.id || undefined}
                onClick={() => select(file)}>
                <FileInfo file={file} />
              </button>
              <Download file={file} />
            </article>
          ))}
        </aside>
      )}
      <div class="lib-file-main">
        <div class="lib-file-tools">
          {narrow && search}
          <input hidden type="file" ref={picker} multiple onChange={pick} />
          <input hidden type="file" ref={album} multiple accept="image/*,video/*" onChange={pick} />
          <input hidden type="file" ref={camera} accept="image/*,video/*" capture="environment" onChange={pick} />
          <div class="lib-file-actions">
            <button class="nx-btn primary" onClick={() => picker.current?.click()}>
              <svg class="lib-ic" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
                <path d="M10 13V3m-4 4 4-4 4 4M3 12v4a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-4" />
              </svg>{t("上传文件")}
            </button>
            <button class="nx-btn lib-file-mobile" onClick={() => album.current?.click()}>{t("相册")}</button>
            <button class="nx-btn lib-file-mobile" onClick={() => camera.current?.click()}>{t("拍摄")}</button>
            <button class="nx-btn ghost" disabled={filesLoading.value} onClick={() => void loadFiles()}>{t("刷新")}</button>
          </div>
          <span><span class="lib-file-desktop">{t("可多选或拖放到此处")} · </span>{t("仅自己可见 · 单个文件最大 1 GiB")}</span>
        </div>

        {uploads.value.map(job => (
          <div key={job.id} class="lib-file-line">
            <div class="lib-file-info">
              <strong>{job.file.name}</strong>
              {job.error ? <span class="lib-file-error" role="alert">{job.error}</span>
                : <progress max={100} value={job.progress} aria-label={job.file.name} />}
            </div>
            {job.error ? <>
              <button class="nx-btn" onClick={() => retry(job)}>{t("重试")}</button>
              <button class="nx-btn ghost" onClick={() => dismiss(job)}>{t("移除")}</button>
            </> : <span class="mono">{job.progress}%</span>}
          </div>
        ))}
        {filesError.value && <div class="lib-file-line lib-file-error" role="alert">{filesError.value}
          <button class="nx-btn" onClick={() => void loadFiles()}>{t("重试")}</button>
        </div>}
        {!rows.length && !filesError.value && !uploads.value.length && <div class="lib-file-empty">
          {filesLoading.value ? t("正在加载文件…") : term ? <>{t("没有匹配的文件")} <button class="nx-btn" onClick={clear}>{t("清空搜索")}</button></>
            : t("还没有文件。上传后，可在手机和电脑上下载原件。")}
        </div>}
        {narrow ? rows.map(detail) : current && detail(current)}
      </div>
    </section>
  );
}
