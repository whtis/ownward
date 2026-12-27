import { parseAgyExtraMcpServers, type AgyMcpServerStdio } from "../agent-tools.ts";

// 参数内容可能是任意位置的凭据。仅在同一版配置、同一程序和原字段内允许引用已保存的值。
// 参数引用带原始下标，以便排序和重复；不允许把参数搬到可公开返回的程序名位置。
const MASK = "••••••••";
const argRef = (_: unknown, index: number) => MASK + "#" + index;
const SENSITIVE_KEY = /(?:password|secret|token|api[-_]?key|credential)/i;
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const plainString = (x: unknown): x is string => typeof x === "string" && !x.includes("\0");
const program = (x: unknown): x is string => plainString(x) && !!x.trim() && !x.startsWith(MASK) && !/[\r\n]/.test(x);

// 运行时可忽略旧的、重复的或不受支持的条目，编辑器不能因为隐藏它们而把它们从配置里删掉。
function editableServers(value: unknown) {
  const parsed = parseAgyExtraMcpServers(value);
  if (!Array.isArray(value) || parsed.length !== value.length) return null;
  for (const [i, raw] of value.entries()) {
    if (!record(raw) || Object.keys(raw).some((k) => !["name", "command", "args", "env"].includes(k))) return null;
    const row = parsed[i]!;
    if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.length !== row.args.length)) return null;
    if (raw.env !== undefined) {
      if (!Array.isArray(raw.env) && !record(raw.env)) return null;
      if (Object.keys(raw.env).length !== row.env.length || new Set(row.env.map((e) => e.name)).size !== row.env.length) return null;
    }
  }
  return parsed;
}

export function redact(value: unknown, keyHint?: string): unknown {
  if (keyHint && SENSITIVE_KEY.test(keyHint) && typeof value === "string" && value) return MASK;
  if (keyHint === "command") {
    if (!Array.isArray(value)) return [];
    return value.map((item, i) => i === 0 && program(item) ? item : argRef(item, i));
  }
  if (keyHint === "mcpServers") {
    // 只返回支持编辑的 stdio 字段。旧版还允许 env 是对象，统一在这里转成列表。
    const servers = editableServers(value);
    if (!servers) return [null]; // 保留数组类型同时标记不可编辑，防止浏览器回退成空列表。
    return servers.map(({ name, command, args, env }) => ({
      name, command, args: args.map(argRef), env: env.map(({ name }) => ({ name, value: MASK })),
    }));
  }
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (record(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  return value;
}

function restoreArgs(args: unknown, saved?: string[], command = false): string[] {
  if (!Array.isArray(args) || (command && !program(args[0]))) throw new Error("请填写启动程序和有序参数");
  return args.map((arg, i) => {
    if (!plainString(arg) || (command && !arg)) throw new Error("参数必须是有效字符串");
    if (!arg.startsWith(MASK)) return arg;
    const index = Number(arg.slice(MASK.length + 1));
    if (!Number.isSafeInteger(index) || index < (command ? 1 : 0) || (command && !i) || argRef(null, index) !== arg || !plainString(saved?.[index])) {
      throw new Error("原参数已失效，更换程序或服务名后请重新填写参数");
    }
    return saved![index]!;
  });
}

function restoreEnv(raw: unknown, saved?: AgyMcpServerStdio): AgyMcpServerStdio["env"] {
  const entries = record(raw) ? Object.entries(raw).map(([name, value]) => ({ name, value })) : raw;
  if (!Array.isArray(entries)) throw new Error("环境变量应为名称和值列表");
  const seen = new Set<string>();
  return entries.map((item) => {
    if (!record(item) || !plainString(item.name) || !item.name.trim() || /[=\r\n]/.test(item.name) ||
        item.name.startsWith(MASK) || seen.has(item.name) || !plainString(item.value)) throw new Error("环境变量名称无效、重复或缺少值");
    const { name, value } = item;
    seen.add(name);
    if (!value.startsWith(MASK)) return { name, value };
    const original = saved?.env.find((entry) => entry.name === name);
    if (!original || value !== MASK) throw new Error("原环境变量已失效，更换程序、服务名或变量名后请重新填写");
    return { name, value: original.value };
  });
}

function restoreServers(value: unknown, current: unknown, allowRefs: boolean): unknown[] {
  if (!Array.isArray(value)) throw new Error("MCP 服务应为列表");
  const saved = editableServers(current);
  if (!saved) throw new Error("当前 MCP 配置包含无法编辑的条目，已保留原配置");
  const seen = new Set(["ownward"]);
  return value.map((server) => {
    if (!record(server) || Object.keys(server).some((key) => !["name", "command", "args", "env"].includes(key))) throw new Error("仅支持本地 stdio 服务");
    const { name, command } = server;
    if (!plainString(name) || !/^[A-Za-z0-9._-]{1,64}$/.test(name) || seen.has(name)) throw new Error("MCP 服务名无效、重复或使用了保留名 ownward");
    if (!program(command) || command !== command.trim()) throw new Error("请填写有效的 MCP 启动程序");
    seen.add(name);
    const original = allowRefs ? saved.find((s) => s.name === name && s.command === command) : undefined;
    const resolved = {
      name, command,
      args: restoreArgs(server.args === undefined ? [] : server.args, original?.args),
      env: restoreEnv(server.env === undefined ? [] : server.env, original),
    };
    // 未编辑的服务保留原始格式，包括 env 的对象形式。
    if (original && Array.isArray(current) && JSON.stringify(original) === JSON.stringify(resolved)) {
      const raw = current.find((entry) => record(entry) && typeof entry.name === "string" && entry.name.trim() === name);
      if (raw) return raw;
    }
    return resolved;
  });
}

/** 未提交当前 sourceDigest 时，调用方只能提交新值，不能引用快照中的敏感内容。 */
export function restoreProtected(path: string, value: unknown, current: unknown, allowRefs: boolean): unknown {
  if (/^\/providers\/[^/]+\/command$/.test(path)) {
    return restoreArgs(value, allowRefs && Array.isArray(value) && Array.isArray(current) && current[0] === value[0] ? current : undefined, true);
  }
  if (path === "/providers/agy/mcpServers") return restoreServers(value, current, allowRefs);
  return value;
}
