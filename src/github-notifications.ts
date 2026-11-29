import { connectorConfig, connectorEnabled } from "./connector-config.ts";
// 配置仓库白名单时直接查对应仓库端点，避免先拉全账号通知再过滤。
export function githubNotificationCommands(repositories?: unknown): string[][] {
  if (repositories === undefined || (Array.isArray(repositories) && !repositories.length)) return [["gh", "api", "notifications", "--method", "GET", "--paginate", "--slurp", "-f", "per_page=100"]];
  if (!Array.isArray(repositories) || repositories.length > 20 || repositories.some((r) => typeof r !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r) || r.split("/").some((p) => p === "." || p === ".."))) throw new Error("GitHub repositories 白名单无效");
  return [...new Set<string>(repositories)].map((r) => ["gh", "api", `repos/${r}/notifications`, "--method", "GET", "--paginate", "--slurp", "-f", "per_page=100"]);
}
export function parseGithubNotifications(raw: string): any[] {
  const parsed = JSON.parse(raw || "[]"); if (!Array.isArray(parsed)) throw new Error("GitHub notifications 响应不是数组");
  return Array.isArray(parsed[0]) ? parsed.flat() : parsed;
}

export function heartbeatGithubCommands(config: Record<string, any>): string[][] {
  return connectorEnabled(config, "github") ? githubNotificationCommands(connectorConfig(config, "github").repositories) : [];
}
