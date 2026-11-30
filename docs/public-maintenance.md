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
  CLI probe (`src/config/`), Topic × Master orchestrator (`src/orchestrator/`),
  unified `Shift` scheduler (`src/shift/`), file-convention plugin loader
  (`src/plugins/`), and providers (`claude-code`, `codex`, `agy`).
- `web/` — Preact + signals workbench (`web/src/`, `web/public/`,
  `web/index.html`, `web/DESIGN.md`). `web/dist/` is build output
  (`bun run build:web`) and is never committed.
- `clients/macos/` — zero-dependency Swift WKWebView desktop shell
  (`clients/macos/build.sh`).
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
   public snapshot.
4. Preserve author credit and public links verbatim: keep `Tis Wu`, `whtis`,
   `https://github.com/whtis/ownward`, and `https://whtis.github.io/ownward/`
   unchanged across Settings footers and documentation (see
   `docs/app-guidelines.md` §3).
