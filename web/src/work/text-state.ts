import { signal } from "@preact/signals";

export const textDialog = signal<{ title: string; body: string } | null>(null);
export function showText(title: string, body: string) { textDialog.value = { title, body }; }
