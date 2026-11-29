// ⌘K 的设置项索引：schema 里每个可编辑字段一条，选中 = 去那一节并定位高亮（?tab=settings&item=<节>&field=<pointer>）。
// 由 Palette 在面板打开后 import() 再拉 /api/settings/schema：标签表（control-model）和归节表（placement）不进 main.js、也不进面板本身那一块。
// 匹配的字和设置页搜索同一份（search-model.ts fieldTexts）：中文标签、pointer、分组 / 块名、多选项的选项名（「跳过评审」）、英文译文。
import { getJSON } from "../api.ts";
import { loadEnglishDictionary } from "../english-dictionary.ts";
import { fieldLabel, flattenSchema } from "../settings/control-model.ts";
import { BLOCKS, placeOf } from "../settings/placement.ts";
import { fieldTexts } from "../settings/search-model.ts";
import { SETTINGS_SECTIONS } from "../settings/sections.ts";
import type { SettingsSchema } from "../settings/types.ts";
import type { PalItem } from "./model.ts";

type Tr = (k: string, ...a: Array<string | number>) => string;

export function settingItems(schema: SettingsSchema | null | undefined, t: Tr, en: Record<string, string> = {}): PalItem[] {
  const out: PalItem[] = [];
  for (const f of flattenSchema(schema)) {
    const at = placeOf(f.pointer);
    if (!f.metadata?.editable || !at) continue;
    const sec = SETTINGS_SECTIONS.find((s) => s.id === at[0])!, block = BLOCKS[at[0]]?.[at[1]]?.title;
    out.push({
      key: `field:${f.pointer}`, group: "setting", label: fieldLabel(f.pointer, t),
      hint: [t(sec.label), block && block !== sec.label ? t(block) : ""].filter(Boolean).join(" · "),
      // fieldTexts 第一项是 pointer：单独放 ptr，只在输入以 / 开头时参与匹配（不然「pr」「model」命中一大片）
      terms: fieldTexts(f, (s) => t(s), en).slice(1).filter(Boolean).join(" "), ptr: f.pointer,
      target: { route: { tab: "settings", item: at[0], field: f.pointer } },
    });
  }
  return out;
}

/** 面板打开后调一次；读不到 schema 就是没有设置项（页面、分节入口照常） */
export async function loadSettingItems(t: Tr): Promise<PalItem[]> {
  const [schema, en] = await Promise.all([
    getJSON<SettingsSchema>("/api/settings/schema").catch(() => null),
    loadEnglishDictionary(),
  ]);
  return settingItems(schema, t, en);
}
