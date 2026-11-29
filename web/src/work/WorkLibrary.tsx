// 保留跨角色的工作检索、随便问历史、归档和旁观入口；与默认状态侧栏各自管理筛选与开合。
import { List } from "./List.tsx";

export function WorkLibrary() {
  return <section class="nx-item nx-work-library"><List /></section>;
}
