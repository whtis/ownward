import { readFileSync } from "fs";
import { agentToolsFile, type AgentToolsFile } from "./agent-tools.ts";
import { dashboardPort, writeFileAtomic } from "./util.ts";

// 配对重启后，自动续聊可能先于手工操作。仅校正已有本机授权的端口，不授予新工具或续签。
// 地址更新失败时不向 Runner 提交，避免旧端口已经被其他服务占用。
export function refreshGrantedToolAddress(dataRoot: string, sessionId: string): void {
  const file = agentToolsFile(dataRoot, sessionId);
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (e: any) { if (e.code === "ENOENT") return; throw e; }
  const grant = JSON.parse(text) as AgentToolsFile;
  if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp\/agent$/.test(grant?.url) || !grant.token) return;
  const url = `http://127.0.0.1:${dashboardPort()}/mcp/agent`;
  if (grant.url !== url) writeFileAtomic(file, JSON.stringify({ ...grant, url }));
}
