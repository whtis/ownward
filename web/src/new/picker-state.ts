// ＋ 新建选择器的开关（W8 从 NewPicker.tsx 拆出）：左轨 ＋、手机浮钮、N 键、⌘K 只需要这几行，随主包；
// 选择器本体（NewPicker.tsx + 联系人分组 + 角色头像）是 app.tsx 里的 import()，第一次打开（或首屏闲下来预取）才拉。
// 打开时的预热分在两处，这里不静态引 pane.tsx（它属于「工作」页那一块 chunk，引了就会被拽回 main.js）：
// app.tsx 预取「工作」页，pane.tsx 自己订阅 pickerOpen 预取派发表单与草稿态。
import { loadRoles } from "../roles/store.ts";
import { pickerOpen } from "./picker-open.ts";

export { pickerOpen };
/** 打开时顺手预热角色列表（派发表单 / 草稿态的预热见上） */
export function openPicker() { pickerOpen.value = true; void loadRoles(); }
export function closePicker() { pickerOpen.value = false; }
