# Ownward

English | [简体中文](README.zh-CN.md)

> **Tools change; your project memory stays.** Ownward is a local-first, multi-engine AI engineering workbench that connects **Claude Code**, **Antigravity (`agy`)**, and **Codex** dispatch, cross-engine handoff, scheduled Shifts, plain Markdown memory, and mobile approvals into one continuous loop.

> [!IMPORTANT]
> **Breaking Upgrade Notice: Ownward 4.0 is NOT compatible with `1.x`.**
> V4 redesigns the local runtime store (`data/`), configuration schema (`config.json`), and client wire contracts — in-place upgrades from `1.x` are not supported. If you are running `1.x`, back up your existing `data/` and vault directories first, run a clean `./install.sh`, and update to the `4.0.0` mobile app. To stay on the legacy line, check out tag [`v1.8.1`](https://github.com/whtis/ownward/releases/tag/v1.8.1).

![Ownward V4 Workbench: Main Assistant, multi-role Room collaboration, and live 3-tuple engine switcher](docs/assets/screenshot-workbench.png)

---

## Up and running in 3 minutes

**Apple Silicon Macs running macOS 14 or later** can [download the desktop DMG](https://github.com/whtis/ownward/releases/latest/download/Ownward-macOS-arm64.dmg). Drag Ownward to Applications and open it. The window shows local service setup and then opens onboarding. If macOS blocks an unnotarized build, verify the SHA-256 on the release page, then choose **Open Anyway** under **System Settings → Privacy & Security**.

**Windows 10 / 11 (x64)** can [download the desktop installer (`Setup.exe`)](https://github.com/whtis/ownward/releases/latest/download/Ownward-Windows-x64-Setup.exe). It installs per-user without UAC, supervises local `Runner + daemon` from the system tray (or connects to a remote Ownward host), and auto-updates in the background. If SmartScreen warns on an unsigned build, verify the SHA-256 on the release page, then click **More info → Run anyway**.

**Zero-ceremony out of the box**:
- **Works with whichever CLI you already have**: log in to **any single** supported CLI — **Antigravity (`agy`)**, **Claude Code (`claude`)**, **Codex (`codex`)**, or **CodeBuddy**. Ownward probes installed CLIs dynamically at runtime (and even boots cleanly before any CLI is installed).
- **No manual boilerplate**: `./install.sh` installs [Bun](https://bun.sh) if needed, bundles the web workbench, auto-detects your system language and local IANA timezone in `config.json`, and initializes a plain Markdown vault at `~/Documents/ownward-vault/`.

```bash
git clone https://github.com/whtis/ownward.git
cd ownward
./install.sh
```

<details>
<summary>Linux / foreground mode & optional native clients (macOS / Windows apps · iOS · Android · CLI)</summary>

- **Linux / foreground mode (no `launchd`)**: run `./install.sh --no-launchd && bun run daemon`, and start the isolated session runner in a second terminal with `bun src/runner/entry.ts`.
- **macOS source install**: `./install.sh` opens Ownward.app after starting the services. Use `./install.sh --browser` for the browser interface.
- **4-tab Android & iOS apps**: grab the signed APK from [GitHub Releases](https://github.com/whtis/ownward/releases) or build iOS with Xcode ([clients/ios/README.md](clients/ios/README.md)). In **Settings → System**, set `dashboard.listen` to `"all"` to generate `data/secrets/api-token.txt`, then pair over Tailscale or TLS (see [remote access guide](docs/remote-access.md)).
- **`own` CLI**:
  ```bash
  bin/own work ~/workspace/my-repo "Fix the login crash"        # interactive terminal session
  bin/own work ~/workspace/my-repo "Add unit tests" --bg        # background isolated worktree
  bin/own status                                                # daemon & queue status
  ```
</details>

---

## What you get at a glance

### 1. Live 3-tuple engine switching, cross-engine handoff & multi-role collaboration

- **Instant `Engine · Model · Effort` switching**: hot-swap your active default engine from the sidebar or tune model/effort inside a session in `<5ms`. Hit a rate limit? Hand the session over to another engine in one click with bounded context and live Git awareness.
- **Dual-brain critique & multi-role Rooms**: run heterogenous dual-brain plan critique (`debate_plan`), coordinate parallel role tasks, and run multi-stage spec → dev → read-only QA signoff in Rooms (shown in the hero screenshot above).
- **External CLI observation & takeover**: `claude`, `agy`, and `codex` sessions started in external terminals appear automatically under **Sources** for live read-only watching and one-click takeover.

### 2. Isolated execution with human approval gates

Background tasks run in isolated Git `worktree` checkouts. Safe reads run automatically by policy, while risky commands (migrations, destructive shell ops) pause cleanly in the **Approval Dock** (or mobile quick-approval bar) waiting for your call:

![Task session: live stage progress and risky-command approval dock](docs/assets/screenshot-task-review.png)

### 3. Today view, unified Shift scheduling & Markdown memory

Review ready-to-merge PRs, candidate project memories, agenda items, and recurring **Shifts** (`cron`, `every`, `at` with sleep catch-up-once) in one place. Every finished task writes an auditable Flight Record and distills durable truths into plain Markdown files compatible with Obsidian and Git:

![Today view: pending actions, candidate memories, and Shift schedules](docs/assets/screenshot-today.png)

---

## Engine matrix & security boundaries

| Capability | Antigravity (`agy`) | Claude Code (`claude`) | Codex (`codex`) | CodeBuddy | pi |
| --- | :---: | :---: | :---: | :---: | :---: |
| Dispatch, live stream, approve & wrap up | ✓ | ✓ | ✓ | ✓ | ✓\* |
| In-session model / effort tuning & cross-engine handoff | ✓ | ✓ | ✓ | ✓ | ✓ |
| Unified MCP tool injection (Rooms / Shift / Plugins) | ✓ | ✓ | ✓ | ✓ | — |
| External terminal session discovery, watch & takeover | ✓ | ✓ | ✓ | — | — |

\* `pi` has no sandbox or human-approval protocol, so `add-dir`, `set-access`, `images` and approval requests are rejected explicitly with `PROVIDER_CAPABILITY_UNSUPPORTED`. `pi` is opt-in (`providers.pi.enabled` defaults to `false`) and models are discovered live from `pi --list-models`.

**Boundaries to keep in mind** (full details in [SECURITY.md](SECURITY.md)):
- **Everything stays on your machine**: source code, credentials, local plugins (`~/.ownward/plugins/`), and your Markdown vault never leave your host; mobile apps are strictly a remote control surface.
- **Explicit access & checkpoints**: agents inherit your OS user permissions (`worktree` isolates Git checkouts, not OS sandboxes). The server binds `127.0.0.1:4517` by default; `listen: "all"` enforces token auth and should always be paired over Tailscale or HTTPS.

---

## Documentation & development

```bash
bun install --frozen-lockfile && ./verify.sh
```

- **Architecture & codebase map**: [ARCHITECTURE.md](ARCHITECTURE.md) · [SELF.md](SELF.md)
- **Configuration & Feishu / GitHub / Gmail connectors**: [Configuration guide](docs/configuration.md) · [Remote access guide](docs/remote-access.md)
- **Zero-boilerplate plugin example**: [examples/plugins/oncall-triage](examples/plugins/oncall-triage)
- **Native client guides**: [macOS](clients/macos/README.md) · [Windows](clients/windows) · [iOS](clients/ios/README.md) · [Android](clients/android/README.md)
- **Changelog & contributing**: [CHANGELOG.md](CHANGELOG.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [Apache License 2.0](LICENSE)
