import { resolve, relative, dirname } from "path";
import { existsSync, readFileSync } from "fs";

const isExcludedTs = (file: string): boolean =>
  file.endsWith(".test.ts") || file.endsWith(".test.tsx") || file.split(/[\\/]/).includes("testing");

function readProvidersConfig(root: string): Record<string, unknown> {
  let providers: Record<string, unknown> = {};
  const cfgRoot = process.env.OWNWARD_CONFIG_ROOT ? resolve(process.env.OWNWARD_CONFIG_ROOT) : root;
  const rawOverlay = (process.env.OWNWARD_CONFIG_OVERLAY || process.env.OWNWARD_V4_OVERLAY || "").trim();
  const overlay = rawOverlay ? resolve(rawOverlay) : "";
  const candidates = [resolve(root, "config.default.json"), resolve(cfgRoot, "config.json"), ...(overlay ? [overlay] : [])];
  for (const file of candidates) {
    try {
      const value = JSON.parse(readFileSync(file, "utf8"));
      if (value?.providers && typeof value.providers === "object" && !Array.isArray(value.providers)) {
        providers = { ...providers, ...value.providers };
      }
    } catch {}
  }
  return providers;
}

/** 计算 Runner 进程真实静态依赖闭包（从 src/runner/entry.ts 沿相对导入遍历）；
 *  当处于精简测试夹具（缺少 entry.ts）时退回到 src/runner + src/providers 下的生产源码。 */
export async function runnerClosureFiles(root = process.cwd()): Promise<string[]> {
  const srcRoot = resolve(root, "src");
  const entry = resolve(srcRoot, "runner", "entry.ts");
  if (!existsSync(entry)) {
    const fallback: string[] = [];
    for (const sub of ["runner", "providers"]) {
      const dir = resolve(srcRoot, sub);
      if (!existsSync(dir)) continue;
      for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: dir, absolute: true })) {
        if (!isExcludedTs(file)) fallback.push(relative(root, file).replace(/\\/g, "/"));
      }
    }
    return fallback.sort();
  }

  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const visited = new Set<string>();
  const queue: string[] = [entry];
  const srcPrefix = `${srcRoot}/`;
  const srcWinPrefix = `${srcRoot}\\`;

  while (queue.length) {
    const file = queue.pop()!;
    if (visited.has(file) || !existsSync(file) || isExcludedTs(file)) continue;
    visited.add(file);
    const code = readFileSync(file, "utf8");
    for (const imp of transpiler.scanImports(code)) {
      if (!imp.path.startsWith(".")) continue;
      const base = resolve(dirname(file), imp.path);
      const target = [base, `${base}.ts`, `${base}.tsx`, resolve(base, "index.ts")].find(existsSync);
      if (!target) continue;
      if ((target.startsWith(srcPrefix) || target.startsWith(srcWinPrefix)) && !isExcludedTs(target)) {
        queue.push(target);
      }
    }
  }
  return [...visited].map((f) => relative(root, f).replace(/\\/g, "/")).sort();
}

async function hashFilesAndProviders(root: string, relFiles: string[], domainTag?: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  if (domainTag) {
    hasher.update(domainTag);
    hasher.update("\0");
  }
  for (const rel of relFiles) {
    hasher.update(rel.replace(/\\/g, "/"));
    hasher.update("\0");
    hasher.update(await Bun.file(resolve(root, rel)).arrayBuffer());
    hasher.update("\0");
  }
  const providers = readProvidersConfig(root);
  hasher.update("providers-config\0");
  hasher.update(JSON.stringify(Object.fromEntries(Object.entries(providers).sort(([a], [b]) => a.localeCompare(b)))));
  hasher.update("\0");
  return hasher.digest("hex");
}

/** Runner 构建指纹：只覆盖 src/runner/entry.ts 真实依赖闭包 + providers 配置段。
 *  改前端、daemon 路由、assistant、shift、delivery、移动端不会触发 Runner 指纹变动，免去排空/重启 Runner。 */
export async function runnerBuildIdentity(root = process.cwd()): Promise<string> {
  const files = await runnerClosureFiles(root);
  return hashFilesAndProviders(root, files, "runner-v1");
}

/** Daemon + Web 构建指纹：覆盖全部生产 src/ 源码 + web 源码/静态资源 + providers 配置段。 */
export async function daemonBuildIdentity(root = process.cwd()): Promise<string> {
  const files: string[] = [];
  const srcRoot = resolve(root, "src");
  if (existsSync(srcRoot)) {
    for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: srcRoot, absolute: true })) {
      if (!isExcludedTs(file)) files.push(relative(root, file).replace(/\\/g, "/"));
    }
  }
  const webRoot = resolve(root, "web");
  if (existsSync(webRoot)) {
    const indexHtml = resolve(webRoot, "index.html");
    if (existsSync(indexHtml)) files.push(relative(root, indexHtml).replace(/\\/g, "/"));
    for (const sub of ["src", "public"]) {
      const dir = resolve(webRoot, sub);
      if (!existsSync(dir)) continue;
      for await (const file of new Bun.Glob("**/*").scan({ cwd: dir, absolute: true })) {
        if (isExcludedTs(file)) continue;
        files.push(relative(root, file).replace(/\\/g, "/"));
      }
    }
  }
  files.sort();
  return hashFilesAndProviders(root, files, "daemon-v1");
}

/** macOS 桌面壳（Ownward.app）构建指纹：覆盖 clients/macos 源码资源 + 根版本号 + Android versionCode。 */
export async function macosBuildIdentity(root = process.cwd()): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update("macos-v1\0");
  const macDir = resolve(root, "clients", "macos");
  const files: string[] = [];
  if (existsSync(macDir)) {
    for await (const file of new Bun.Glob("**/*").scan({ cwd: macDir, absolute: true })) {
      const rel = relative(macDir, file).replace(/\\/g, "/");
      if (rel.startsWith("build/") || rel.endsWith(".md") || rel.endsWith(".test.ts")) continue;
      if (/\.(swift|png|json|sh|entitlements)$/.test(rel)) {
        files.push(relative(root, file).replace(/\\/g, "/"));
      }
    }
  }
  files.sort();
  for (const rel of files) {
    hasher.update(rel.replace(/\\/g, "/"));
    hasher.update("\0");
    hasher.update(await Bun.file(resolve(root, rel)).arrayBuffer());
    hasher.update("\0");
  }
  try {
    const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
    hasher.update(`version=${String(pkg?.version ?? "")}\0`);
  } catch {}
  try {
    const gradle = readFileSync(resolve(root, "clients", "android", "app", "build.gradle.kts"), "utf8");
    const m = /versionCode\s*=\s*([0-9]+)/.exec(gradle);
    hasher.update(`build=${m?.[1] ?? ""}\0`);
  } catch {}
  return hasher.digest("hex");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let mode: "runner" | "daemon" | "macos" | "closure" | "json" = "runner";
  let dirArg = "";
  for (const a of args) {
    if (a === "--daemon") mode = "daemon";
    else if (a === "--runner") mode = "runner";
    else if (a === "--macos") mode = "macos";
    else if (a === "--closure") mode = "closure";
    else if (a === "--json") mode = "json";
    else if (!dirArg) dirArg = a;
  }
  const root = resolve(dirArg || process.cwd());
  if (mode === "daemon") console.log(await daemonBuildIdentity(root));
  else if (mode === "macos") console.log(await macosBuildIdentity(root));
  else if (mode === "closure") console.log((await runnerClosureFiles(root)).join("\n"));
  else if (mode === "json") {
    const [runner, daemon, macos] = await Promise.all([
      runnerBuildIdentity(root),
      daemonBuildIdentity(root),
      macosBuildIdentity(root),
    ]);
    console.log(JSON.stringify({ runner, daemon, macos }));
  } else {
    console.log(await runnerBuildIdentity(root));
  }
}
