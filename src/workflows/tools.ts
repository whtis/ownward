// 受限的单工作树文本工具。绝不解释 shell、正则表达式或来自模型的工作区与身份参数。
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, readFileSync,
  readdirSync, realpathSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { AgentToolDef, ToolCaller } from "../agent-tool-registry.ts";
import type { WorkTask } from "../dispatch.ts";

const MAX_FILE = 512 * 1024, PAGE = 16_000;
const restricted = /^(?:node_modules|vendor|dependencies|build|dist|out|target|coverage|generated|artifacts|data|vault|prompts|scripts?|bin|launchd|ci|deploy|deployment|infra|hooks?|private|keys?|certs?|android|ios)$/i;
const sensitive = /(?:^|[._-])(?:secrets?|credentials?|tokens?|passwords?|api[-_]?keys?|private[-_]?keys?|auth|ssh|keychain|keystores?|env|settings|config(?:uration)?|deploy(?:ment)?|stage|ship|release|publish|install|build|verify|migration|signing)(?:[._-]|$)/i;
const textFile = /\.(?:ts|tsx|js|jsx|css|html|vue|svelte|md|txt|kt|swift|rs|go|py|java|c|cpp|h|hpp)$/i;

function allowed(path: string): boolean {
  return path.length <= 512 && path.split("/").every(part =>
    /^[\p{L}\p{N}_@+()\[\] -][\p{L}\p{N}_@+()\[\]. -]*$/u.test(part) && part.trim() === part
    && !part.endsWith(".") && !restricted.test(part) && !sensitive.test(part));
}

/** 提交前的 diff 检查共用此规则。不能提交工作流说明、构建/部署入口和依赖元数据。 */
export function workflowWritablePath(path: string): boolean {
  return /^(?:src|web\/src|tests|docs)\//.test(path) && allowed(path) && textFile.test(path)
    && !/(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|SELF|Makefile|Dockerfile|Jenkinsfile)(?:\.|$)/i.test(path);
}

const canonicalPath = (p: string) => (realpathSync.native ?? realpathSync)(p);

function worktree(t: WorkTask) {
  const root = canonicalPath(t.cwd), project = canonicalPath(t.projectDir);
  if (!lstatSync(t.cwd).isDirectory() || root === project) throw new Error("需要独立工作树");
  const dot = join(root, ".git"), info = lstatSync(dot);
  if (!info.isFile() || info.size > 4096 || info.nlink !== 1) throw new Error("无效的工作树");
  const gitdir = /^gitdir: (.+)$/.exec(readFileSync(dot, "utf8").trim())?.[1];
  if (!gitdir) throw new Error("无效的工作树");
  const meta = canonicalPath(resolve(root, gitdir));
  if (dirname(meta) !== join(project, ".git", "worktrees")
    || canonicalPath(resolve(meta, readFileSync(join(meta, "gitdir"), "utf8").trim())) !== dot) {
    throw new Error("工作树不属于当前项目");
  }
  return root;
}

// 逐级 lstat，拒绝链接和大小写别名。目标文件再通过 fd 校验身份，之后只用该 fd 操作。
function checked(root: string, path: string) {
  if (path && !allowed(path)) throw new Error("受限路径");
  let file = root;
  for (const part of path ? path.split("/") : []) {
    file = join(file, part);
    if (lstatSync(file).isSymbolicLink()) throw new Error("不支持符号链接");
  }
  if (canonicalPath(file) !== file) throw new Error("路径不匹配");
  return file;
}

function withText<T>(root: string, path: string, op: "read" | "replace" | "create", apply: (old: string, fd: number) => T): T {
  if (!allowed(path) || !textFile.test(path)) throw new Error("仅支持源码与文本");
  const creating = op === "create";
  if (creating) checked(root, dirname(path) === "." ? "" : dirname(path));
  const file = creating ? join(root, path) : checked(root, path);
  const before = creating ? null : lstatSync(file);
  if (before && (!before.isFile() || before.nlink !== 1 || before.size > MAX_FILE)) throw new Error("仅支持普通小文本");
  const flags = creating ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
    : op === "replace" ? constants.O_RDWR : constants.O_RDONLY;
  const fd = openSync(file, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644);
  try {
    const opened = fstatSync(fd), current = lstatSync(checked(root, path));
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > MAX_FILE || [before, current].some(
      s => s && (s.dev !== opened.dev || s.ino !== opened.ino))) throw new Error("文件已变化");
    const old = creating ? "" : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
    if (old.includes("\0")) throw new Error("不支持二进制文件");
    return apply(old, fd);
  } finally { closeSync(fd); }
}

function directory(root: string, path: string) {
  return readdirSync(checked(root, path), { withFileTypes: true }).filter(e =>
    allowed(e.name) && (e.isDirectory() || (e.isFile() && textFile.test(e.name))))
    .map(e => (path ? path + "/" : "") + e.name + (e.isDirectory() ? "/" : "")).sort();
}

export function workflowFiles(task: WorkTask, args: Record<string, unknown>) {
  const root = worktree(task);
  const { action, query, oldText, text, offset = 0 } = args;
  const path = args.path === undefined || args.path === "." ? "" : args.path;
  if (typeof path !== "string" || (path && !allowed(path))
    || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new Error("路径或 offset 无效");
  if (action === "list") {
    const files = directory(root, path);
    return { files: files.slice(offset, offset + 100), total: files.length };
  }
  if (action === "search") {
    if (typeof query !== "string" || !query || query.length > 256) throw new Error("请提供 1-256 字符的 query");
    const matches: { path: string; line: number; text: string }[] = [];
    let remaining = 512, budget = 8 * 1024 * 1024;
    const stack = lstatSync(checked(root, path)).isDirectory() ? directory(root, path).reverse() : [path];
    while (stack.length && remaining-- > 0 && budget > 0 && matches.length < 40) {
      const file = stack.pop()!;
      if (file.endsWith("/")) {
        stack.push(...directory(root, file.slice(0, -1)).reverse());
        continue;
      }
      let old: string;
      try { old = withText(root, file, "read", value => value); } catch { continue; }
      budget -= old.length;
      const lines = old.split("\n");
      for (let i = 0; i < lines.length && matches.length < 40; i++) {
        const at = lines[i]!.indexOf(query);
        if (at >= 0) matches.push({ path: file, line: i + 1, text: lines[i]!.slice(Math.max(0, at - 80), at + 240) });
      }
    }
    return { matches, truncated: !!stack.length || matches.length === 40 };
  }
  if (action === "read") return withText(root, path, action, old => ({ text: old.slice(offset, offset + PAGE), total: old.length }));
  if (action !== "replace" && action !== "create") throw new Error("未知操作");
  if (task.roomSeat !== "dev" || !workflowWritablePath(path)) throw new Error("此节点或路径禁止写入");
  if (typeof text !== "string" || text.includes("\0") || Buffer.byteLength(text) > MAX_FILE) throw new Error("需要有效的 text");
  return withText(root, path, action, (old, fd) => {
    let next = text;
    if (action === "replace") {
      if (typeof oldText !== "string" || !oldText || !old.includes(oldText)
        || old.indexOf(oldText) !== old.lastIndexOf(oldText)) throw new Error("oldText 必须唯一匹配");
      next = old.replace(oldText, () => text);
    }
    const bytes = Buffer.from(next);
    if (bytes.length > MAX_FILE) throw new Error("文件过大");
    for (let pos = 0; pos < bytes.length;) {
      const written = writeSync(fd, bytes, pos, bytes.length - pos, pos);
      if (!written) throw new Error("写入未完成");
      pos += written;
    }
    ftruncateSync(fd, bytes.length);
    return { path, bytes: bytes.length };
  });
}

async function run(caller: ToolCaller, args: Record<string, unknown>) {
  const { mainTask: t, sessionId, commandId, runId } = caller;
  if (caller.kind !== "workflow" || !caller.sessionLive || !t.workflowAttemptId || !t.roomId || !t.roomSeat
    || !commandId || !runId || t.id !== sessionId) throw new Error("缺少工作流执行身份");
  const [{ isActiveAttempt }, { guardCallerLive }, { loadTasks }] = await Promise.all([
    import("./runtime.ts"), import("../agent-mcp.ts"), import("../dispatch.ts"),
  ]);
  await guardCallerLive(caller);
  // 请求体读取或模块导入期间可能恰好中断、换轮或已完成。重新读取权威任务，校验后同步执行。
  const live = loadTasks().find(x => x.id === t.id);
  if (!live || live.status !== "running" || live.cwd !== t.cwd || live.projectDir !== t.projectDir
    || live.workflowAttemptId !== t.workflowAttemptId || live.roomId !== t.roomId || live.roomSeat !== t.roomSeat
    || live.commandId !== commandId || live.runId !== runId || !isActiveAttempt(t.workflowAttemptId, t.roomId, t.id, commandId)) {
    throw new Error("工作流轮次已结束或身份已变更");
  }
  return workflowFiles(live, args);
}

export const workflowFilesTool: AgentToolDef = {
  name: "workflow_files", kinds: ["workflow"], lab: "rooms",
  description: "仅本节点的 Git 工作树。list 列目录，read 读文本，offset 从 0 开始。search 按 query 字面搜索，截断时缩小 path。path 使用相对路径，list/search 默认根目录。仅研发可在 src/、web/src/、tests/、docs/ 下用 replace 将唯一 oldText 换为 text，或用 create 在已有目录新建 text 文件。禁止敏感文件、链接和脚本。",
  inputSchema: { type: "object", required: ["action"], properties: {
    action: { type: "string", enum: ["list", "read", "search", "replace", "create"] },
    path: { type: "string" }, query: { type: "string" }, oldText: { type: "string" }, text: { type: "string" }, offset: { type: "integer" },
  } },
  handler: run,
};
