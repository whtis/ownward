// ＋ 新建选择器的开关（W8 从 NewPicker.tsx 拆出）：左轨 ＋、手机浮钮、N 键、⌘K 只需要这几行，随主包；
// 选择器本体（NewPicker.tsx + 联系人分组 + 角色头像）是 app.tsx 里的 import()，第一次打开（或首屏闲下来预取）才拉。
// app.tsx 预取选择器时并行预热「工作」页和正文框，这里不静态引 pane.tsx，避免把它拽回 main.js。
import { loadRoles } from "../roles/store.ts";
import { pickerOpen } from "./picker-open.ts";

export { pickerOpen };
/** 打开时顺手预热角色列表（派发表单 / 草稿态的预热见上） */
export function openPicker() { pickerOpen.value = true; void loadRoles(); }
export function closePicker() { pickerOpen.value = false; }
