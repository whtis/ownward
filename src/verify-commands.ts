// 认出「验证类」命令（测试 / verify / 类型检查），并判断它的退出码能不能代表结果。
// 汇报卡上的「✓ 通过 / ✗ 失败」只能来自这里认出、且退出码可信的那一次——不从输出文本里猜（SELF.md 规则 9）。
//
// 只认「真的在跑」的那条：测试命令必须在命令位置上（行首、&& ; | 之后、cd / timeout / env / npx 这类壳之后），
// `cat verify.sh`、`git commit -m "make bun test pass"`、`echo pytest` 都不算——它们退出 0 不代表测试通过。
// 退出码什么时候不可信：后面接了管道（`bun test 2>&1 | tail -20`，没开 pipefail 时管道的退出码是 tail 的），
// 后面任何位置出现 `||`（`bun test && echo PASS || echo FAIL` 失败也退 0）、`;` / 换行（看到的是最后那条的）、
// 后台 `&`，或前面是 `a || bun test`（a 成功就根本没跑）。这些只能说「跑过、看不出结果」。
// 纯函数、零依赖：Runner 里的 Claude 适配层和 daemon 里的投影都用它。

/** trust：exit = 退出码就是这条命令的结果；pass-only = 前后还 && 了别的命令，0 一定是通过、非零分不清是谁挂的；
 *  none = 退出码被管道 / || / ; / 后台吞了，只能说「跑过」 */
export type VerifyTrust = "exit" | "pass-only" | "none";
/** label 是汇报卡上的短名（bun test）；scope 是实际跑的那一段（bun test src/a.test.ts），同名不同范围的不能互相覆盖 */
export interface VerifyCommand { label: string; trust: VerifyTrust; scope: string }
/** 命令的退出状态：ok 退出 0 / fail 非零 / unfinished 没跑完（超时、转后台）/ not-run 根本没跑（被拦、被拒、中断） */
export type ExitState = "ok" | "fail" | "unfinished" | "not-run";

/** 拿到退出状态后的结论：true 通过 / false 失败 / null 看不出 */
export function verifyOutcome(trust: VerifyTrust, exit: boolean | ExitState): boolean | null {
  const state: ExitState = exit === true ? "ok" : exit === false ? "fail" : exit;
  if (trust === "none" || state === "unfinished" || state === "not-run") return null;
  if (state === "ok") return true;
  return trust === "exit" ? false : null;
}

/** Claude Code Bash 工具的 tool_result → 退出状态。真跑过但非零退出的，结果文本以「Exit code N」开头；
 *  被拦（<tool_use_error>）、权限被拒、被打断的不是这个开头——命令没跑，不能记成失败 */
export function claudeBashExit(isError: unknown, text: string): ExitState {
  const t = String(text ?? "").trimStart();
  if (isError !== true) return /^Command (?:running in background|was (?:manually |auto-?)?backgrounded)/i.test(t) ? "unfinished" : "ok";
  if (!/^Exit code \d+/.test(t)) return "not-run";
  return /Command timed out/i.test(t.slice(0, 400)) ? "unfinished" : "fail";
}

// 顺序敏感：更具体的在前。全部锚在这一段的开头（命令位置），label 是汇报卡上显示的短名
const PATTERNS: { re: RegExp; label: (m: RegExpMatchArray) => string }[] = [
  { re: /^(?:(?:bash|sh|zsh)\s+)?(?:\.\/|[\w.~$\\/-]*[\\/])?verify\.sh(?=\s|$)/, label: () => "verify.sh" },
  { re: /^bun(?:\.exe)?\s+(?:run\s+)?(?:\.[\\/]|[\w.~$:\\/-]*[\\/])?verify-windows\.ts(?=\s|$)/i, label: () => "verify-windows.ts" },
  { re: /^(?:[\w.~$:\\/-]*[\\/])?own(?:\.cmd)?\s+stage(?!\s+(?:status|stop|promote)\b)(?=\s|$)/i, label: () => "own stage" },
  { re: /^bun(?:\.exe)?\s+test\b/i, label: () => "bun test" },
  { re: /^(npm|pnpm|yarn|bun)(?:\.(?:cmd|exe))?\s+(?:run\s+)?(test|typecheck|type-check|check|verify)\b/i, label: (m) => `${m[1].toLowerCase()} ${m[2].toLowerCase()}` },
  { re: /^(jest|vitest)\b/, label: (m) => m[1] },
  { re: /^(?:python3?\s+-m\s+)?pytest\b/, label: () => "pytest" },
  { re: /^(go|deno|flutter|dart|swift)\s+test\b/, label: (m) => `${m[1]} test` },
  { re: /^cargo\s+(test|check|clippy)\b/, label: (m) => `cargo ${m[1]}` },
  { re: /^(?:\.[\\/])?gradlew?(?:\.bat)?\s+(?:[^\n]*?\s)?(\S*?[Tt]est\w*|check|lint)(?=\s|$)/, label: (m) => `gradle ${m[1].replace(/^.*:/, "")}` },
  { re: /^mvnw?(?:\.cmd|\.bat)?\s+(?:[^\n]*?\s)?(test|verify)(?=\s|$)/, label: (m) => `mvn ${m[1]}` },
  { re: /^xcodebuild\s[^\n]*\btest\b/, label: () => "xcodebuild test" },
  { re: /^make\s+(test|check)\b/, label: (m) => `make ${m[1]}` },
  { re: /^tsc\s[^\n]*--noEmit\b/, label: () => "tsc --noEmit" },
];

// 命令前面的壳：环境变量、计时 / 限时、包管理器的 exec 层，退出码原样透传。剥掉之后才是真正跑的程序
const WRAPPER = /^(?:\w+=(?:'[^']*'|"[^"]*"|[^\s'"]*)\s+|(?:env|time|exec|command|nohup|rtk\s+proxy|npx(?:\s+-y)?|bunx|pnpx|(?:pnpm|yarn)\s+exec|(?:uv|poetry|pipenv)\s+run)\s+|caffeinate(?:\s+-\w+)*\s+|nice(?:\s+-n\s*-?\d+)?\s+|g?timeout(?:\s+-[\w-]+(?:\s+\S+)?)*\s+\d+(?:\.\d+)?[smhd]?\s+)/;
// 会改写退出码的壳：剥掉照样认，但结论只能是「看不出」（实测 `rtk test sh -c 'exit 4'` 退 0；只有 rtk proxy 原样透传）
const OPAQUE = /^rtk\s+(?!proxy\b)(?:(?:test|err|summary|log)\s+)?/;
export function stripWrappers(s: string): { body: string; opaque: boolean } {
  let t = s.replace(/^[({]\s*/, "").trim(), opaque = false;
  if (/^!\s/.test(t)) { t = t.slice(1).trim(); opaque = true; }   // `! bun test` 把退出码取反：失败退 0，只能说看不出
  for (let n = 0; n < 8; n++) {
    let next = t.replace(WRAPPER, "");
    if (next === t && OPAQUE.test(t)) { next = t.replace(OPAQUE, ""); opaque = true; }
    if (next === t) break;
    t = next;
  }
  return { body: t, opaque };
}

export type Seg = { text: string; op: string };   // op = 紧跟在这一段后面的操作符（"" = 到头了）
/** 按 shell 的列表 / 管道操作符切段；引号里的不切，2>&1 / &> / >&2 是重定向不是后台，# 注释丢掉 */
export function splitShell(cmd: string): Seg[] {
  const segs: Seg[] = []; let cur = "", q = "";
  const push = (op: string) => { segs.push({ text: cur.trim(), op }); cur = ""; };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i], nx = cmd[i + 1] ?? "";
    if (q) {
      cur += ch;
      if (ch === "\\" && q === '"' && nx) cur += cmd[++i];
      else if (ch === q) q = "";
      continue;
    }
    if (ch === "\\") { if (nx === "\n") { cur += " "; i++; } else { cur += ch + nx; i++; } continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === "#" && (!cur || /\s$/.test(cur))) { while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++; continue; }
    if (ch === "&" && nx === "&") { push("&&"); i++; continue; }
    if (ch === "|" && nx === "|") { push("||"); i++; continue; }
    if (ch === "|") { if (nx === "&") i++; push("|"); continue; }
    if (ch === "&") { if (/[<>]$/.test(cur) || nx === ">") { cur += ch; continue; } push("&"); continue; }
    if (ch === ";" || ch === "\n") { push(";"); continue; }
    if (ch === ")") continue;   // 子 shell 收尾：(cd /w && ./verify.sh) 的退出码就是里面最后那条的，括号本身不影响认
    cur += ch;
  }
  push("");
  return segs;
}

// && 前面这些不算「别的命令」：几乎不会失败、失败了也不改变测什么。source / nvm use 这种会挂的不在里面（挂了测试根本没跑，非零不能记成测试失败）
const SETUP = /^(?:cd|pushd|export|set|unset|true|:)(?:\s|$)|^\w+=\S*$/;
// 跑了但一个测试都没执行的写法：退出 0 不代表通过
const NO_RUN = /\s(?:--collect-only|--co|--no-run|--listTests|--list-tests|--help|-h)(?=\s|$)|^go\s+test\b.*\s-c(?=\s|$)|^go\s+test\b.*\s-run[\s=]+['"]?\^\$|^vitest\s+list\b|\s-D(?:skipTests(?!=false)|maven\.test\.skip(?:=true)?)(?=\s|$)/;
const FAILS_HARD = /^(?:exit|return)\s+[1-9]\d*$|^false$/;   // `bun test || exit 1` 不吞失败

function classify(cmd: string, pipefailOuter: boolean): VerifyCommand | null {
  // `bash -lc '…'` / `/bin/zsh -lc "…"`（Codex 的命令都包这一层）：退出码就是里面那段的，拆开再认
  const shell = /^(?:\/\S*\/)?(?:bash|sh|zsh)\s+((?:-[a-z]+\s+(?:pipefail\s+)?)*)-[a-z]*c[a-z]*\s+(['"])([\s\S]*)\2\s*$/.exec(cmd);
  if (shell) {
    const inner = shell[2] === '"' ? shell[3].replace(/\\(["\\$`])/g, "$1") : shell[3].replace(/'\\''/g, "'");
    return classify(inner, pipefailOuter || /pipefail/.test(shell[1]));
  }
  // Windows 下 Codex / Agent 常包一层 `powershell(.exe) -NoProfile -Command "..."` 或 `pwsh -Command '...'`
  const psShell = /^(?:[A-Za-z]:\\[^\s"']*\\|\/\S*\/)?(?:powershell|pwsh)(?:\.exe)?\s+(?:-\w+(?:\s+(?!-(?:c|command)\b)[^\s"']+)*\s+)*-(?:c|command)\s+(['"])([\s\S]*)\1\s*$/i.exec(cmd);
  if (psShell) {
    const rawInner = psShell[1] === "'" ? psShell[2].replace(/''/g, "'") : psShell[2].replace(/`(["`$])/g, "$1").replace(/\\"/g, '"');
    const cleanInner = rawInner.trim().replace(/^&\s+/, "");
    return classify(cleanInner, pipefailOuter);
  }
  // `cmd.exe /d /s /c "..."` 或 `cmd /c ...`
  const cmdShell = /^(?:[A-Za-z]:\\[^\s"']*\\)?cmd(?:\.exe)?\s+(?:\/[dDsS]\s+)*\/[cC]\s+([\s\S]+)$/.exec(cmd);
  if (cmdShell) {
    let inner = cmdShell[1].trim();
    if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
      inner = inner.slice(1, -1).trim();
    }
    return classify(inner, pipefailOuter);
  }
  const segs = splitShell(cmd);
  for (let i = 0; i < segs.length; i++) {
    const stripped = stripWrappers(segs[i].text), opaque = stripped.opaque;
    // gradle 的 -x test / --exclude-task test 是「别跑 test」，不能当成要跑的任务
    const body = stripped.body.replace(/\s(?:-x|--exclude-task)(?:\s+|=)\S+/g, "");
    let m: RegExpMatchArray | null = null, p: (typeof PATTERNS)[number] | undefined;
    for (const cand of PATTERNS) { m = body.match(cand.re); if (m) { p = cand; break; } }
    if (!m || !p) continue;
    if (NO_RUN.test(body)) return null;
    // pipefail 以前面最后一次 set 为准（set +o pipefail 会关掉）
    let pipefail = pipefailOuter;
    for (const sg of segs.slice(0, i)) {
      if (/^set\s+(?:-[a-z]*o|-o)\s+pipefail\b/.test(sg.text)) pipefail = true;
      else if (/^set\s+(?:\+[a-z]*o|\+o)\s+pipefail\b/.test(sg.text)) pipefail = false;
    }
    const scope = body.replace(/\s*\d?(?:>>?|&>)\s*\S+/g, "").replace(/\s*\d?>&\d/g, "").replace(/[)}]+\s*$/, "").replace(/\s+/g, " ").trim().slice(0, 80);
    return { label: p.label(m), trust: opaque ? "none" : trustAt(segs, i, pipefail), scope };
  }
  return null;
}

function trustAt(segs: Seg[], i: number, pipefail: boolean): VerifyTrust {
  let trust: VerifyTrust = "exit";
  // 前面：紧挨着的是 ||（a 成功它就不跑，整行退 0）→ 看不出；&& 链上有非准备性的命令（build 挂了它根本没跑）→ 只信通过
  const prev = segs[i - 1]?.op;
  if (prev === "||") return "none";
  if (prev === "|" && pipefail) trust = "pass-only";
  for (let k = i - 1; k >= 0 && segs[k].op === "&&"; k--) if (!SETUP.test(stripWrappers(segs[k].text).body)) { trust = "pass-only"; break; }
  // 后面：只看后面还真有命令的那些操作符（`bun test;` 结尾的分号不算）
  const live = (k: number) => segs.slice(k + 1).some((s) => s.text.replace(/[{}]/g, "").trim());   // `{ bun test; }` 的收尾括号不算命令
  const own = segs[i].op;
  if (own === "&") return "none";
  if (own === "|" && live(i)) { if (!pipefail) return "none"; trust = "pass-only"; }
  for (let k = i; k < segs.length - 1; k++) {
    const op = segs[k].op;
    if (!op || !live(k)) continue;
    if (op === "||") { if (!FAILS_HARD.test(stripWrappers(segs[k + 1].text).body)) return "none"; continue; }
    if (op === ";" || op === "&") return "none";
    if (op === "&&" || op === "|") trust = "pass-only";
  }
  return trust;
}

export function classifyVerifyCommand(raw: unknown): VerifyCommand | null {
  const cmd = String(raw ?? "").trim();
  if (!cmd || cmd.length > 4000) return null;
  return classify(cmd, false);
}
