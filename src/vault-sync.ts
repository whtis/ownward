// vault git 同步：ownward 接管 vault 的 commit+push。
// 所有自动写入方（收割/日报/memory/routine）写完靠这里定期兜底同步到远端，
// 另一台机器随时能 pull。失败静默重试（离线常态），不阻塞任何业务。
// 前提：vault.autoSync 打开，且 vault root 本身是个配好远端的 git 仓库。
import { VAULT_ROOT } from "./paths.ts";
import { cfg, log, run } from "./util.ts";

let syncing = false;
let warnedConflict = false;  // 冲突提醒只发一次，解决前每 30min 重复轰炸没意义

/** 拉取失败是「网络/认证够不着远端」还是「内容真冲突」。
 *  够不着远端属于常态（代理断流、离线、GitHub 抖动）：静默重试，不喊人。
 *  code 124 是 run() 的超时标记，同样按够不着处理。 */
export function isTransportFailure(code: number, stderr: string): boolean {
  if (code === 124) return true;
  return /ssh: |Connection (closed|reset|refused|timed out)|Could not resolve host|could not read from remote|unable to access|RPC failed|early EOF|network is unreachable|Operation timed out|kex_exchange_identification|Broken pipe|remote end hung up/i
    .test(stderr);
}

export async function syncVault(reason = "auto"): Promise<void> {
  if (!cfg.vault?.autoSync) return;
  if (syncing) return;
  syncing = true;
  try {
    await syncRepo(VAULT_ROOT, reason);
  } catch (e) {
    log(`vault-sync error: ${e}`);
  } finally {
    syncing = false;
  }
}

/** 一轮同步：提交工作区 → 远端有新提交才 rebase → 推。按目录参数化，测试用临时仓库跑。 */
export async function syncRepo(repo: string, reason: string): Promise<void> {
  const git = (args: string[], timeoutMs: number) => run(["git", "-C", repo, ...args], { timeoutMs });
  const status = await git(["status", "--porcelain"], 15_000);
  const lines = status.stdout.split("\n").filter(Boolean);
  // rebase --abort 后 autostash 回放仍可能留下冲突标记——有 unmerged 路径时绝不 add -A
  // 自动提交（会把 <<<<<<< 当正常内容推到远端），停下等人
  if (lines.some((l) => /^(U.|.U|AA|DD)/.test(l))) {
    log("vault-sync: 工作区有未解决的合并冲突，跳过自动提交，等人工处理");
    if (!warnedConflict) {
      warnedConflict = true;
      const { notify } = await import("./notify.ts");
      notify("⚠️ vault 工作区有未解决的合并冲突，自动同步已暂停", {
        source: "system", level: "act", key: "vault-unmerged",
        route: "/?tab=settings&item=vault",
        context: [`仓库：${repo}`, "处理：解决冲突文件后 git add + git rebase --continue（或 git merge --continue）"],
      }).catch(() => {});
    }
    return;
  }
  warnedConflict = false;
  const dirty = lines.length;
  if (dirty > 0) {
    // 大 vault 的 add 实测可到 15s+（fs 扫描），余量给足
    const a = await git(["add", "-A"], 120_000);
    if (a.code !== 0) { log(`vault-sync add failed: ${a.stderr.slice(0, 120)}`); return; }
    const c = await git(["commit", "-m", `ownward: 自动同步 ${dirty} 处变更 (${reason})`], 60_000);
    if (c.code !== 0) { log(`vault-sync commit failed: ${c.stderr.slice(0, 120)}`); return; }
    log(`vault-sync: committed ${dirty} change(s)`);
  }
  // 有本地领先就推（含之前离线攒下的）
  const ahead = await git(["rev-list", "--count", "@{upstream}..HEAD"], 15_000);
  if (ahead.code !== 0 || parseInt(ahead.stdout.trim(), 10) === 0) return;

  // 先 fetch 再看远端有没有另一台机器的提交。fetch 不碰工作区，失败了下轮重试即可
  const f = await git(["fetch", "--quiet"], 60_000);
  if (f.code !== 0) {
    const kind = isTransportFailure(f.code, f.stderr) ? "远端连不上" : "fetch 失败";
    log(`vault-sync: ${kind}，下轮重试: ${f.stderr.trim().slice(0, 120)}`);
    return;
  }
  const behind = await git(["rev-list", "--count", "HEAD..@{upstream}"], 15_000);
  if (behind.code !== 0) { log(`vault-sync: 数不出远端新提交: ${behind.stderr.slice(0, 120)}`); return; }
  // 远端没动就直接快进推，不 rebase。2026-10-18：本地有一次 merge（并入一条已被 rebase 推过的分支），
  // 旧逻辑无条件 pull --rebase，把 merge 拆平去重放原版提交，跟远端那份撞车——内容完全一致，
  // 却每轮报「冲突」卡了 3 小时。确实要 rebase 时用 --rebase-merges 保留 merge 结构。
  if (parseInt(behind.stdout.trim(), 10) > 0) {
    const r = await git(["rebase", "--rebase-merges", "--autostash", "@{upstream}"], 60_000);
    if (r.code !== 0) {
      // 中止 rebase 保持本地完好。fetch 已成功，这里失败是内容真冲突，不是代理抖动
      await git(["rebase", "--abort"], 15_000);
      const why = `${r.stdout}\n${r.stderr}`.trim();
      log(`vault-sync: rebase 冲突，需要人工处理: ${why.slice(0, 120)}`);
      const { notify } = await import("./notify.ts");
      notify("⚠️ vault 与另一台机器改了同一处，自动同步停在这里", {
        source: "system", level: "act", key: "vault-conflict",
        route: "/?tab=settings&item=vault",
        context: [`仓库：${repo}`, `git 说：${why.split("\n").pop()?.slice(0, 80) || "rebase 失败"}`,
          "处理：在该目录跑 git rebase --rebase-merges @{upstream}，解决冲突后 git rebase --continue"],
      }).catch(() => {});
      return;
    }
  }
  const p = await git(["push"], 300_000); // 首推/攒多了会慢
  if (p.code === 0) log("vault-sync: pushed");
  else log(`vault-sync push failed (离线?): ${p.stderr.slice(0, 100)}`);
}
