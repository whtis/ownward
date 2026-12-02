import { closeSync, fstatSync, openSync, readSync } from "fs";
import { AGENT_IMAGE_PROVIDER_LINE_MAX_BYTES } from "./runner/agent-images.ts";

const PAGE_BYTES = 256 * 1024;

function bytes(fd: number, from: number, to: number): Buffer {
  const buf = Buffer.allocUnsafe(to - from);
  return buf.subarray(0, readSync(fd, buf, 0, buf.length, from));
}

function previousLineEnd(fd: number, before: number): number {
  while (before > 0) {
    const from = Math.max(0, before - PAGE_BYTES);
    const newline = bytes(fd, from, before).lastIndexOf(10);
    if (newline >= 0) return from + newline + 1;
    before = from;
  }
  return 0;
}

/** Keep JSONL byte cursors on complete lines, including multibyte text and lines larger than a page. */
export function observationWindow(path: string, after: number, before?: number) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const end = previousLineEnd(fd, Math.min(before ?? size, size));
    let start = after <= end ? after : 0;
    let offset = end;
    if (!start && end > PAGE_BYTES) {
      const from = end - PAGE_BYTES, tail = bytes(fd, from, end);
      const firstEnd = from + tail.indexOf(10) + 1;
      start = firstEnd < end ? firstEnd : previousLineEnd(fd, end - 1);
    } else if (start && end - start > PAGE_BYTES) {
      const page = bytes(fd, start, start + PAGE_BYTES);
      const last = page.lastIndexOf(10);
      if (last >= 0) offset = start + last + 1;
      else {
        for (let from = start + PAGE_BYTES; from < end; from += PAGE_BYTES) {
          const next = bytes(fd, from, Math.min(from + PAGE_BYTES, end)).indexOf(10);
          if (next >= 0) { offset = from + next + 1; break; }
        }
      }
    }
    const length = offset - start;
    const skipped = length > AGENT_IMAGE_PROVIDER_LINE_MAX_BYTES;
    return { text: skipped ? "" : bytes(fd, start, offset).toString("utf8"), offset, start, skipped };
  } finally { closeSync(fd); }
}
