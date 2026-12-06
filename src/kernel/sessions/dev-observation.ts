import { createHash } from "crypto";
import { statSync } from "fs";
import type { CcSessionMeta } from "../../cc-sessions.ts";

/** Preserve the long-lived observation contract. The stable id remains suitable for tabs,
 * pins and read routes; ephemeral adoption capabilities are deliberately not part of this DTO. */
export function devObservationDto<T extends CcSessionMeta>(meta: T): Omit<T, "_path"> {
  const dto: any = { ...meta };
  delete dto._path;
  // 历史持久化（onboarding-sessions.json）或底层 stat.mtimeMs 可能带小数，对外 DTO 统一规整为整数毫秒
  if (typeof dto.mtime === "number" && Number.isFinite(dto.mtime)) dto.mtime = Math.floor(dto.mtime);
  return dto;
}

/** An offset belongs to one transcript file. A resumed rollout can have a different prefix and size. */
export function readDevObservation<T extends { offset: number }>(path: string, after: number, revision: string | null, read: (path: string, after: number, before?: number, fullText?: boolean) => T, before?: number): T & { revision?: string } {
  if (!Number.isSafeInteger(after) || after < 0 || (before !== undefined && (!Number.isSafeInteger(before) || before <= 0))) throw new Error("无效的会话偏移");
  if (revision === null) return read(path, after, before);
  const { dev, ino, birthtimeNs } = statSync(path, { bigint: true });
  const current = createHash("sha256").update(`${path}\0${dev}:${ino}:${birthtimeNs}`).digest("base64url");
  return { ...read(path, revision === current ? after : 0, revision === current ? before : undefined, true), revision: current };
}
