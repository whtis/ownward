// 路径包含判断：target 是不是在 root 之内。
//
// 本仓早期的边界检查统一写成 `p.startsWith(root + "/")`。POSIX 上没问题，
// Windows 上分隔符是 `\`，于是 `C:\a\b`.startsWith(`C:\a` + "/") 恒为 false——
// 所有子路径都被判成越界。表现是：目录选择器能列出仓库，但一个都选不中
// （"目录不在授权范围（architecture.allowedRoots）内"），派发任务、vault 笔记、
// 项目记忆、roles 全部卡死。方向上是 fail closed，安全，但功能没了。
//
// kernel/extensions/runtime.ts 里的新代码已经用 `sep` 写对了，这里把老代码统一过来。
// 注意大小写：NTFS 不区分大小写，但 realpathSync 会给出规范化后的大小写，
// 所以这里保持逐字比较，不引入 POSIX 上会放宽语义的大小写折叠。
import { realpathSync } from "fs";
import { sep } from "path";

/** Windows 下 Git 常吐出小写盘符 `c:\...` 而 `realpathSync` 吐出大写 `C:\...`；
 *  仅对盘符首字母做大写归一，不在 POSIX 或文件名上做任何大小写折叠。 */
export function normalizeDriveLetter(p: string): string {
  return /^[a-z]:(?=[\\/]|$)/.test(p) ? p[0].toUpperCase() + p.slice(1) : p;
}

/** 统一展开软链与 Windows 8.3 短路径（如 `RUNNER~1` → `runneradmin`，与 `git.exe` 的 GetFinalPathNameByHandleW 一致）。 */
export function canonicalRealpathSync(p: string): string {
  const fn = typeof realpathSync.native === "function" ? realpathSync.native : realpathSync;
  return normalizeDriveLetter(fn(p));
}

function normalizeWinComparand(p: string): string {
  const s = normalizeDriveLetter(p.replace(/\//g, "\\"));
  if (/^[A-Za-z]:\\+$/.test(s)) return `${s[0]}:\\`;
  if (s === "\\") return "\\";
  return s.replace(/\\+$/, "");
}

/** target 在 root 之内，或就是 root 本身。 */
export function isWithin(root: string, target: string): boolean {
  if (process.platform === "win32") {
    const r = normalizeWinComparand(root);
    const t = normalizeWinComparand(target);
    if (!r || !t) return t === r;
    if (t === r) return true;
    return t.startsWith(r.endsWith("\\") ? r : `${r}\\`);
  }
  const r = normalizeDriveLetter(root);
  const t = normalizeDriveLetter(target);
  if (t === r) return true;
  return t.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** target 严格在 root 之内（等于 root 不算）。 */
export function isStrictlyWithin(root: string, target: string): boolean {
  if (process.platform === "win32") {
    return normalizeWinComparand(target) !== normalizeWinComparand(root) && isWithin(root, target);
  }
  return normalizeDriveLetter(target) !== normalizeDriveLetter(root) && isWithin(root, target);
}
