// Ownward → pi（@earendil-works/pi-coding-agent）协议层。
//
// pi 是 CLI 形态的 coding agent，但自带 `-p --mode json` 的 JSONL 事件流（一帧一行），
// 形状与 Ownward 的 normalized event 高度同构，所以走 codex 那套「每轮起一个进程」的路线，
// 不需要 ACP。实测（本机 v1.7.0，2026-12-03）：
//   pi -p --mode json --session-id <id> --thinking <level> --model "<provider>/<model>" -- <prompt>
// `--session-id` 不存在则新建、存在则续（已实测：同一 id 二次调用能召回上一轮说的内容），
// 一条参数同时覆盖 start-run 与 resume/send-input，比 codex 的 `resume <thread>` 简单。
import { isAbsolute } from "path";
import type { RunnerAttachmentRef } from "../../runner/attachments.ts";
import { isPiEffort, isPiModelEffortPair, type PiEffort } from "../../session-options.ts";

export { PI_EFFORTS, type PiEffort } from "../../session-options.ts";

export const PI_PROVIDER_ID = "pi" as const;
/** pi 没有沙箱、审批与额外目录协议（`--approve` 只管项目本地文件信任），也收不了图片入参，
 *  所以能力集里没有 approval / images / add-dir / set-access。
 *  缺的能力由 adapter 显式抛 PROVIDER_CAPABILITY_UNSUPPORTED 让 Kernel 降级——绝不静默忽略。 */
export const PI_PROVIDER_CAPABILITIES = new Set([
  "stream", "resume", "interrupt", "tools", "new-session", "model", "effort", "fork",
] as const);

/** access 与 codex 之外的引擎同一口径（Kernel 的 inputForRunner 对非 codex 一律发 standard/bypass）：
 *  pi 没有沙箱，这个字段只进 Session 身份，不改 pi 的权限行为。 */
export type PiAccess = "standard" | "bypass";
export type PiImage = { mediaType: string; blob: RunnerAttachmentRef };
/** options 键序是 Session 身份的一部分（续聊按 JSON.stringify 比对），统一按这里的顺序重建 */
export type PiOptions = { access: PiAccess; extraDirs: string[]; model?: string; effort?: PiEffort };
export type PiStartInput = { text: string; cwd: string; images: PiImage[]; options: PiOptions; forkFrom?: string };
export type PiSendInput = { text: string; images: PiImage[]; cwd?: string; options?: PiOptions; nativeRef?: string };
export type PiSetOptionsInput = { model?: string; effort?: PiEffort };

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: readonly string[], label: string) => { if (Object.keys(v).some((k) => !keys.includes(k))) throw new Error(`${label} 含未知字段`); };
const text = (v: unknown, label: string, max = 1024 * 1024, nonempty = false) => { if (typeof v !== "string" || Buffer.byteLength(v) > max || v.includes("\0") || (nonempty && !v.trim())) throw new Error(`${label} 非法`); return v; };
const absolute = (v: unknown, label: string) => { const s = text(v, label, 4096); if (!isAbsolute(s)) throw new Error(`${label} 必须是绝对路径`); return s; };
const model = (v: unknown) => { const s = text(v, "model", 128, true); if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(s)) throw new Error("model 非法"); return s; };
const effort = (v: unknown): PiEffort => { if (!isPiEffort(v)) throw new Error("effort 非法"); return v; };
/** pi 的 session id 同时是 nativeRef：UUID 或调用方给的 id，必须是 journal 认识的 id 形状，
 *  且不能以 `-` 开头（它要作为 argv 值传给 --session-id / --fork，不能被当成下一个开关）。 */
export function piNativeRef(v: unknown): string {
  const s = text(v, "nativeRef", 128, true);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(s)) throw new Error("nativeRef 必须是 pi session id");
  return s;
}
function images(v: unknown): PiImage[] {
  if (!Array.isArray(v) || v.length > 20) throw new Error("images 非法");
  return v.map((x) => {
    if (!plain(x)) throw new Error("image 非法"); exact(x, ["mediaType", "blob"], "image");
    if (!plain(x.blob)) throw new Error("image blob 非法"); exact(x.blob, ["ref", "sha256", "bytes"], "image blob");
    const mediaType = text(x.mediaType, "mediaType", 128);
    if (!/^image\/[A-Za-z0-9.+-]+$/.test(mediaType) || typeof x.blob.ref !== "string" || typeof x.blob.sha256 !== "string" || !Number.isSafeInteger(x.blob.bytes)) throw new Error("image 非法");
    return { mediaType, blob: { ref: x.blob.ref, sha256: x.blob.sha256, bytes: x.blob.bytes as number } };
  });
}

export function parsePiOptions(v: unknown): PiOptions {
  if (!plain(v)) throw new Error("options 非法"); exact(v, ["access", "extraDirs", "model", "effort"], "options");
  if (v.access !== "standard" && v.access !== "bypass") throw new Error("access 非法");
  if (!Array.isArray(v.extraDirs) || v.extraDirs.length > 32) throw new Error("extraDirs 非法");
  const parsedModel = v.model === undefined ? undefined : model(v.model);
  const parsedEffort = v.effort === undefined ? undefined : effort(v.effort);
  if (!isPiModelEffortPair(parsedModel, parsedEffort)) throw new Error("model/effort 组合非法");
  return {
    access: v.access,
    // 这里保留 extraDirs 只为 Session 身份对齐（Kernel 的 inputForRunner 对所有引擎都发这个字段）；
    // pi 没有 add-dir 能力，adapter 会把它降级成一条 provider-warning，而不是假装生效
    extraDirs: [...new Set(v.extraDirs.map((d) => absolute(d, "extraDir")))].sort(),
    ...(parsedModel === undefined ? {} : { model: parsedModel }),
    ...(parsedEffort === undefined ? {} : { effort: parsedEffort }),
  };
}

export function withPiOptions(options: PiOptions, patch: PiSetOptionsInput): PiOptions {
  return parsePiOptions({ ...options, ...patch });
}

export function parsePiStartInput(input: string): PiStartInput {
  const v = JSON.parse(input) as unknown;
  if (!plain(v)) throw new Error("pi start input 非法"); exact(v, ["text", "cwd", "images", "options", "forkFrom"], "pi start input");
  return { text: text(v.text, "text", 1024 * 1024, true), cwd: absolute(v.cwd, "cwd"), images: images(v.images), options: parsePiOptions(v.options), ...(v.forkFrom === undefined ? {} : { forkFrom: piNativeRef(v.forkFrom) }) };
}

export function parsePiSendInput(input: string): PiSendInput {
  const v = JSON.parse(input) as unknown;
  if (!plain(v)) throw new Error("pi send input 非法"); exact(v, ["text", "images", "cwd", "options", "nativeRef"], "pi send input");
  // 恢复续聊三元组：Runner 重启后没有内存态，Kernel 必须一次给全，缺一不可（否则只能猜身份）
  const recovery = v.cwd !== undefined || v.options !== undefined || v.nativeRef !== undefined;
  if (recovery && (v.cwd === undefined || v.options === undefined || v.nativeRef === undefined)) throw new Error("恢复续聊必须同时提供 cwd/options/nativeRef");
  return { text: text(v.text, "text", 1024 * 1024, true), images: images(v.images), ...(recovery ? { cwd: absolute(v.cwd, "cwd"), options: parsePiOptions(v.options), nativeRef: piNativeRef(v.nativeRef) } : {}) };
}

export function parsePiSetOptions(input: string): PiSetOptionsInput {
  const v = JSON.parse(input); if (!plain(v)) throw new Error("set-options input 非法"); exact(v, ["model", "effort"], "set-options input");
  const out: PiSetOptionsInput = { ...(v.model === undefined ? {} : { model: model(v.model) }), ...(v.effort === undefined ? {} : { effort: effort(v.effort) }) };
  if (!Object.keys(out).length) throw new Error("set-options 至少要给 model 或 effort");
  return out;
}

export function parsePiNewSession(input: string): void { const v = JSON.parse(input); if (!plain(v) || Object.keys(v).length) throw new Error("new-session input 必须为空对象"); }

export type PiRunArgs = { sessionId: string; text: string; options: PiOptions; forkFrom?: string; noShell?: boolean };

export function buildPiArgs(command: readonly string[], run: PiRunArgs): string[] {
  const args = [...command, "-p", "--mode", "json", "--session-id", piNativeRef(run.sessionId)];
  // 分叉：pi 把原会话复制成新 session（新 id 仍是我们给的 --session-id），原文件只读
  if (run.forkFrom) args.push("--fork", piNativeRef(run.forkFrom));
  if (run.options.model) args.push("--model", run.options.model);
  if (run.options.effort) args.push("--thinking", run.options.effort);
  // 主助手（无 shell 模式）：只关内置工具（read/bash/edit/write），扩展与 MCP 工具保留。
  // pi 的内置工具没有 claude 那样的名字开关，`--no-builtin-tools` 是唯一细粒度的口子。
  if (run.noShell) args.push("--no-builtin-tools");
  // 正文必须落在 option terminator 之后：正文里写 "--model x" 不能被当成参数（同 codex 的 `--`）
  args.push("--", run.text);
  return args;
}
