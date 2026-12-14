import { openSideFile } from "../side-pane/actions.ts";
import { localFileModal, type LocalFileTarget } from "./text-state.ts";
export { localFileModal, type LocalFileTarget };

export function openLocalFile(
  path: string,
  opts: { label?: string; lineStart?: number; lineEnd?: number; modal?: boolean } = {},
) {
  const clean = String(path || "").trim();
  if (!clean) return;
  const inNativeDialog = typeof document !== "undefined" && Boolean(document.querySelector("dialog[open]"));
  if (opts.modal || inNativeDialog) {
    localFileModal.value = { path: clean, label: opts.label, lineStart: opts.lineStart, lineEnd: opts.lineEnd };
    return;
  }
  openSideFile(clean, { label: opts.label, lineStart: opts.lineStart, lineEnd: opts.lineEnd });
}

export function closeLocalFile() {
  localFileModal.value = null;
}

export function parseLocalLineAttr(raw: string | undefined): { lineStart?: number; lineEnd?: number } {
  if (!raw) return {};
  const m = /^(\d+)(?:-(\d+))?$/.exec(raw.trim());
  if (!m) return {};
  const lineStart = Number.parseInt(m[1]!, 10);
  const lineEnd = m[2] ? Number.parseInt(m[2], 10) : lineStart;
  if (!Number.isFinite(lineStart) || lineStart < 1) return {};
  return { lineStart, lineEnd: Number.isFinite(lineEnd) && lineEnd >= lineStart ? lineEnd : lineStart };
}
