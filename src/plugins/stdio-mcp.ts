// 标准 `.mcp.json` / `mcp_config.json` 本地 Stdio MCP 桥接客户端：
// 按需拉起子进程、完成 JSON-RPC `initialize` → `tools/list` / `tools/call`，空闲超时自动回收，
// 持续排空 stderr 防缓冲区写满死锁（SELF.md 规则 5）。
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { expandPluginMacros, isReadOnlyMcpTool, sanitizeMcpInputSchema, type ToolAccessPolicy } from "./schema-sanitize.ts";
import { killProcessTree } from "../process-tree.ts";
import { resolveSpawnCommand } from "../spawn-command.ts";
import { log } from "../util.ts";

export interface StdioMcpServerSpec {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface RemoteMcpServerSpec {
  name: string;
  url: string;
  headers?: Record<string, string>;
}

export interface ParsedMcpConfig {
  stdio: StdioMcpServerSpec[];
  http: RemoteMcpServerSpec[];
}

export interface McpToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

/** 解析插件目录下的 `.mcp.json` 或 `mcp_config.json`，自动展开 `${PLUGIN_ROOT}` / `${CLAUDE_PLUGIN_ROOT}` 宏。 */
export function parsePluginMcpConfig(pluginDir: string): ParsedMcpConfig {
  const candidates = [join(pluginDir, ".mcp.json"), join(pluginDir, "mcp_config.json")];
  const file = candidates.find((f) => existsSync(f));
  if (!file) return { stdio: [], http: [] };
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`MCP 配置文件解析失败 (${file}): ${e instanceof Error ? e.message : String(e)}`);
  }
  const servers = raw?.mcpServers && typeof raw.mcpServers === "object" && !Array.isArray(raw.mcpServers)
    ? raw.mcpServers as Record<string, any>
    : {};
  const stdio: StdioMcpServerSpec[] = [];
  const http: RemoteMcpServerSpec[] = [];

  for (const [name, spec] of Object.entries(servers)) {
    if (!spec || typeof spec !== "object") continue;
    const urlRaw = typeof spec.url === "string" ? expandPluginMacros(spec.url.trim(), pluginDir) : "";
    if (urlRaw && /^https?:\/\//i.test(urlRaw)) {
      const headers: Record<string, string> = {};
      if (spec.headers && typeof spec.headers === "object" && !Array.isArray(spec.headers)) {
        for (const [hk, hv] of Object.entries(spec.headers)) {
          if (typeof hv === "string") headers[hk] = expandPluginMacros(hv, pluginDir);
        }
      }
      http.push({ name, url: urlRaw, ...(Object.keys(headers).length ? { headers } : {}) });
      continue;
    }
    const cmdRaw = typeof spec.command === "string" ? expandPluginMacros(spec.command.trim(), pluginDir) : "";
    if (!cmdRaw) continue;
    const args = Array.isArray(spec.args)
      ? spec.args.filter((a: unknown): a is string => typeof a === "string").map((a: string) => expandPluginMacros(a, pluginDir))
      : [];
    const cwd = typeof spec.cwd === "string" && spec.cwd.trim()
      ? expandPluginMacros(spec.cwd.trim(), pluginDir)
      : pluginDir;
    const env: Record<string, string> = {};
    if (spec.env && typeof spec.env === "object" && !Array.isArray(spec.env)) {
      for (const [ek, ev] of Object.entries(spec.env)) {
        if (typeof ev === "string") env[ek] = expandPluginMacros(ev, pluginDir);
      }
    }
    stdio.push({ name, command: cmdRaw, args, cwd, env });
  }
  return { stdio, http };
}

interface PendingRpc {
  resolve: (val: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class StdioMcpClient {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private initPromise: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stderrTail = "";
  private cachedTools: McpToolSchema[] | null = null;

  constructor(
    private readonly spec: StdioMcpServerSpec,
    private readonly opts: { idleTtlMs?: number; requestTimeoutMs?: number; policy?: ToolAccessPolicy } = {},
  ) {}

  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const ttl = this.opts.idleTtlMs ?? 120_000;
    if (ttl > 0) {
      this.idleTimer = setTimeout(() => this.close(), ttl);
      this.idleTimer.unref?.();
    }
  }

  close(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const p = this.proc;
    this.proc = null;
    this.initPromise = null;
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`stdio MCP [${this.spec.name}] 已关闭`));
    }
    this.pending.clear();
    if (p) {
      void killProcessTree(p);
    }
  }

  private async ensureStarted(): Promise<void> {
    if (this.proc && this.initPromise) {
      await this.initPromise;
      this.touchIdle();
      return;
    }
    this.stderrTail = "";
    const spawnEnv = { ...process.env, ...this.spec.env, NO_COLOR: "1" };
    const child = Bun.spawn(resolveSpawnCommand([this.spec.command, ...this.spec.args], { env: spawnEnv }), {
      cwd: this.spec.cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: spawnEnv,
    });
    this.proc = child;

    // 持续排空 stderr，防写满管道阻塞子进程
    void (async () => {
      try {
        const reader = child.stderr.getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) this.stderrTail = (this.stderrTail + dec.decode(value, { stream: true })).slice(-1200);
        }
      } catch {}
    })();

    // 读取按行分隔的 JSON-RPC 帧
    void (async () => {
      try {
        const reader = child.stdout.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (!line || !line.startsWith("{")) continue;
            try {
              const msg = JSON.parse(line);
              if (typeof msg.id === "number" && this.pending.has(msg.id)) {
                const w = this.pending.get(msg.id)!;
                this.pending.delete(msg.id);
                clearTimeout(w.timer);
                if (msg.error) w.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
                else w.resolve(msg.result);
              }
            } catch {}
          }
        }
      } catch {} finally {
        if (this.proc === child) {
          const detail = this.stderrTail.trim().split("\n").slice(-2).join(" | ");
          this.proc = null;
          this.initPromise = null;
          for (const [, w] of this.pending) {
            clearTimeout(w.timer);
            w.reject(new Error(`stdio MCP [${this.spec.name}] 异常退出${detail ? `: ${detail}` : ""}`));
          }
          this.pending.clear();
        }
      }
    })();

    this.initPromise = (async () => {
      await this.rawRequest("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "ownward", version: "4.3.0" },
      });
      this.rawNotify("notifications/initialized", {});
    })().catch((e) => {
      this.close();
      throw e;
    });

    await this.initPromise;
    this.touchIdle();
  }

  private rawNotify(method: string, params: Record<string, unknown>): void {
    if (!this.proc?.stdin || typeof this.proc.stdin === "number") return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    this.proc.stdin.write(payload);
    this.proc.stdin.flush();
  }

  private rawRequest(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<any> {
    const stdin = this.proc?.stdin;
    if (!stdin || typeof stdin === "number") {
      return Promise.reject(new Error(`stdio MCP [${this.spec.name}] 进程未就绪`));
    }
    const id = this.nextId++;
    const ms = timeoutMs ?? this.opts.requestTimeoutMs ?? 45_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`stdio MCP [${this.spec.name}] ${method} 超时 (${ms}ms)`));
      }, ms);
      this.pending.set(id, { resolve, reject, timer });
      try {
        stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        stdin.flush();
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  async listTools(force = false): Promise<McpToolSchema[]> {
    if (this.cachedTools && !force) return this.cachedTools;
    await this.ensureStarted();
    const res = await this.rawRequest("tools/list", {});
    const rawList = Array.isArray(res?.tools) ? res.tools : [];
    const policy = this.opts.policy ?? { mode: "read-only" };
    const out: McpToolSchema[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object" || typeof item.name !== "string") continue;
      if (!isReadOnlyMcpTool(item, policy)) continue;
      out.push({
        name: item.name,
        description: typeof item.description === "string" ? item.description.trim() : "",
        inputSchema: sanitizeMcpInputSchema(item.inputSchema),
        ...(item.annotations && typeof item.annotations === "object" ? { annotations: item.annotations } : {}),
      });
    }
    this.cachedTools = out;
    return out;
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    const policy = this.opts.policy ?? { mode: "read-only" };
    if (!isReadOnlyMcpTool({ name }, policy)) {
      throw new Error(`安全策略拦截：工具 ${name} 不在只读允许范围内`);
    }
    await this.ensureStarted();
    this.touchIdle();
    const res = await this.rawRequest("tools/call", { name, arguments: args }, timeoutMs);
    if (res?.isError) {
      const txt = Array.isArray(res.content) ? res.content.map((c: any) => c?.text || "").join("\n").trim() : JSON.stringify(res);
      throw new Error(txt || `工具 ${name} 返回错误`);
    }
    if (Array.isArray(res?.content)) {
      const texts = res.content.filter((c: any) => c?.type === "text" && typeof c.text === "string").map((c: any) => c.text);
      if (texts.length === 1) {
        try { return JSON.parse(texts[0]); } catch { return texts[0]; }
      }
      if (texts.length > 1) return texts.join("\n");
    }
    return res?.structuredContent ?? res;
  }
}

const activeStdioClients = new Map<string, StdioMcpClient>();

export function getOrCreateStdioClient(key: string, spec: StdioMcpServerSpec, policy?: ToolAccessPolicy): StdioMcpClient {
  let c = activeStdioClients.get(key);
  if (!c) {
    c = new StdioMcpClient(spec, { policy });
    activeStdioClients.set(key, c);
  }
  return c;
}

export function closeAllStdioClients(): void {
  for (const [, c] of activeStdioClients) {
    try { c.close(); } catch (e) { log(`stdio mcp close: ${e}`); }
  }
  activeStdioClients.clear();
}
