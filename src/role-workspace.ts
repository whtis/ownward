// 领域工作区必须在源码/vault 之外：DATA 默认位于源码 checkout/data，直接在里面跑 CLI 会继承宿主仓库与指令。
import { realpathSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
import { DATA, SOURCE_ROOT, cfg, ensureDir, expandHome } from "./util.ts";
import { isWithin } from "./path-within.ts";
import { VAULT_ROOT } from "./paths.ts";

const roleWorkspaceBase = (home = homedir()) => join(home, ".ownward", "workspaces");

export function roleWorkspaceRoot(dataRoot = DATA, opts: { create?: boolean } = {}): string {
  const namespace = new Bun.CryptoHasher("sha256").update(resolve(dataRoot)).digest("hex").slice(0, 20);
  const root = join(roleWorkspaceBase(), namespace);
  if (opts.create !== false) ensureDir(root);
  const actual = realpathSync(root);
  // 受管命名空间不能借软链指向另一角色或运行环境；HOME 自身允许系统级规范化。
  if (actual !== join(roleWorkspaceBase(realpathSync(homedir())), namespace)) throw new Error("领域工作区路径已重定向");
  const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
  // 改目录到服务重载之间，当前使用的记忆库和即将启用的目录都不能当成工作区。
  if (isWithin(canonical(SOURCE_ROOT), actual) || isWithin(canonical(VAULT_ROOT), actual)
      || (cfg.vault?.root && isWithin(canonical(expandHome(cfg.vault.root)), actual))) {
    throw new Error("领域工作区不能位于源码或记忆库中");
  }
  return actual;
}
