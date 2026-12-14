// 审批策略：Kernel 替人回答「这一步要不要问人」。2026-11-03 用户定：在任务自己的工作区里读、改、跑测试、
// 提交、推分支、开 PR、合 integration 都自动放行；只有合进主干、发 release / 部署、对外发消息、
// 碰工作区外面和凭据这几类才停下来问人。
//
// 为什么不用「全部放行」（bypass）：那个模式下 CLI 不再走审批通道，下面这些禁区就拦不住了。
// 这里保留审批通道，由 Kernel 按策略自动作答，人只看到真正要拍板的那几种。
// 拿不准的一律问人：宁可多问一次，不能把一次合主干放过去（规则 9 的反面也成立：不许假装安全）。
import { homedir, tmpdir } from "os";
import { posix, win32 } from "path";
import { normalizeDriveLetter } from "./path-within.ts";
import { splitShell, stripWrappers } from "./verify-commands.ts";

export interface PolicyContext {
  /** 任务能动的目录：cwd + extraDirs（绝对路径） */
  roots: readonly string[];
  /** 当前分支（git rev-parse），不带参数的 git push 推的是它 */
  branch?: string | null;
  /** 只有合进这些分支才问人。支持末尾 /*（release/*） */
  protectedBranches: readonly string[];
  /** gh pr merge 的 PR 号 → 目标分支（Kernel 查好再判；查不到就问人） */
  prBases?: Readonly<Record<string, string>>;
  /** Ownward daemon 自己的端口（dashboard.port）：访问它的命令一律问人。缺省 4517 */
  selfPorts?: readonly number[];
}
export type PolicyVerdict = { decision: "allow"; why: string } | { decision: "ask"; why: string; needPrBase?: string };

const allow = (why: string): PolicyVerdict => ({ decision: "allow", why });
const ask = (why: string, needPrBase?: string): PolicyVerdict => ({ decision: "ask", why, ...(needPrBase ? { needPrBase } : {}) });

const TMP_ROOTS = [
  tmpdir(),
  "/tmp",
  "/private/tmp",
  "/var/folders",
  ...(process.env.TEMP ? [process.env.TEMP] : []),
  ...(process.env.TMP ? [process.env.TMP] : []),
];
const SECRET = /(?:^|[\s\\/'"=])(?:\.ssh[\\/]|\.aws[\\/]|\.gnupg[\\/]|\.netrc\b|\.npmrc\b|\.pypirc\b|id_rsa|id_ed25519|\.env(?:\.[\w-]+)?(?=$|[\s'"])|credentials(?:\.json)?\b|[\\/]secrets?[\\/]|\.codex[\\/]auth\.json|\.claude[\\/]\.credentials|core-token\b|api-token\.txt\b|keychain\b)/i;
const SECRET_CMD = /^(?:security\s+(?:find-|dump-|export)|cmdkey\s+\/list|op\s+(?:read|item)|gh\s+auth\s+token|printenv\b|env$|set$)/i;

function isWinPathLike(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/** 路径在不在任务能动的目录里（含临时目录）。相对路径按 cwd 算，cwd 就是 roots[0] */
export function within(path: string, roots: readonly string[], cwd = roots[0]): boolean {
  const home = homedir();
  const winMode = isWinPathLike(path) || (cwd ? isWinPathLike(cwd) : false) || roots.some(isWinPathLike);
  if (winMode) {
    if (path === "/tmp" || path.startsWith("/tmp/")) return true;
    const winHome = isWinPathLike(home) ? home : (cwd && isWinPathLike(cwd) ? cwd.slice(0, 3) + "Users\\Default" : home);
    let p = path.replace(/^~(?=[\\/]|$)/, winHome);
    if (!win32.isAbsolute(p)) {
      if (!cwd) return false;
      p = win32.join(cwd, p);
    }
    p = normalizeDriveLetter(win32.normalize(p));
    const candidates = [...roots, ...TMP_ROOTS.filter(isWinPathLike)];
    return candidates.some((r) => {
      const n = normalizeDriveLetter(win32.normalize(r)).replace(/\\+$/, "");
      if (!n) return false;
      const prefix = /^[A-Za-z]:$/.test(n) ? `${n}\\` : `${n}\\`;
      return p === n || p === `${n}\\` || p.startsWith(prefix);
    });
  }
  const posixHome = isWinPathLike(home) ? "/Users/default" : home;
  let p = path.replace(/^~(?=\/|$)/, posixHome);
  if (!posix.isAbsolute(p)) { if (!cwd) return false; p = posix.join(cwd, p); }
  p = posix.normalize(p);
  return [...roots, ...TMP_ROOTS.filter((r) => !isWinPathLike(r))].some((r) => { const n = posix.normalize(r).replace(/\/+$/, ""); return p === n || p.startsWith(n + "/"); });
}

export function isProtected(branch: string, protectedBranches: readonly string[]): boolean {
  const b = branch.replace(/^refs\/heads\//, "").replace(/^\+/, "");
  return protectedBranches.some((p) => p.endsWith("/*") ? b.startsWith(p.slice(0, -1)) : b === p);
}

// 发布 / 部署 / 对外：一律问人
const RELEASE: { re: RegExp; why: string }[] = [
  { re: /^gh\s+release\s+(?:create|upload|edit|delete)\b/, why: "发 GitHub release" },
  { re: /^(?:npm|pnpm|yarn|bun|cargo|gem|twine|poetry)\s+publish\b|^twine\s+upload\b/, why: "发布包" },
  { re: /^docker\s+push\b/, why: "推镜像" },
  { re: /^(?:kubectl\s+(?:apply|delete|rollout|scale|set|patch|edit|replace)|helm\s+(?:install|upgrade|uninstall|rollback)|terraform\s+(?:apply|destroy)|pulumi\s+up|vercel\b|fly\s+deploy|flyctl\s+deploy|wrangler\s+(?:deploy|publish)|serverless\s+deploy|sls\s+deploy|eb\s+deploy|gcloud\s+.*\bdeploy\b|aws\s+.*\b(?:deploy|update-service|update-function-code)\b)/, why: "部署" },
  { re: /^(?:make|just|task)\s+(?:\S+\s+)*?(?:deploy|release|publish|prod)\b/, why: "部署 / 发布目标" },
  { re: /^(?:\.\/|bash\s+|sh\s+)?\S*(?:deploy|release|publish)\S*\.sh\b/, why: "部署 / 发布脚本" },
  { re: /^(?:own|bin\/own)\s+(?:stage\s+promote|stage\b[^\n]*\s--ship|apply|evolve)\b|^(?:(?:bash|sh)\s+)?(?:\.\/|[\w.~$\/-]*\/)?scripts\/stage\.sh\s+(?:promote\b|[^\n]*--ship\b)|^(?:bash\s+)?(?:\.\/)?install\.sh\b/, why: "Ownward 上生产" },
  { re: /^lark-cli\s+(?:\S+\s+)*?(?:\+?send|reply|message|im\s+\+|im\s+messages|mail\s+\+send|mail\s+send)\b/, why: "发飞书消息 / 邮件" },
  { re: /^(?:sudo|su|runas)\b/, why: "提权" },
  { re: /^(?:mkfs|diskutil|shutdown|reboot|launchctl\s+(?:bootout|unload|remove)|schtasks(?:\.exe)?\s+\/(?:create|delete|change)|sc(?:\.exe)?\s+(?:stop|delete|config)|reg(?:\.exe)?\s+(?:add|delete|import)|Stop-Service|Remove-Service)\b/i, why: "改系统" },
];

/** git push 的目标分支：显式 refspec 取冒号右边；没写就是当前分支 */
function pushTargets(args: string[], branch: string | null | undefined): { targets: string[]; tags: boolean } {
  const pos = args.filter((a) => !a.startsWith("-"));
  const tags = args.some((a) => a === "--tags" || a === "--follow-tags" || a === "--mirror" || a === "--all");
  const refspecs = pos.slice(1);   // pos[0] 是 remote
  if (!refspecs.length) return { targets: branch ? [branch] : [], tags };
  const dest = (r: string) => { const d = r.includes(":") ? r.slice(r.lastIndexOf(":") + 1) : r.replace(/^\+/, ""); return d === "HEAD" || d === "" ? (branch ?? "") : d; };
  return { targets: refspecs.map(dest).filter(Boolean), tags };
}

function words(s: string): string[] { return (s.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^['"]|['"]$/g, "")); }

/** 一条 Bash 命令：逐段判，任一段要问人就问人 */
/** 命令里出现 daemon 自己的地址（127.0.0.1 / localhost / [::1] / 0.0.0.0 + dashboard.port）：curl / wget / python / node fetch 都算。
 *  评审第 2 条：agent 能 curl 本机接口拿到待批 id、自己批自己、切全部放行、往别的任务塞「用户的决定」 */
export function touchesSelfApi(command: string, ports: readonly number[] = [4517]): boolean {
  const ps = ports.filter((p) => Number.isSafeInteger(p) && p > 0).map(String);
  if (!ps.length) return false;
  return new RegExp(`(?:127\\.0\\.0\\.1|localhost|\\[::1\\]|0\\.0\\.0\\.0|::1)\\s*:\\s*(?:${ps.join("|")})(?!\\d)`, "i").test(command);
}

export function judgeBash(command: string, ctx: PolicyContext): PolicyVerdict {
  const cmd = command.trim();
  if (!cmd) return ask("空命令");
  if (touchesSelfApi(cmd, ctx.selfPorts ?? [4517])) return ask("访问 Ownward 自己的接口");
  if (/\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/.test(cmd)) return ask("下载即执行（curl | sh）");
  if (/\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|]*\|\s*(?:iex|Invoke-Expression)\b/i.test(cmd)) return ask("下载即执行（iwr | iex）");
  // heredoc 的正文是喂给 python / cat 的数据，不是 shell：拿出来单独扫发版和凭据关键字，剩下的才按 shell 判
  const { shell, bodies } = splitHeredocs(cmd);
  for (const b of bodies) { const hit = scanScript(b); if (hit) return ask(`脚本里${hit}`); }
  // 命令替换：里面的命令同样按这套规则判。转义过的 \` \$ 和单引号里的是字面量
  const live = shell.replace(/'[^']*'/g, "''").replace(/\\[`$]/g, "");
  if (/`/.test(live)) return ask("反引号命令替换");
  for (const m of live.matchAll(/\$\(([^()]*)\)/g)) { const v = judgeBash(m[1], ctx); if (v.decision === "ask") return v; }
  return judgeShell(shell, ctx);
}

/** 拆出 heredoc 正文（<<EOF … EOF）：shell 部分留下 <<EOF 本身，正文另交 */
export function splitHeredocs(cmd: string): { shell: string; bodies: string[] } {
  const lines = cmd.split("\n"), out: string[] = [], bodies: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const tags = [...lines[i].matchAll(/<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/g)].map((m) => m[2]);
    for (const tag of tags) {
      const body: string[] = [];
      while (i + 1 < lines.length && lines[i + 1].trim() !== tag) body.push(lines[++i]);
      if (i + 1 < lines.length) i++;   // 跳过结束标记
      bodies.push(body.join("\n"));
    }
  }
  return { shell: out.join("\n"), bodies };
}
/** 脚本正文里藏着的发版 / 部署 / 凭据：只认明确的字样，拿不准的交给工作区边界去管 */
function scanScript(body: string): string | null {
  if (/\bgit\b[^\n]*\bpush\b/.test(body) && /\b(?:main|master|release)\b/.test(body)) return "有推主干 / release 的字样";
  if (/\bgh\b[^\n]*\b(?:release\s+create|pr\s+merge)\b/.test(body)) return "有发版 / 合 PR 的字样";
  if (/\b(?:npm|pnpm|bun|cargo)\s+publish\b|\bkubectl\s+apply\b|\bterraform\s+apply\b|\bhelm\s+(?:install|upgrade)\b/.test(body)) return "有发布 / 部署的字样";
  if (/(?:^|[\s\\/'"=])(?:\.ssh[\\/]|\.aws[\\/]|id_rsa|id_ed25519|\.codex[\\/]auth\.json|\.claude[\\/]\.credentials|core-token|keychain)/i.test(body)) return "碰到凭据";
  return null;
}

function judgeShell(cmd: string, ctx: PolicyContext): PolicyVerdict {
  let branch = ctx.branch ?? null, cwd = ctx.roots[0];
  for (const seg of splitShell(cmd)) {
    if (!seg.text) continue;
    const body = stripWrappers(seg.text).body.trim();
    if (!body) continue;
    // source .env 只是把变量加载进环境，不打印内容；cat / grep / head .env、printenv、env 会把凭据打进上下文
    if (!/^(?:source|\.)\s+\S*\.env(?:\.[\w-]+)?$/.test(body) && (SECRET.test(body) || SECRET_CMD.test(body))) return ask("碰到凭据");
    for (const r of RELEASE) if (r.re.test(body)) return ask(r.why);
    const w = words(body);
    // cd 到工作区外面：后面的改动看不清落在哪，改动类命令问人；只读的照样放
    if (w[0] === "cd" || w[0] === "pushd") {
      const to = w[1] ?? "~";
      cwd = within(to, ctx.roots, cwd)
        ? (isWinPathLike(to) || posix.isAbsolute(to) ? to : (cwd && isWinPathLike(cwd) ? win32.join(cwd, to) : posix.join(cwd ?? "", to)))
        : `!outside:${to}`;
      continue;
    }
    const outside = cwd?.startsWith("!outside:");
    if (w[0] === "git") {
      const sub = w.find((x, i) => i > 0 && !x.startsWith("-") && !(w[i - 1] === "-C" || w[i - 1] === "-c")) ?? "";
      // 切分支会改「不带参数的 git push」推到哪；`checkout -- 文件` 是恢复文件，不是切分支
      if ((sub === "checkout" || sub === "switch") && !w.includes("--")) { const b = w.slice(w.indexOf(sub) + 1).filter((x) => !x.startsWith("-")).pop(); if (b) branch = b; }
      if (sub === "tag") {
        // 带名字才是打 / 删 tag；-l / --list / --contains / --sort / -n 这些是查询
        const args = w.slice(w.indexOf("tag") + 1);
        const listing = args.some((a) => /^(?:-l|--list|--contains|--no-contains|--points-at|--merged|--no-merged|-n\d*|--sort(?:=.*)?|--format(?:=.*)?|--column)$/.test(a));
        if (!listing && args.some((a) => !a.startsWith("-"))) return ask("打 tag");
        continue;
      }
      if (sub === "push") {
        const args = w.slice(w.indexOf("push") + 1);
        const { targets, tags } = pushTargets(args, branch);
        if (tags) return ask("推 tag / 推全部分支");
        if (!targets.length) return ask("看不出推到哪个分支");
        if (args.some((a) => a.startsWith(":") || a === "--delete" || a === "-d")) return ask("删除远端分支");
        const hit = targets.find((t) => isProtected(t, ctx.protectedBranches));
        if (hit) return ask(`推到受保护分支 ${hit}`);
        continue;
      }
      if (outside && !["status", "log", "diff", "show", "branch", "rev-parse", "fetch", "remote", "ls-remote", "grep", "blame", "merge-base", "rev-list", "cat-file", "describe", "config", "reflog", "cherry", "for-each-ref", "shortlog", "ls-files", "ls-tree", "name-rev", "show-ref", "count-objects", "tag"].includes(sub)) return ask("在工作区外面改 git 仓库");
      continue;
    }
    if (w[0] === "gh") {
      if (w[1] === "pr" && w[2] === "merge") {
        const pr = w.slice(3).find((x) => /^\d+$/.test(x) || /\/pull\/\d+/.test(x))?.match(/\d+$/)?.[0];
        // 不带号 = 合当前分支的 PR，Kernel 用 gh pr view 不带号去查
        const key = pr ?? "current", base = ctx.prBases?.[key];
        if (!base) return ask(pr ? `要查 PR #${pr} 合到哪` : "要查当前分支的 PR 合到哪", key);
        if (isProtected(base, ctx.protectedBranches)) return ask(`把 PR ${pr ? `#${pr} ` : ""}合进受保护分支 ${base}`);
        continue;
      }
      if (w[1] === "api" && w.some((x, i) => (x === "-X" || x === "--method") && !/^get$/i.test(w[i + 1] ?? ""))) return ask("gh api 写操作");
      if (w[1] === "repo" && ["delete", "archive", "edit", "rename"].includes(w[2] ?? "")) return ask("改仓库设置");
      continue;
    }
    // 写文件的命令：目标在工作区外面就问人
    if (/^(?:rm|mv|cp|rsync|chmod|chown|ln|tee|truncate|dd|touch|mkdir|rmdir)\b/.test(body)) {
      const targets = w.slice(1).filter((x) => !x.startsWith("-"));
      const bad = (w[0] === "cp" || w[0] === "mv" || w[0] === "rsync" || w[0] === "ln") ? targets.slice(-1) : targets;
      if (outside || bad.some((t) => !within(t, ctx.roots, cwd))) return ask(`${w[0]} 碰到工作区外面`);
      continue;
    }
    // 重定向写文件。引号里的 > 是数据（SQL 的 ->>、python 的 a>b），先剥掉
    const unquoted = body.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "Q");
    for (const m of unquoted.matchAll(/(?:^|[^<>&\d=-])>{1,2}\s*([^\s&|;<>]+)/g)) {
      const target = m[1];
      if (target === "/dev/null" || target.startsWith("&")) continue;
      // 绝对路径看它本身；相对路径跟着 cd 走，cd 到外面了就算外面
      if ((posix.isAbsolute(target.replace(/^~/, "/")) || isWinPathLike(target)) ? !within(target, ctx.roots) : (outside || !within(target, ctx.roots, cwd))) return ask("写到工作区外面");
    }
    if (/\bsed\s+(?:-\S*i|--in-place)/.test(body) && outside) return ask("在工作区外面改文件");
  }
  return allow("工作区内的常规操作");
}

const READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead"]);
const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SAFE_TOOLS = new Set(["TodoWrite", "Task", "Agent", "ToolSearch", "WebFetch", "WebSearch", "BashOutput", "KillShell", "TaskStop", "Skill", "EnterPlanMode", "ExitPlanMode", "LSP"]);

/** 一次工具调用要不要问人。认不出的工具一律问人 */
export function judgeToolUse(toolName: string, input: any, ctx: PolicyContext): PolicyVerdict {
  if (toolName === "Bash") return judgeBash(String(input?.command ?? ""), ctx);
  const path = String(input?.file_path ?? input?.notebook_path ?? input?.path ?? "");
  if (READ_TOOLS.has(toolName)) return path && SECRET.test(` ${path}`) ? ask("读凭据文件") : allow("只读");
  if (WRITE_TOOLS.has(toolName)) {
    if (!path) return ask("看不出改哪个文件");
    if (SECRET.test(` ${path}`)) return ask("改凭据文件");
    return within(path, ctx.roots) ? allow("改工作区里的文件") : ask("改工作区外面的文件");
  }
  if (SAFE_TOOLS.has(toolName)) return allow("不碰外部的工具");
  if (toolName.startsWith("mcp__ownward__") || /^mcp_ownward_[a-z][a-z0-9_]{1,63}$/.test(toolName)) return allow("Ownward 自己的工具");
  return ask(`认不出的工具 ${toolName}`);
}
