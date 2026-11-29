import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { DATA } from "./util.ts";

/** 确保远程访问令牌文件存在（0700 目录 + 0600 文件）：启动与 Web 设置保存 listen="all" 时共用。 */
export function ensureApiToken(dataRoot = DATA): string {
  const dir = join(dataRoot, "secrets");
  const file = join(dir, "api-token.txt");
  try {
    const existing = readFileSync(file, "utf8").trim();
    if (existing) {
      try { chmodSync(dir, 0o700); chmodSync(file, 0o600); } catch { /* best-effort */ }
      return existing;
    }
  } catch { /* generate on first use */ }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* mkdir does not reset existing dir mode */ }
  const token = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  writeFileSync(file, token, { mode: 0o600 });
  return token;
}
