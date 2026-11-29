// 来源页的 tab 选择（纯逻辑，tabs-model.test.ts 测）：飞书 / 外部会话 / 通知流，默认停在上次看的。
export type SourceTab = "lark" | "observe" | "feed";
export const SOURCE_TABS: { key: SourceTab; label: string }[] = [
  { key: "lark", label: "飞书" },
  { key: "observe", label: "外部会话" },
  { key: "feed", label: "通知流" },
];

export function visibleTabs(_sources?: Record<string, unknown> | null): SourceTab[] {
  return SOURCE_TABS.map((x) => x.key);
}
export function pickTab(saved: string | null, sources: Record<string, unknown> | null | undefined): SourceTab {
  const vis = visibleTabs(sources);
  if (saved && (vis as string[]).includes(saved)) return saved as SourceTab;
  return sources?.lark === false ? "observe" : "lark";
}
