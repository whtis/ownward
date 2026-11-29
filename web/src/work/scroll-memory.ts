// 每个事项的聊天滚动位置（本次页面会话内）：角色工作区在事项之间来回切换时回到原来读到的位置。
// 只给角色工作区的对话（Item → ChatView）用，不碰主助手 / 旁观 / 随便问；不写 localStorage（换了窗口高度或内容会变，存下来反而跳）。
export type ScrollMemory = { get(key: string): number | null; set(key: string, top: number): void };
const positions = new Map<string, number>();
export const chatScrollMemory: ScrollMemory = {
  get(key) { const v = positions.get(key); return v === undefined ? null : v; },
  set(key, top) { if (key && Number.isFinite(top) && top >= 0) positions.set(key, top); },
};
