#!/usr/bin/env bun
// 独立发布列车 worker 入口：由 ai.ownward.delivery.train-<repoHash> launchd 一次性任务启动，
// 在脱离 daemon 进程组的独立环境里消费 data/rooms/release-queue.json 中同仓库的待发布队列。
import { resolve } from "path";
import { runReleaseTrainForRepo } from "./release-train.ts";
import { DATA } from "./util.ts";

function parseArgs(argv: string[]): { dataRoot: string; repoRoot: string; devDir?: string; boardingWindowMs: number } {
  let dataRoot = DATA;
  let repoRoot = process.cwd();
  let devDir: string | undefined;
  let boardingWindowMs = 2_500;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--data-root" && argv[i + 1]) dataRoot = resolve(argv[++i]!);
    else if (a === "--repo-root" && argv[i + 1]) repoRoot = resolve(argv[++i]!);
    else if (a === "--dev-dir" && argv[i + 1]) devDir = resolve(argv[++i]!);
    else if (a === "--boarding-ms" && argv[i + 1]) {
      const n = Number(argv[++i]!);
      if (Number.isFinite(n) && n >= 0) boardingWindowMs = n;
    }
  }
  return { dataRoot, repoRoot, devDir, boardingWindowMs };
}

const opts = parseArgs(process.argv.slice(2));
const summary = await runReleaseTrainForRepo({
  repoRoot: opts.repoRoot,
  devDir: opts.devDir,
  dataRoot: opts.dataRoot,
  boardingWindowMs: opts.boardingWindowMs,
  onLog: (msg) => console.error(`[release-train] ${msg}`),
});
console.log(
  `[release-train] finished repo=${opts.repoRoot} batches=${summary.ranBatches} ok=${summary.succeeded.length} fail=${summary.failed.length}${summary.skippedBecauseLocked ? " (already running)" : ""}`,
);
