import { useRef, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { saveOutputFile } from "../library/files-store.ts";
import { navigate } from "../router.ts";
import { hideSidePane } from "../side-pane/signals.ts";
import { toast } from "../state/toast.ts";
import { closeLocalFile, fetchLocalFileApi, formatFileBytes, type LocalFileInfoDto } from "./local-file-state.ts";

// 只用已有的本人下载权限取得快照。路径只给本地文件接口，资料库始终接收用户确认的字节。
async function readOutput(info: LocalFileInfoDto) {
  const param = "?path=" + encodeURIComponent(info.path);
  const changed = t("文件已变化，请刷新后重新确认");
  const res = await fetch("/api/local-files/download" + param, { credentials: "same-origin", redirect: "error" });
  if (res.status === 401) throw new Error(t("登录已失效，请重新打开工作台"));
  if (!res.ok || res.headers.get("content-type")?.split(";")[0] !== "application/octet-stream") {
    throw new Error(t("读取原件失败，请刷新后重试"));
  }
  const length = res.headers.get("content-length");
  if (length !== null && length !== String(info.bytes)) {
    await res.body?.cancel();
    throw new Error(changed);
  }
  const blob = await res.blob();
  const check = await fetchLocalFileApi<{ info: LocalFileInfoDto }>("/api/local-files/info" + param);
  if (!check.ok) throw new Error(t(check.msg));
  const current = check.data.info;
  if (!current?.canDownload || current.path !== info.path || current.mtime !== info.mtime
    || current.bytes !== info.bytes || blob.size !== info.bytes) throw new Error(changed);
  return new File([blob], info.name, { lastModified: info.mtime });
}

type SaveState = "idle" | "confirm" | "saving" | "saved" | "duplicate";

export function OutputFileSave({ path, info }: { path: string; info: LocalFileInfoDto | null }) {
  const picker = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<File | null>(null);
  const [state, setState] = useState<SaveState>("idle");
  const [error, setError] = useState("");
  const [progress, setProgress] = useState(0);
  const saving = useRef(false);
  const name = info?.name ?? path.split(/[\\/]/).pop()!;
  const size = info?.bytes ?? picked?.size ?? 0;
  const tooLarge = size > 1024 ** 3;

  function choose(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    if (file.name.normalize() !== name.normalize()) {
      setError(t("文件名不符，请选择「{0}」", name));
      return;
    }
    setError("");
    setPicked(file);
    setState("confirm");
  }

  async function save() {
    if (saving.current || state !== "confirm" || tooLarge || (!picked && !info)) return;
    saving.current = true;
    setError("");
    setProgress(0);
    setState("saving");
    try {
      const file = picked ?? await readOutput(info!);
      const { duplicate } = await saveOutputFile(file, setProgress);
      setState(duplicate ? "duplicate" : "saved");
      setPicked(null);
      toast(duplicate ? t("资料库中已有「{0}」", name) : t("已将「{0}」存入资料库", name));
    } catch (e) {
      const msg = (e as Error).message || t("存入失败，请重试");
      setError(msg);
      setState("confirm");
      toast(t("未能存入「{0}」", name) + " · " + msg, "bad");
    } finally {
      saving.current = false;
    }
  }

  return (
    <div class="nx-lf-save" aria-live="polite">
      {state === "idle" && <>
        {info
          ? <span>{t("存入后仅自己可见")}</span>
          : <>
            <span>{t("工作台无权直接读取此目录。请选择这台设备上的同名文件，确认后存入私人资料库。")}</span>
            <input type="file" hidden ref={picker} onChange={e => choose(e.currentTarget)} />
          </>}
        <button type="button" class="nx-btn sm" data-act="lf-save" disabled={tooLarge}
          onClick={() => info ? setState("confirm") : picker.current?.click()}>
          {info ? t("存入资料库") : t("选择文件存入资料库")}
        </button>
      </>}
      {state === "confirm" && <>
        <span>{t("将「{0}」({1}) 存入资料库，仅自己可见。", name, formatFileBytes(size))}</span>
        <button type="button" class="nx-btn sm ghost" data-act="lf-cancel-save"
          onClick={() => { setError(""); setPicked(null); setState("idle"); }}>{t("取消")}</button>
        <button type="button" class="nx-btn sm primary" data-act="lf-confirm-save" disabled={tooLarge}
          onClick={() => void save()}>{t("确认存入")}</button>
      </>}
      {state === "saving" && <span>{t("正在存入资料库… {0}%", progress)}</span>}
      {(state === "saved" || state === "duplicate") && <>
        <span>{state === "saved" ? t("已存入资料库") : t("资料库已有相同文件，未重复保存")}</span>
        <button type="button" class="nx-btn sm" data-act="lf-open-library" onClick={() => {
          closeLocalFile();
          hideSidePane();
          navigate({ tab: "notes", libraryTab: "files", shareId: null, path: null, item: null });
        }}>{t("查看资料库")}</button>
      </>}
      {(tooLarge || error) && <span role="alert">{tooLarge ? t("单个文件不能超过 1 GiB") : error}</span>}
    </div>
  );
}
