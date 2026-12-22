// Vault 物理路径边界守卫（红线 3 强化版）：
// 所有读写操作统一以规范化的真实 VAULT_ROOT 为唯一信任根，
// 同时执行带分隔符的词法前缀校验、真实根目录校验、已有父目录与目标文件软链检查，
// 防止通过大小写别名（APFS/NTFS）、vault 内符号链接或被重定向的父目录绕过边界与只读保护。
import { existsSync, lstatSync, realpathSync } from "fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { isStrictlyWithin, isWithin } from "./path-within.ts";

const nativeRealpath = (p: string): string => (realpathSync.native ?? realpathSync)(p);

export type SafeVaultPathResult =
  | { ok: true; lexical: string; physical: string; relPosix: string; code?: undefined; msg?: undefined }
  | { ok: false; code: "invalid" | "forbidden"; msg: string; lexical?: undefined; physical?: undefined; relPosix?: undefined };

/** 解析 vault 根目录的真实物理路径（兼容 vault 根目录自身是软链，以及首次初始化尚未建出目录的场景） */
function resolveRealVaultRoot(rootAbs: string): string | null {
  if (existsSync(rootAbs)) {
    try { return nativeRealpath(rootAbs); } catch { return null; }
  }
  const tail: string[] = [];
  let cur = rootAbs;
  while (!existsSync(cur)) {
    try {
      // 悬空软链拒绝
      if (lstatSync(cur).isSymbolicLink()) return null;
    } catch { /* 确实尚未创建 */ }
    const parent = dirname(cur);
    if (parent === cur) return null;
    tail.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cur = parent;
  }
  try {
    const realBase = nativeRealpath(cur);
    return tail.length ? join(realBase, ...tail) : realBase;
  } catch {
    return null;
  }
}

/** 解析并校验 vault 内部路径（允许 vaultRoot 自身是软链，但严禁 vault 内部存在指向外部或目标的软链） */
export function resolveSafeVaultPath(
  vaultRoot: string,
  targetPath: string,
  opts: { rejectSymlink?: boolean; mustBeMarkdown?: boolean; allowRoot?: boolean } = {},
): SafeVaultPathResult {
  const rootAbs = resolve(vaultRoot);
  const fullAbs = isAbsolute(targetPath) ? resolve(targetPath) : resolve(rootAbs, targetPath);

  if (opts.mustBeMarkdown && !fullAbs.toLowerCase().endsWith(".md")) {
    return { ok: false, code: "invalid", msg: "只允许访问 Markdown（.md）文件" };
  }

  const realRoot = resolveRealVaultRoot(rootAbs);
  if (!realRoot) {
    return { ok: false, code: "forbidden", msg: "vault 根目录不可访问" };
  }

  const within = (base: string, child: string) => (opts.allowRoot ? isWithin(base, child) : isStrictlyWithin(base, child));
  let walkBase = "";
  if (within(rootAbs, fullAbs)) walkBase = rootAbs;
  else if (within(realRoot, fullAbs)) walkBase = realRoot;
  else return { ok: false, code: "forbidden", msg: "路径越界：不在 vault 目录内" };

  // 逐段检查 vaultRoot 之下的已有目录与目标文件，拦住任何中间/叶节点符号链接
  const relFromRoot = relative(walkBase, fullAbs);
  const segments = relFromRoot ? relFromRoot.split(sep).filter(Boolean) : [];
  let cur = walkBase;
  let lastExisting = existsSync(walkBase) ? walkBase : "";
  let remainingIdx = existsSync(walkBase) ? segments.length : 0;

  if (existsSync(walkBase)) {
    for (let i = 0; i < segments.length; i++) {
      cur = join(cur, segments[i]);
      if (!existsSync(cur)) {
        // 悬空软链 existsSync 为 false，用 lstatSync 补检
        try {
          const lst = lstatSync(cur);
          if (lst.isSymbolicLink()) {
            return { ok: false, code: "forbidden", msg: "路径包含符号链接，拒绝访问" };
          }
        } catch { /* 确实尚未创建 */ }
        remainingIdx = i;
        break;
      }
      try {
        const lst = lstatSync(cur);
        if (lst.isSymbolicLink()) {
          if (opts.rejectSymlink) {
            return { ok: false, code: "forbidden", msg: "vault 内路径包含符号链接，拒绝写入" };
          }
          const realCur = nativeRealpath(cur);
          if (!isStrictlyWithin(realRoot, realCur)) {
            return { ok: false, code: "forbidden", msg: "符号链接指向 vault 之外，拒绝访问" };
          }
        }
        // P0-06 ①：写路径禁止对多链接硬链文件（nlink > 1）执行原地写入，防通过同卷硬链绕过只读保护或改写 vault 外文件
        if (opts.rejectSymlink && lst.isFile() && lst.nlink > 1) {
          return { ok: false, code: "forbidden", msg: "目标文件存在硬链接（共享 inode），拒绝写入" };
        }
        const realCur = nativeRealpath(cur);
        if (!(realCur === realRoot || isStrictlyWithin(realRoot, realCur))) {
          return { ok: false, code: "forbidden", msg: "真实路径超出 vault 根目录，拒绝访问" };
        }
        lastExisting = cur;
      } catch {
        return { ok: false, code: "forbidden", msg: "路径状态无法校验，拒绝访问" };
      }
    }
  }

  let physical: string;
  try {
    const realExisting = lastExisting ? nativeRealpath(lastExisting) : realRoot;
    const tail = segments.slice(remainingIdx);
    physical = tail.length ? join(realExisting, ...tail) : realExisting;
  } catch {
    return { ok: false, code: "forbidden", msg: "无法解析目标真实路径，拒绝访问" };
  }

  if (!within(realRoot, physical)) {
    return { ok: false, code: "forbidden", msg: "物理路径越界：不在 vault 目录内" };
  }

  const relPosix = relative(realRoot, physical).split(sep).join("/");
  return { ok: true, lexical: fullAbs, physical, relPosix };
}

/** 校验任意目录是否严格位于已验证的真实 vaultRoot 之下（不含目录软链越界） */
export function ensureRealDirWithinVault(vaultRoot: string, dirPath: string): SafeVaultPathResult {
  return resolveSafeVaultPath(vaultRoot, dirPath, { rejectSymlink: true, allowRoot: false });
}

/** 对已有文件路径解析规范化物理路径（用于只读检测：即使通过符号链接或大小写别名也能命中真实托管文件） */
export function physicalPathIfExists(p: string): string | null {
  try {
    if (!existsSync(p)) return null;
    return nativeRealpath(p);
  } catch {
    // 存在但无法解析（如断链或权限异常）：返回 null 交由上层 fail-closed 处理
    try {
      lstatSync(p);
      return resolve(dirname(p), p);
    } catch {
      return null;
    }
  }
}
