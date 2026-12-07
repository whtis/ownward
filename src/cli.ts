// Ownward CLI：手动触发与状态检查。
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { devCliService } from "./dev-cli-service.ts";
import { DATA, fmt } from "./util.ts";
import { harvestTask } from "./harvest.ts";
import { runHeartbeat } from "./heartbeat.ts";
import { notifyLark } from "./notify.ts";
import { queueSize } from "./spool.ts";
import { runTriage } from "./triage.ts";

const cmd = process.argv[2];
const { loadTasks, startWork, updateTask } = devCliService;

switch (cmd) {
  case "status": {
    const pidFile = join(DATA, "daemon.pid");
    let daemon = "not running";
    if (existsSync(pidFile)) {
      const pid = parseInt(readFileSync(pidFile, "utf8"), 10);
      try { process.kill(pid, 0); daemon = `running (pid ${pid})`; } catch { daemon = `stale pid ${pid}`; }
    }
    console.log(`daemon:  ${daemon}`);
    console.log(`queue:   ${queueSize()} pending event(s)`);
    console.log(`time:    ${fmt(new Date(), "datetime")}`);
    break;
  }
  case "test-notify": {
    const ok = await notifyLark(process.argv[3] || `✅ Ownward 测试通知 ${fmt(new Date(), "datetime")}`);
    process.exit(ok ? 0 : 1);
  }
  case "triage-now":
    await runTriage();
    break;
  case "heartbeat-now":
    await runHeartbeat();
    break;
  case "git-hygiene": {
    const rest = process.argv.slice(3);
    const asJson = rest.includes("--json");
    const doNotify = rest.includes("--notify");
    const force = rest.includes("--force") || doNotify;
    const gh = await import("./git-hygiene.ts");
    if (doNotify) {
      const res = await gh.runGitHygieneCheck({ force });
      if (asJson) { console.log(JSON.stringify(res, null, 2)); break; }
      console.log(`git-hygiene: ${res.reason}（扫描 ${res.report.scannedRepoCount} 仓 / ${res.report.scannedWorktreeCount} worktree；P1=${res.report.p1Count} P2=${res.report.p2Count}）`);
      if (res.shareUrl) console.log(`完整清单（${res.shareVisibility === "auth" ? "需令牌" : "免登"}）: ${res.shareUrl}`);
      break;
    }
    const report = await gh.scanGitHygiene();
    if (asJson) { console.log(JSON.stringify(report, null, 2)); break; }
    console.log(`扫描完成：${report.scannedRepoCount} 个仓库、${report.scannedWorktreeCount} 个 worktree（跳过活跃 ${report.skippedActiveCount} 个）`);
    if (!report.repos.length && !report.worktrees.length) {
      console.log("✅ 全部清理干净");
      break;
    }
    for (const r of report.repos) {
      const tags: string[] = [];
      if (r.dirtyCount) tags.push(`dirty:${r.dirtyCount}`);
      if (r.unpushedBranches.length) tags.push(`unpushed:${r.unpushedBranches.map((u) => `${u.branch}(+${u.count})`).join(",")}`);
      if (r.inProgressOp) tags.push(`op:${r.inProgressOp}`);
      if (r.mergedBranches.length) tags.push(`merged:${r.mergedBranches.length}`);
      if (r.staleBranches.length) tags.push(`stale:${r.staleBranches.length}`);
      if (r.staleStashes) tags.push(`stash:${r.staleStashes}`);
      console.log(`  [${r.severity.toUpperCase()}] ${r.name} (${r.branch})  ${tags.join("  ")}`);
    }
    for (const w of report.worktrees) {
      console.log(`  [WT/${w.state}] ${w.name} (${w.projectName})  ${w.reason}`);
    }
    break;
  }
  case "logs": {
    const v4Log = join(DATA, "logs", "daemon-v4.log");
    const f = existsSync(v4Log) ? v4Log : join(DATA, "logs", "daemon.log");
    if (existsSync(f)) {
      const lines = readFileSync(f, "utf8").split("\n");
      console.log(lines.slice(-40).join("\n"));
    } else console.log("(no log file yet)");
    break;
  }
  case "work": {
    const rest = process.argv.slice(3);
    const flags = new Set(rest.filter((a) => a.startsWith("--")));
    const valueOf = (flag: string) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : undefined; };
    const branch = valueOf("--branch");
    const roleArg = valueOf("--role");
    const takesValue = new Set(["--branch", "--role"].map((f) => rest.indexOf(f)).filter((i) => i >= 0).map((i) => i + 1));
    const pos = rest.filter((a, i) => !a.startsWith("--") && !takesValue.has(i));
    const [dir, ...taskParts] = pos;
    if (!dir || !taskParts.length) {
      console.error('用法: own work <项目目录> "<任务描述>" [--bg] [--codex] [--worktree|--no-worktree] [--branch <名>] [--role <角色id>|--no-role]');
      process.exit(1);
    }
    const t = await startWork(dir, taskParts.join(" "), {
      bg: flags.has("--bg"),
      ordinary: true,
      codex: flags.has("--codex"),
      worktree: flags.has("--worktree") ? true : flags.has("--no-worktree") ? false : undefined,
      branch,
      role: flags.has("--no-role") ? "none" : roleArg || "auto",
    });
    console.log(`✅ [${t.id}] ${t.mode} @ ${t.cwd}${t.branch ? ` (${t.branch})` : ""}`);
    if (t.roleName) console.log(`   角色: ${t.roleName}（${t.roleId}）`);
    if (t.roleNote) console.log(`   ${t.roleName ? "提示" : "没带上角色"}: ${t.roleNote}`);
    break;
  }
  case "tasks": {
    const tasks = loadTasks();
    if (!tasks.length) { console.log("(还没有任务)"); break; }
    for (const t of tasks.slice(-20)) {
      const dur = t.endedAt
        ? `${Math.round((+new Date(t.endedAt) - +new Date(t.startedAt)) / 60000)}m`
        : `${Math.round((Date.now() - +new Date(t.startedAt)) / 60000)}m~`;
      console.log(`[${t.id}] ${t.status.padEnd(7)} ${t.mode.padEnd(9)} ${dur.padStart(5)}  ${t.project}  ${t.task.slice(0, 50)}${t.harvested ? "  📝" : ""}`);
    }
    break;
  }
  case "done": {
    const id = process.argv[3];
    const t = loadTasks().find((x) => x.id === id);
    if (!t) { console.error(`任务不存在: ${id}`); process.exit(1); }
    updateTask(id, { status: "done", endedAt: t.endedAt || new Date().toISOString() });
    if (!t.harvested && !process.argv.includes("--no-harvest")) {
      console.log("收割中…");
      const note = await harvestTask({ ...t, status: "done" });
      if (note) { updateTask(id, { harvested: true }); console.log(`📝 ${note}`); }
      else console.log("(没有可收割的过程数据)");
    }
    try {
      const p = await devCliService.writeFlightRecord({ ...t, status: "done" });
      if (p) console.log(`✈️  飞行记录: ${p}`);
    } catch (e) { console.error(`飞行记录失败: ${e}`); }
    break;
  }
  case "worktrees": {
    const rest = process.argv.slice(3);
    const sub = rest[0] === "clean" ? "clean" : "list";
    const names = rest.slice(sub === "clean" ? 1 : 0).filter((a) => !a.startsWith("--"));
    const force = rest.includes("--force"), withUnmerged = rest.includes("--include-unmerged"), keepBranch = rest.includes("--keep-branch");
    const wt = await import("./worktrees.ts");
    if (sub === "list") {
      const { root, entries, totalKb } = await wt.listWorktrees();
      const days = wt.worktreeRetentionDays();
      console.log(`worktreeRoot: ${root}（${entries.length} 个，共 ${(totalKb / 1024 / 1024).toFixed(1)}G；自动清理：${days ? `${days} 天没动的「可清理」项` : "关闭"}）`);
      for (const e of entries) {
        console.log(`  ${e.state.padEnd(9)} ${(`${Math.round(e.sizeKb / 1024)}M`).padStart(7)}  ${e.name}${e.branch ? `  [${e.branch}]` : ""}  ${e.reason}`);
      }
      break;
    }
    const r = await wt.cleanupWorktrees({
      ...(names.length ? { names } : { states: withUnmerged ? ["clean", "unmerged"] : ["clean"] }),
      force, keepBranch,
    });
    for (const item of r.results) console.log(`  ${item.ok ? "✅" : "⏭ "} ${item.name}: ${item.msg}`);
    console.log(`释放 ${(r.freedKb / 1024 / 1024).toFixed(1)}G`);
    break;
  }
  case "sessions-migrate": {
    const { migrateLegacySessions } = await import("./sessions/repository.ts");
    const argv = process.argv.slice(3), flag = (name: string) => argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
    const apply = argv.includes("--apply"), explain = argv.includes("--explain");
    const resolve = flag("--resolve"), resolveFile = flag("--resolve-file"), limit = Number(flag("--limit") || 0);
    try {
      if (explain) {
        const { explainLegacyMigration, formatExplain } = await import("./sessions/migration-resolve.ts");
        const result = explainLegacyMigration(DATA);
        console.log(argv.includes("--json") ? JSON.stringify(result, null, 2) : formatExplain(result, { limit }));
        if (result.report.conflicts.length || result.report.invalidFiles.length) process.exit(2);
        break;
      }
      if (apply && (resolve || resolveFile)) {
        const { applyResolvedMigration, parseResolveFile } = await import("./sessions/migration-resolve.ts");
        const result = applyResolvedMigration(DATA, { strategy: (resolve as any) ?? null, file: resolveFile ? parseResolveFile(readFileSync(resolveFile, "utf8")) : undefined });
        console.log(JSON.stringify(result.report, null, 2));
        if (result.report.conflicts.length || result.report.invalidFiles.length) process.exit(2);
        break;
      }
      const report = migrateLegacySessions(DATA, { dryRun: !apply });
      console.log(JSON.stringify(report, null, 2));
      if (report.conflicts.length || report.invalidFiles.length) process.exit(2);
    } catch (e) { console.error(`❌ ${e instanceof Error ? e.message : e}`); process.exit(1); }
    break;
  }
  case "approvals": {
    const sub = process.argv[3], { clearRules, exportRules, listRules } = await import("./approval.ts");
    if (sub === "export") {
      const { OWNWARD_DIR } = await import("./paths.ts");
      try { console.log(exportRules(OWNWARD_DIR)); } catch (e) { console.error(`❌ ${e instanceof Error ? e.message : e}`); process.exit(1); }
      break;
    }
    if (sub === "clear") {
      if (!process.argv.includes("--yes")) { console.error(`将备份并清空 ${listRules().length} 条自动批准规则；确认请加 --yes`); process.exit(2); }
      const r = clearRules();
      console.log(r.backup ? `已清空 ${r.cleared} 条，备份：${r.backup}` : "规则表不存在");
      break;
    }
    console.log("usage: own approvals <export|clear --yes>");
    process.exit(1);
  }
  case "skills": {
    const sub = process.argv[3] || "list", target = process.argv[4];
    const { scanSkills, syncSkill, unlinkSkill } = await import("./skills/index.ts");
    if (sub === "list") {
      const res = scanSkills();
      for (const s of res.skills) console.log(`  ${s.managed ? "★" : " "} ${s.name.padEnd(28)} [${s.syncedTo.join(",") || "-"}]  ${s.description.slice(0, 60)}`);
      break;
    }
    if (sub === "sync" && target) {
      const s = syncSkill({ name: target });
      console.log(`✅ 已同步 ${s.name} → ${s.syncedTo.join(", ")}`);
      break;
    }
    if (sub === "unlink" && target) {
      unlinkSkill({ name: target });
      console.log(`✅ 已解除链接 ${target}`);
      break;
    }
    console.error("用法: own skills <list | sync <name> | unlink <name>>");
    process.exit(1);
  }
  case "plugin":
  case "plugins": {
    const sub = process.argv[3] || "list";
    const arg = process.argv[4];
    const rest = process.argv.slice(3);
    const idFlagIdx = rest.indexOf("--id");
    const explicitId = idFlagIdx >= 0 ? rest[idFlagIdx + 1] : undefined;
    const { linkPlugin, loadPlugins, runPluginMonitorsOnce, togglePlugin, unlinkPlugin } = await import("./plugins/loader.ts");
    const { listRemoteMcpAppStatuses } = await import("./plugins/mcp-oauth.ts");
    if (sub === "list") {
      const plugins = await loadPlugins({ force: true });
      const apps = listRemoteMcpAppStatuses();
      console.log("=== 远程应用连接器 (MCP OAuth) ===");
      for (const a of apps) {
        console.log(`  [${a.status.padEnd(12)}] ${a.id.padEnd(16)} ${a.name}  (${a.mcpUrl})`);
      }
      console.log("\n=== 本地标准插件 (~/.ownward/plugins) ===");
      if (!plugins.length) console.log("  (暂无插件)");
      for (const p of plugins) {
        console.log(`  [${p.state.padEnd(8)}] ${p.manifest.id.padEnd(18)} v${p.manifest.version.padEnd(8)} tools=${p.toolNames.length}  ${p.displayDir}`);
      }
      break;
    }
    if (sub === "link" && arg) {
      const r = await linkPlugin(arg, { id: explicitId, replace: rest.includes("--replace") });
      console.log(`✅ 已接入插件 [${r.id}]: ${r.linkPath} → ${r.targetDir}`);
      break;
    }
    if (sub === "unlink" && arg) {
      const ok = await unlinkPlugin(arg, { force: rest.includes("--force") });
      console.log(ok ? `✅ 已移除插件 [${arg}]` : `插件不存在: ${arg}`);
      break;
    }
    if ((sub === "enable" || sub === "disable") && arg) {
      await togglePlugin(arg, sub === "enable");
      console.log(`✅ 已${sub === "enable" ? "启用" : "停用"}插件 [${arg}]`);
      break;
    }
    if (sub === "monitors-now") {
      const n = await runPluginMonitorsOnce({ force: true });
      console.log(`✅ 已执行插件监控巡检，发出 ${n} 条通知`);
      break;
    }
    console.error("用法: own plugin <list | link <dir> [--id <id>] [--replace] | unlink <id> [--force] | enable <id> | disable <id> | monitors-now>");
    process.exit(1);
  }
  case "runner-compact": {
    const rest = process.argv.slice(3);
    const dryRun = rest.includes("--dry-run");
    const deleteOrphans = rest.includes("--delete-orphans");
    const noShard = rest.includes("--no-shard");
    const noLegacy = rest.includes("--no-legacy-index");
    const asJson = rest.includes("--json");
    const rdIdx = rest.indexOf("--retention-days");
    const retentionDays = rdIdx >= 0 && rest[rdIdx + 1] ? Math.max(0, Number(rest[rdIdx + 1])) : undefined;
    const { compactRunnerStorage } = await import("./runner/storage-compact.ts");
    const r = await compactRunnerStorage(DATA, {
      dryRun,
      deleteOrphans,
      shardPayloads: !noShard,
      cleanLegacyIndex: !noLegacy,
      ...(retentionDays !== undefined && Number.isFinite(retentionDays) ? { retentionDays } : {}),
    });
    if (asJson) { console.log(JSON.stringify(r, null, 2)); break; }
    const mb = (b: number) => `${(b / 1024 / 1024).toFixed(1)} MB`;
    console.log(`${dryRun ? "[dry-run] " : ""}Runner 存储整理完成：`);
    console.log(`  1. 热事件归档：归档 ${r.archive.archived} 条（裁冗余 delta ${r.archive.droppedDeltas} 条）/ ${r.archive.sessions.length} 会话，热 journal 余 ${r.archive.kept} 条`);
    console.log(`  2. 历史归档裁 delta：扫描 ${r.archiveDeltas.filesScanned} 个文件，重写 ${r.archiveDeltas.filesRewritten} 个，裁掉 ${r.archiveDeltas.droppedDeltas} 条冗余 delta`);
    console.log(`  3. payloads 分片迁移：发现平铺 ${r.sharding.flatFound} 个，迁入 2-hex 子目录 ${r.sharding.migrated} 个，去重 ${r.sharding.deduplicated} 个，错误 ${r.sharding.errors} 个`);
    console.log(`  4. 孤儿 payload 清理：候选 ${r.orphans.candidates} 个，${deleteOrphans ? `删除 ${r.orphans.removed}` : `隔离 ${r.orphans.quarantined}`} 个，跳过新引用 ${r.orphans.skippedReReferenced} 个，释放 ${mb(r.orphans.bytesFreed)}`);
    console.log(`  5. V3 废弃索引清理：${r.legacyIndex.found ? (r.legacyIndex.removed ? `已删除（释放 ${mb(r.legacyIndex.bytesFreed)}）` : `发现可释放 ${mb(r.legacyIndex.bytesFreed)}`) : "无"}`);
    break;
  }
  case "stage": {
    const { join } = await import("path");
    const proc = Bun.spawn(["bash", join(import.meta.dir, "..", "scripts", "stage.sh"), ...process.argv.slice(3)], { stdio: ["inherit", "inherit", "inherit"] });
    process.exit(await proc.exited);
  }
  default:
    console.log("Ownward V4\nusage: own <status|stage [up|status|stop|promote] [--ref <branch>] [--reset] [--ship]|test-notify [text]|triage-now|heartbeat-now|git-hygiene [--json] [--notify]|runner-compact [--dry-run] [--delete-orphans]|logs|work|tasks|done <id>|worktrees [clean]|sessions-migrate|approvals <export|clear --yes>|skills <list|sync <name>|unlink <name>>>");
    process.exit(1);
}
