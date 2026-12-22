// 按需懒加载飞书机器人绑定弹层，保持主包与首屏 JS 体积零增长。
import { lazyPage } from "../lazy.tsx";
import type { LarkBotBindModalProps } from "./LarkBotBindModal.tsx";

export const LazyLarkBotModal = lazyPage<LarkBotBindModalProps>(() =>
  import("./LarkBotBindModal.tsx").then((m) => m.LarkBotBindModal),
);
