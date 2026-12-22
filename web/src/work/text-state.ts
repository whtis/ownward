import { signal } from "@preact/signals";

export interface LocalFileTarget {
  path: string;
  label?: string;
  output?: boolean;
  lineStart?: number;
  lineEnd?: number;
}

export const textDialog = signal<{ title: string; body: string } | null>(null);
export const localFileModal = signal<LocalFileTarget | null>(null);
export function showText(title: string, body: string) { textDialog.value = { title, body }; }
