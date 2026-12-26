import { signal } from "@preact/signals";
import { ApiError, getJSON } from "../api.ts";
import { t } from "../i18n.ts";

export const base = "/api/library/files";
export interface LibraryFile { id: string; name: string; size: number; createdAt: number; preview: string }
interface Upload { file: File; id: string; offset: number; progress: number; error: string }
export const uploads = signal<Upload[]>([]);
export const libraryFiles = signal<LibraryFile[]>([]);
export const selectedFileId = signal("");
export const filesError = signal("");
export const filesLoading = signal(false);
export const filesLoaded = signal(false);
let generation = 0;

function expired() {
  generation++;
  filesLoading.value = false;
  filesLoaded.value = false;
  libraryFiles.value = [];
  selectedFileId.value = "";
  filesError.value = t("登录已失效，请重新打开工作台");
  return filesError.value;
}

export function resetFilesStore() {
  generation++;
  uploads.value = [];
  libraryFiles.value = [];
  selectedFileId.value = "";
  filesError.value = "";
  filesLoading.value = false;
  filesLoaded.value = false;
}

export async function loadFiles() {
  const seq = ++generation;
  filesLoading.value = true;
  try {
    const res = await getJSON<{ ok: boolean; files: LibraryFile[] }>(base);
    if (!res.ok || !Array.isArray(res.files)) throw new Error(t("文件列表格式错误"));
    if (seq !== generation) return;
    libraryFiles.value = res.files;
    filesLoaded.value = true;
    filesError.value = "";
  } catch (error) {
    if (seq !== generation) return;
    if (error instanceof ApiError && error.kind === "auth") {
      expired();
    } else filesError.value = String((error as Error).message);
  } finally {
    if (seq === generation) filesLoading.value = false;
  }
}

// 局域网 HTTP 也支持 getRandomValues。
function uploadId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  return Array.from(bytes, (n, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + n.toString(16).padStart(2, "0")).join("");
}

function update(job: Upload, changes: Partial<Upload>) {
  Object.assign(job, changes);
  uploads.value = [...uploads.value];
}
export function dismiss(job: Upload) {
  uploads.value = uploads.value.filter(item => item !== job);
}

function sendChunk(job: Upload, end: number, report: (progress: number) => void, dedupe: boolean) {
  return new Promise<boolean>((resolve, reject) => {
    const { file, offset, id } = job;
    const xhr = new XMLHttpRequest();
    xhr.open("POST", base + "/" + id + "?offset=" + offset + (dedupe ? "&dedupe=1" : ""));
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
    xhr.setRequestHeader("X-File-Size", String(file.size));
    xhr.timeout = 300_000;
    xhr.responseType = "json";
    xhr.upload.onprogress = e => report(Math.min(99, Math.floor(100 * (offset + e.loaded) / (file.size || 1))));
    xhr.onerror = xhr.onabort = () => reject(new Error(t("网络中断，请检查连接")));
    xhr.ontimeout = () => reject(new Error(t("上传超时，请重试")));
    xhr.onload = () => {
      const res = xhr.response;
      if (xhr.status === 401 || xhr.status === 403) return reject(new Error(expired()));
      if (xhr.status === 409) job.offset = 0;
      const duplicate = dedupe && res?.duplicate === true;
      const validId = duplicate
        ? typeof res.file?.id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(res.file.id)
        : res?.file?.id === id;
      const validName = duplicate
        ? typeof res.file?.name === "string" && res.file.name.normalize() === file.name.normalize()
        : res?.file?.name === file.name;
      if (xhr.status < 200 || xhr.status >= 300 || !res?.ok || res.offset !== end
        || (end === file.size && (!validId || !validName || res.file.size !== file.size)))
        return reject(new Error(res?.msg ? t(res.msg) : t("上传失败（HTTP {0}）", xhr.status)));
      resolve(duplicate);
    };
    xhr.send(file.slice(offset, end));
  });
}

function newUpload(file: File): Upload {
  return { file, id: uploadId(), offset: 0, progress: 0, error: "" };
}

async function uploadFile(job: Upload, report: (progress: number) => void, dedupe: boolean) {
  if (job.file.size > 1024 ** 3) throw new Error(t("单个文件不能超过 1 GiB"));
  let duplicate: boolean;
  do {
    const end = Math.min(job.file.size, job.offset + 4 * 1024 ** 2);
    duplicate = await sendChunk(job, end, report, dedupe);
    job.offset = end;
  } while (job.offset < job.file.size);
  void loadFiles();
  return { duplicate };
}

// 会话里确认后才调用。复用私人文件传输，只有交付文件请求去重，失败由原面板提示和重试。
export function saveOutputFile(file: File, report: (progress: number) => void) {
  return uploadFile(newUpload(file), report, true);
}

// 上传跨页签保留。每次仅传一个分块，失败时保留 File 和已确认位置，不阻塞后续文件。
let running = false;
async function drain() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const job = uploads.value.find(item => !item.error);
      if (!job) break;
      try {
        await uploadFile(job, progress => update(job, { progress }), false);
        dismiss(job);
      } catch (e) {
        update(job, { error: (e as Error).message || t("上传失败") });
      }
    }
  } finally { running = false; }
}
export function enqueue(files: FileList | null) {
  if (!files?.length) return;
  uploads.value = [...uploads.value, ...Array.from(files, newUpload)];
  void drain();
}
export function retry(job: Upload) {
  update(job, { error: "", progress: Math.floor(100 * job.offset / (job.file.size || 1)) });
  void drain();
}
