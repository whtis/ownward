# Public release maintenance

Ownward's public repository (`https://github.com/whtis/ownward`) is updated from a
reviewed export snapshot. A release is a source snapshot, so its semantic
version, client version metadata, and changelog are part of the public contract.

## Version parity

The public repository carries the **same version as the primary development tree**.
Do not open a separate public patch line: when a release ships as `x.y.z`, the
public snapshot that carries it is `x.y.z` too.

### Version-line tags

Historical generations are preserved as annotated tags for comparison and
rollback (back up `data/` and the vault before rolling back across major
generations):

- `v1-final` — last production commit before the V2 desktop redesign.
- `v2-final` → `fcf099e` — last V2 production commit (`master` on 2026-11-04).
- `v3-final` — last V3 commit prior to the Ownward V4 cutover (`d7ff927`).

## Repository layout (V4)

The directories a maintainer verifies when cutting a public release:

- `ARCHITECTURE.md` — single source of truth for Ownward V4 architecture and
  subsystem boundaries.
- `src/` — daemon, Kernel, Runner (`src/runner/`), dynamic engine router &
  CLI probe (`src/config/`), dual-brain debate tool (`src/orchestrator/`),
  multi-role collaboration rooms (`src/rooms/`),
  unified `Shift` scheduler (`src/shift/`), file-convention plugin loader
  (`src/plugins/`), and providers (`claude-code`, `codex`, `agy`).
- `web/` — Preact + signals workbench (`web/src/`, `web/public/`,
  `web/index.html`, `web/DESIGN.md`). `web/dist/` is build output
  (`bun run build:web`) and is never committed.
- `clients/macos/` — zero-dependency Swift WKWebView desktop shell
  (`clients/macos/build.sh`).
- `clients/windows/` — Tauri v2 + Edge WebView2 Windows desktop shell, local
  `Runner` + `daemon` supervisor, Inno Setup installer, and detached atomic
  `.zip` self-updater (`clients/windows/build.ps1`).
- `clients/ios/`, `clients/android/` — optional 4-tab mobile clients sharing
  pure-logic expected-value tables with `web/src` (see `SELF.md` rule 12).
- `examples/plugins/oncall-triage/` — reference company-neutral V4
  file-convention plugin (`plugin.json` + `index.ts` + `SKILL.md`).

## Release metadata & export checklist

Keep these version strings aligned for every public release:

- `package.json` → `version`
- `clients/ios/project.yml` → `MARKETING_VERSION` (pure `X.Y.Z`) and
  `OwnwardVersionName` (plus `Ownward/Resources/Info.plist` synced via
  `xcodegen generate`)
- `clients/android/app/build.gradle.kts` → `versionName`
- `clients/windows/Cargo.toml` & `clients/windows/tauri.conf.json` → `version`
- the top `## [x.y.z]` entry in `CHANGELOG.md`

Before tagging a public release (`vX.Y.Z`):

1. Run `./verify.sh` at the repository root (bundling, TypeScript checks, all
   server & web unit tests including the internal-name leak guard in
   `src/install-readiness.test.ts`, `<3s` clean-directory cold boot, API probes,
   and web bundle size budget).
2. **Only when mobile client code changed**: if commits since the last release
   modified `clients/ios/` or `clients/android/` (beyond version metadata), run
   the affected client's tests (`cd clients/ios && ./build.sh --test` or
   `cd clients/android && ./gradlew :app:testReleaseUnitTest :app:assembleDebug`),
   and push an `android-v*` tag only when shipping a new Android APK.
3. Do **not** copy private Git history, runtime `data/`, `config.json`,
   credentials, `~/.ownward/plugins/*`, or organization-specific text into the
   public snapshot. Cutover backups (`config.json.cutover-*.before`) can contain
   live plugin credentials. The exporter rejects them anywhere in the snapshot;
   staging rejects them anywhere in the candidate commit’s reachable history,
   even if a later commit deleted the backup.
4. Preserve author credit and public links verbatim: keep `Tis Wu`, `whtis`,
   `https://github.com/whtis/ownward`, and `https://whtis.github.io/ownward/`
   unchanged across Settings footers and documentation (see
   `docs/app-guidelines.md` §3).
5. **External PR attribution & closure**: when a release integrates an external
   PR from `whtis/ownward`, pass `--co-author "Name <email>"` (repeatable) to
   `scripts/public-release.sh` or `scripts/export-public.sh` so the exported
   snapshot commit carries `Co-authored-by:` trailers, credit the contributor in
   `CHANGELOG.md` and the GitHub Release notes, and comment on + close the PR
   with the public commit SHA and release link once the tag is live.

### Automated desktop & Pages release

Use `scripts/public-release.sh` to run the full public export and release tag flow in one step:

```sh
bash scripts/public-release.sh --target /path/to/public-ownward --dry-run
bash scripts/public-release.sh --target /path/to/public-ownward [--with-android] [--co-author "Name <email>"]
```

Pushing `vX.Y.Z` to `whtis/ownward` triggers `.github/workflows/macos-release.yml` and `.github/workflows/windows-release.yml` (building `Ownward-macOS-arm64.{dmg,zip}` + `macos.json` and `Ownward-Windows-x64-{Setup.exe,zip}` + `windows.json`, then creating/updating the unified `Latest` GitHub Release), which automatically triggers `.github/workflows/pages.yml` to refresh `site/macos.json` and `site/windows.json` for desktop in-app update checks.

For direct `git push` from a development clone, install `scripts/pre-push` as its
executable Git `pre-push` hook. With the default hooks directory, run this from
its permanent primary checkout (the hook is shared by all linked worktrees):

```sh
ln -s "$PWD/scripts/pre-push" "$(git rev-parse --git-path hooks/pre-push)"
```

If you use `core.hooksPath` or already have a hook, integrate the check into
that hook instead of replacing it (pass the same ref-update input to both).
Git does not install hooks on clone; this local protection is not a server rule.
