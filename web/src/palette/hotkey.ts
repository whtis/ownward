// ⌘K / Ctrl+K 开关面板。随主包（就这几行），面板本体在 Palette.tsx 里按需 import()。
import { signal } from "@preact/signals";

export const paletteOpen = signal(false);
let bound = false;
export function bindPaletteHotkey() {
  if (bound) return;
  bound = true;
  addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k" && !e.isComposing) {
      e.preventDefault();
      paletteOpen.value = !paletteOpen.value;
    }
  });
}

/** 面板里「新建」要打开 ＋ 选择器：由 app.tsx 注进来，不让面板 chunk 直接 import NewPicker.tsx——
 *  那样 new.css 会被 Bun 拆成一份没人加载的 chunk-*.css（release 快照只认 chunk-*.js，src/release/build.test.ts） */
export const paletteHooks: { openNew: () => void } = { openNew: () => {} };
