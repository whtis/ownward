// V4 极简 Skill 同步服务：取代 V3 4,989 行 osascript 多步审批事务与 LLM 整理后台，专注跨引擎符号链接同步。
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync } from "fs";
import { homedir } from "os";
import { basename, join, resolve } from "path";

export * from "./role-envelope.ts";

export type SkillEngineTarget = "claude" | "codex" | "agents";
export const SKILL_ENGINE_TARGETS: readonly SkillEngineTarget[] = ["claude", "codex", "agents"] as const;

export interface SkillEntry {
  name: string;
  description: string;
  managed: boolean;
  canonicalPath: string;
  displayPath: string;
  sources: { engine: "ownward" | SkillEngineTarget; path: string; displayPath: string; isSymlink: boolean; linkTarget?: string }[];
  syncedTo: SkillEngineTarget[];
}

export interface SkillScanResult {
  managedRoot: string;
  roots: Record<"ownward" | SkillEngineTarget, string>;
  skills: SkillEntry[];
  scannedAt: string;
}

function shortHome(p: string, home: string): string {
  return p === home ? "~" : (p.startsWith(home + "/") || p.startsWith(home + "\\")) ? "~" + p.slice(home.length) : p;
}

function removeSkillLinkSafe(dest: string): void {
  try {
    unlinkSync(dest);
  } catch {
    try { rmdirSync(dest); } catch { rmSync(dest, { force: true }); }
  }
}

export function skillRoots(home = homedir()): Record<"ownward" | SkillEngineTarget, string> {
  return {
    ownward: join(home, ".ownward", "skills"),
    claude: join(home, ".claude", "skills"),
    codex: join(home, ".codex", "skills"),
    agents: join(home, ".agents", "skills"),
  };
}

function parseSkillMeta(skillDir: string, fallbackName: string): { name: string; description: string } {
  const mdFile = join(skillDir, "SKILL.md");
  try {
    const raw = readFileSync(mdFile, "utf8").slice(0, 4096);
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)?.[1] || "";
    const name = /^name:\s*(.+)$/m.exec(fm)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || fallbackName;
    const desc = /^description:\s*(.+)$/m.exec(fm)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || "";
    return { name: fallbackName, description: desc || (name !== fallbackName ? name : "") };
  } catch {
    return { name: fallbackName, description: "" };
  }
}

export function scanSkills(home = homedir()): SkillScanResult {
  const roots = skillRoots(home);
  const byName = new Map<string, SkillEntry>();

  for (const [engine, root] of Object.entries(roots) as ["ownward" | SkillEngineTarget, string][]) {
    if (!existsSync(root)) continue;
    let names: string[] = [];
    try { names = readdirSync(root).sort(); } catch { continue; }
    for (const entryName of names) {
      if (entryName.startsWith(".")) continue;
      const full = join(root, entryName);
      let lst;
      try { lst = lstatSync(full); } catch { continue; }
      const isSymlink = lst.isSymbolicLink();
      let st;
      try { st = statSync(full); } catch { continue; }
      if (!st.isDirectory() || !existsSync(join(full, "SKILL.md"))) continue;
      const linkTarget = isSymlink ? (() => { try { return resolve(root, readlinkSync(full)); } catch { return undefined; } })() : undefined;
      const meta = parseSkillMeta(full, entryName);
      let item = byName.get(entryName);
      if (!item) {
        item = {
          name: entryName,
          description: meta.description,
          managed: false,
          canonicalPath: full,
          displayPath: shortHome(full, home),
          sources: [],
          syncedTo: [],
        };
        byName.set(entryName, item);
      } else if (!item.description && meta.description) {
        item.description = meta.description;
      }
      if (engine === "ownward") {
        item.managed = true;
        item.canonicalPath = full;
        item.displayPath = shortHome(full, home);
      }
      item.sources.push({ engine, path: full, displayPath: shortHome(full, home), isSymlink, ...(linkTarget ? { linkTarget } : {}) });
    }
  }

  for (const item of byName.values()) {
    for (const s of item.sources) {
      if (s.engine === "ownward") continue;
      if (!item.syncedTo.includes(s.engine)) item.syncedTo.push(s.engine);
    }
  }

  return {
    managedRoot: shortHome(roots.ownward, home),
    roots: Object.fromEntries(Object.entries(roots).map(([k, v]) => [k, shortHome(v, home)])) as Record<"ownward" | SkillEngineTarget, string>,
    skills: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    scannedAt: new Date().toISOString(),
  };
}

function validSkillName(name: string): string {
  const trimmed = name.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(trimmed)) throw new Error(`Skill 名称不合法：${name}`);
  return trimmed;
}

/** 纳管到 ~/.ownward/skills/<name> 并建立/更新各引擎目录的符号链接。 */
export function syncSkill(input: { name: string; targets?: SkillEngineTarget[]; replaceExisting?: boolean }, home = homedir()): SkillEntry {
  const name = validSkillName(input.name);
  const targets = input.targets?.length ? input.targets.filter((t): t is SkillEngineTarget => SKILL_ENGINE_TARGETS.includes(t)) : [...SKILL_ENGINE_TARGETS];
  const roots = skillRoots(home);
  mkdirSync(roots.ownward, { recursive: true });
  const managedDir = join(roots.ownward, name);

  if (!existsSync(join(managedDir, "SKILL.md"))) {
    const donor = SKILL_ENGINE_TARGETS.map((e) => join(roots[e], name)).find((p) => existsSync(join(p, "SKILL.md")));
    if (!donor) throw new Error(`找不到可纳管的 Skill 源目录：${name}`);
    const realDonor = resolve(donor);
    cpSync(realDonor, managedDir, { recursive: true, dereference: true });
  }

  for (const target of targets) {
    mkdirSync(roots[target], { recursive: true });
    const dest = join(roots[target], name);
    let lst = null;
    try { lst = lstatSync(dest); } catch { lst = null; }
    if (lst) {
      if (lst.isSymbolicLink()) {
        removeSkillLinkSafe(dest);
      } else if (input.replaceExisting) {
        rmSync(dest, { recursive: true, force: true });
      } else {
        // 已有非链接实目录且未显式要求覆盖：保留原目录，跳过覆盖，绝不误删用户手写文件
        continue;
      }
    }
    symlinkSync(managedDir, dest, process.platform === "win32" ? "junction" : "dir");
  }

  const found = scanSkills(home).skills.find((s) => s.name === name);
  if (!found) throw new Error(`同步后未能读取 Skill：${name}`);
  return found;
}

/** 解除指定引擎目录下的符号链接（默认不动非符号链接的原始目录，除非 removeManaged=true 删除受管副本）。 */
export function unlinkSkill(input: { name: string; targets?: SkillEngineTarget[]; removeManaged?: boolean }, home = homedir()): void {
  const name = validSkillName(input.name);
  const targets = input.targets?.length ? input.targets.filter((t): t is SkillEngineTarget => SKILL_ENGINE_TARGETS.includes(t)) : [...SKILL_ENGINE_TARGETS];
  const roots = skillRoots(home);
  for (const target of targets) {
    const dest = join(roots[target], name);
    try {
      if (lstatSync(dest).isSymbolicLink()) removeSkillLinkSafe(dest);
    } catch { /* 不存在跳过 */ }
  }
  if (input.removeManaged) {
    const managedDir = join(roots.ownward, basename(name));
    rmSync(managedDir, { recursive: true, force: true });
  }
}
