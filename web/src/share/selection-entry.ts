import { lazyPage } from "../lazy.tsx";

// 正文提取和分享预览按需加载，首屏只留入口。
export const SelectionShare = lazyPage(() => import("./SelectionShare.tsx").then((m) => m.SelectionShare), { quiet: true });
