import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

const REPO_ROOT = join(import.meta.dir, "..");
const EXPORT_PUBLIC = join(REPO_ROOT, "scripts", "export-public.sh");
const PUBLIC_RELEASE = join(REPO_ROOT, "scripts", "public-release.sh");
const PUBLIC_URL = "https://github.com/whtis/ownward.git";

function git(cwd: string, args: string[], env?: Record<string, string | undefined>) {
  const res = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  });
  return {
    code: res.exitCode,
    stdout: res.stdout.toString().trim(),
    stderr: res.stderr.toString().trim(),
  };
}

function writeReleaseFiles(dir: string, version: string, extraFile?: { path: string; content: string }) {
  const files: Array<[string, string]> = [
    ["package.json", JSON.stringify({ name: "ownward", version }, null, 2) + "\n"],
    ["CHANGELOG.md", `# Changelog\n\n## [${version}] — 2026-12-08\n\n- Test release.\n`],
    [
      "clients/ios/project.yml",
      `settings:\n  base:\n    MARKETING_VERSION: "${version}"\n    OwnwardVersionName: "${version}"\n`,
    ],
    [
      "clients/android/app/build.gradle.kts",
      `android {\n  defaultConfig {\n    versionCode = 202612081\n    versionName = "${version}"\n  }\n}\n`,
    ],
    ["verify.sh", "#!/usr/bin/env bash\nexit 0\n"],
  ];
  if (extraFile) files.push([extraFile.path, extraFile.content]);
  for (const [rel, content] of files) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  chmodSync(join(dir, "verify.sh"), 0o755);
}

function setupFixture(root: string, opts?: { sourceVersion?: string; targetVersion?: string; denylist?: string }) {
  const target = join(root, "public-target");
  const src = join(root, "internal-src");
  const denylist = join(root, "denylist.txt");
  const fakeBin = join(root, "bin");
  const realGit = Bun.which("git") ?? "/usr/bin/git";

  mkdirSync(fakeBin, { recursive: true });
  const gitShim = join(fakeBin, "git");
  writeFileSync(
    gitShim,
    `#!/usr/bin/env bash
for arg in "$@"; do
  if [ "$arg" = "fetch" ]; then
    exit 0
  fi
done
exec "${realGit}" "$@"
`,
  );
  chmodSync(gitShim, 0o755);

  mkdirSync(target, { recursive: true });
  expect(git(target, ["init", "-b", "main"]).code).toBe(0);
  writeReleaseFiles(target, opts?.targetVersion ?? "4.7.0");
  expect(git(target, ["add", "-A"]).code).toBe(0);
  expect(git(target, ["commit", "-m", "release: Ownward 4.7.0"]).code).toBe(0);
  expect(git(target, ["remote", "add", "origin", PUBLIC_URL]).code).toBe(0);
  expect(git(target, ["update-ref", "refs/remotes/origin/main", "HEAD"]).code).toBe(0);

  mkdirSync(src, { recursive: true });
  expect(git(src, ["init", "-b", "master"]).code).toBe(0);
  writeReleaseFiles(src, opts?.sourceVersion ?? "4.8.0", { path: "README.md", content: "# Ownward\n" });
  expect(git(src, ["add", "-A"]).code).toBe(0);
  expect(git(src, ["commit", "-m", "feat: next snapshot"]).code).toBe(0);
  // Untracked node_modules directory mirrors a normal dev checkout for export-public.sh symlink.
  mkdirSync(join(src, "node_modules"), { recursive: true });
  writeFileSync(join(src, ".gitignore"), "node_modules/\n");
  expect(git(src, ["add", ".gitignore"]).code).toBe(0);
  expect(git(src, ["commit", "-m", "chore: ignore node_modules"]).code).toBe(0);

  writeFileSync(denylist, opts?.denylist ?? "# empty\n");
  return {
    target,
    src,
    denylist,
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      OWNWARD_PUBLIC_DENYLIST: denylist,
    },
  };
}

describe("scripts/export-public.sh & scripts/public-release.sh --co-author", () => {
  test("bash 语法合法且 --help 暴露 --co-author", () => {
    const syntax = Bun.spawnSync(["bash", "-n", EXPORT_PUBLIC, PUBLIC_RELEASE], { cwd: REPO_ROOT });
    expect(syntax.exitCode, syntax.stderr.toString()).toBe(0);

    const exportHelp = Bun.spawnSync(["bash", EXPORT_PUBLIC, "--help"], { cwd: REPO_ROOT });
    expect(exportHelp.exitCode).toBe(0);
    expect(exportHelp.stdout.toString()).toContain("--co-author");

    const releaseHelp = Bun.spawnSync(["bash", PUBLIC_RELEASE, "--help"], { cwd: REPO_ROOT });
    expect(releaseHelp.exitCode).toBe(0);
    expect(releaseHelp.stdout.toString()).toContain("--co-author");
  });

  test("拒绝非法 --co-author 格式（退出码 64）并拦截命中私密 denylist 的署名（退出码 66）", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-export-coauthor-guard-"));
    try {
      const { target, src, env } = setupFixture(root, { denylist: "secretcorp\n" });

      const invalidCases = [
        ["--co-author"],
        ["--co-author", ""],
        ["--co-author", "MissingEmail"],
        ["--co-author", "<no-name@example.com>"],
        ["--co-author", "Bad Space <a b@example.com>"],
        ["--co-author", "Double At <a@@example.com>"],
        ["--co-author", "Line Break <ok@example.com>\nSigned-off-by: Evil <e@x.com>"],
      ];
      for (const args of invalidCases) {
        const res = Bun.spawnSync(["bash", EXPORT_PUBLIC, "--target", target, "--check", ...args], {
          cwd: src,
          env,
        });
        expect(res.exitCode, `args=${JSON.stringify(args)} stderr=${res.stderr.toString()}`).toBe(64);
      }

      const denied = Bun.spawnSync(
        ["bash", EXPORT_PUBLIC, "--target", target, "--check", "--co-author", "Dev <dev@secretcorp.internal>"],
        { cwd: src, env },
      );
      expect(denied.exitCode, denied.stderr.toString()).toBe(66);
      expect(denied.stderr.toString()).toContain("Public commit metadata is blocked by the private denylist.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("--apply 写入去重后的 Co-authored-by trailer，且 public-release.sh --dry-run 正确透传 --co-author", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-export-coauthor-apply-"));
    try {
      const { target, src, env } = setupFixture(root);

      const applyRes = Bun.spawnSync(
        [
          "bash",
          EXPORT_PUBLIC,
          "--target",
          target,
          "--apply",
          "--co-author",
          "Alice Example <alice@example.com>",
          "--co-author",
          "Bob Contributor <bob@users.noreply.github.com>",
          "--co-author",
          "Alice Example <alice@example.com>",
        ],
        { cwd: src, env },
      );
      expect(applyRes.exitCode, `${applyRes.stdout.toString()}\n${applyRes.stderr.toString()}`).toBe(0);

      const msg = git(target, ["log", "-1", "--format=%B"]);
      expect(msg.code).toBe(0);
      expect(msg.stdout).toBe(
        [
          "release: Ownward 4.8.0",
          "",
          "Co-authored-by: Alice Example <alice@example.com>",
          "Co-authored-by: Bob Contributor <bob@users.noreply.github.com>",
        ].join("\n"),
      );

      // Verify scripts/public-release.sh forwards --co-author to export-public.sh (rejecting invalid ident on --dry-run)
      const relBad = Bun.spawnSync(
        ["bash", PUBLIC_RELEASE, "--target", target, "--dry-run", "--co-author", "NotAnEmail"],
        { cwd: src, env },
      );
      expect(relBad.exitCode, relBad.stderr.toString()).toBe(64);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
