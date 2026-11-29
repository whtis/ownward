# Ownward

English | [简体中文](README.zh-CN.md)

> Your work, carried forward.

![Ownward: a local-first AI workbench unifying tasks, role orchestration, and project memory](docs/assets/ownward-hero.svg)

Ownward is a local-first AI workbench (**macOS** primary, with Linux foreground / user-service support). Dispatch work from the web workbench, the native macOS window, the 4-tab iOS & Android apps, or your terminal, and let **Antigravity (`agy`)**, **Claude Code (`claude`)**, **Codex (`codex`)**, or **CodeBuddy** carry it out — while every run, diff, verification, and conclusion is distilled back into plain Markdown project memory on your machine.

It is not yet another chat box. It solves the part of AI-assisted engineering and daily operations that breaks most easily: **tasks keep moving and asking for approvals after you step away from your desk, switching engines when rate-limited doesn't mean re-explaining context, and the next session or scheduled Shift starts with the facts the last one left behind.**

> **Boundary**: Your source code, credentials, Markdown vault, and agent CLIs stay on your machine. The mobile apps are strictly a remote control and approval surface — code is never copied to or executed on your phone.

## What it is, and what it isn't

| Ownward is | Ownward is not |
| --- | --- |
| A local background service (daemon) + an isolated execution process (Runner) | An IDE or code editor replacement |
| One unified control plane for Antigravity / Claude Code / Codex / CodeBuddy | An OS-level security sandbox for untrusted code |
| A workspace with persistent Roles, Topic × Master orchestration, and Shift scheduling | A cloud-hosted code execution service |
| A memory layer that writes Runs, diffs, checks, and conclusions into local Markdown | A proxy or API relay for model providers |

Agents run on your machine under your user account and inherit its permissions. Background `worktree` checkouts isolate Git working trees, **not** OS permission boundaries.

## The V4 workflow in 90 seconds

![Ownward architecture overview: surfaces, daemon/Kernel, isolated Runner/Providers, and local Markdown vault](docs/assets/architecture-overview.svg)

A unit of work moves through six steps:

1. **Input**: tell the main assistant what needs doing from your phone, web, or terminal — or let Feishu (Lark), GitHub, Gmail, or a scheduled **Shift** feed the stream.
2. **Triage**: deterministic rules surface items worth your attention as **Actions**, keeping routine noise in the log.
3. **Execute**: the assistant routes work to the right project or domain **Role**, and the isolated Runner drives `agy`, `claude`, `codex`, or `codebuddy`. Multi-step engineering work can spin up a **Topic × Master** orchestrator with inline dual-brain plan critique.
4. **Record**: every turn is tracked as a Run; completed tasks produce an auditable **Flight Record** (goal, tool trail, diff, checks, conclusion).
5. **Confirm**: high-risk commands wait in the approval dock / mobile capsule bar; staged reply drafts only send when you click Send; reusable long-term insights wait in `_candidates/` until you promote them.
6. **Continue**: the next follow-up, task, or scheduled Shift automatically loads updated project & role memory instead of digging through old chat logs.

![Ownward work loop: capture, triage, execute, record, human checkpoint, and carry context forward](docs/assets/workflow-loop.svg)

### Three layers of conversation in V4

V4 removes disconnected plain-chat silos so every conversation is grounded in real context:

- **Main Assistant**: your single front door. Reads the Vault read-only, consults active roles (`consult_role`) to gather facts, dispatches work to the right role, or presents structured choice cards when a decision is needed.
- **Roles & Topics (`Role Hub` & `Topic × Master`)**: every Git repository gets an automatic project Owner, while non-repo duties belong to domain roles. For complex cross-cutting work, a Master orchestrator runs bounded dual-brain critique (`debate_plan`), dispatches parallel Workers, and verifies Git/test outcomes before closing the topic.
- **Task Sessions**: bound to a real directory or isolated `worktree`, supporting live streaming, approval gates, zero-loss in-engine model/effort switching, and cross-engine handoff.

### Core concepts in plain words

| Term | Meaning |
| --- | --- |
| Role | A persistent agent persona with its own scope, repositories, principles, and memory |
| Task / Session | A unit of work handed to an agent and its durable, resumable conversation context |
| Topic × Master | Multi-task orchestration where a Master role debates the plan, coordinates Workers, and verifies deliverables |
| Shift | V4's unified persistent scheduler (`cron`, `every`, `at`) with catch-up-once and exponential backoff |
| Action | A card on Today that needs your confirmation, reply (with optional staged draft), or decision |
| Flight Record | The auditable post-run summary: goal, tool summary, diff, test results, and conclusion |
| Plugin | Zero-boilerplate file-convention extension under `~/.ownward/plugins/<id>/` (`plugin.json` + `index.ts` + `SKILL.md`) |
| Provider | An execution engine CLI: Antigravity (`agy`), Claude Code (`claude`), Codex (`codex`), or CodeBuddy |

## Up and running in 3 minutes

### 1. Prerequisites

- **macOS** (primary, with LaunchAgent background services and optional native desktop app) or **Linux** (foreground / user-service mode)
- [Bun](https://bun.sh) (installed automatically by `./install.sh` if missing)
- Git (macOS: included with Xcode Command Line Tools)
- **Any single** agent CLI logged in on your machine: **Antigravity (`agy`)**, [Claude Code](https://claude.com/claude-code) (`claude`), [Codex CLI](https://github.com/openai/codex) (`codex`), or optionally [CodeBuddy](https://copilot.tencent.com)

Ownward V4 probes installed CLIs dynamically at runtime — having **only one** CLI installed (for example `agy` or `codex` without `claude`) works out of the box across the main assistant, task dispatch, and background helpers. If no CLI is installed yet, `./install.sh` still boots the workbench cleanly so you can install any CLI later and switch live from the top bar.

### 2. Install and open the workbench

**macOS (recommended — installs persistent LaunchAgents):**

```bash
git clone https://github.com/whtis/ownward.git
cd ownward
./install.sh
open http://127.0.0.1:4517
```

**Linux / foreground / custom supervisor mode (skips `launchd`):**

```bash
git clone https://github.com/whtis/ownward.git
cd ownward
./install.sh --no-launchd && bun run daemon
# In a second terminal (or systemd --user service) for background agent sessions:
bun src/runner/entry.ts
```

`./install.sh` runs `bun install`, builds `web/dist` (`bun run build:web`), initializes `data/logs` and `0700` `data/secrets`, generates untracked `config.json` (auto-detecting system language and local IANA timezone) and `prompts/owner.md`, symlinks `~/.local/bin/own`, and on macOS loads `ai.ownward.runner` and `ai.ownward.daemon`.

> **Optional native macOS app shell**: prefer a dedicated Dock icon and native menu bar over a browser tab? Run `clients/macos/build.sh --install` (zero external dependencies; builds `~/Applications/Ownward.app`).

### 3. Pair the 4-tab native mobile apps (iOS / Android)

Both native mobile apps share V4's 4-tab layout (**Assistant / Work / Today / More**) with a global quick-approval capsule bar, half-sheet 3-tuple engine picker, Role Hub, Shift controls, and Vault notes editor:

1. In the web workbench, open **Settings → System**, set `dashboard.listen` to `"all"`, and save.
2. Saving `listen: "all"` immediately generates `data/secrets/api-token.txt` (`0600`). Restart `ai.ownward.daemon` once when switching from `"local"` to `"all"`.
3. Connect over a trusted encrypted network (such as Tailscale or an HTTPS reverse proxy — **never expose port `4517` raw to the public internet**), then enter `http://<tailscale-ip>:4517` and the token from `data/secrets/api-token.txt` in the app.

### 4. Dispatch from the CLI (`own`)

```bash
# Open in a foreground Terminal when you want interactive control
bin/own work ~/workspace/example "Fix the login page crash"

# Run in the background inside an isolated worktree
bin/own work ~/workspace/example "Add missing unit tests" --bg
bin/own work ~/workspace/example "Refactor the router module" --bg --codex

bin/own status       # daemon and queue status
bin/own tasks        # task list
bin/own logs         # daemon logs
bin/own done <id>    # harvest a finished terminal task
```

## Core capabilities

### Live 3-tuple engine switching & cross-engine handoff

The **Engine · Model · Effort** pill in the top bar and session header hot-reloads in `<5ms`:

- **In-engine tuning without losing context**: changing model or reasoning effort within the same engine (`/model opus`, `/effort high`, or via the tuple picker) updates parameters in place and resumes the exact same native session on the next turn.
- **Bounded cross-engine handoff**: when one provider hits rate limits or you want a second opinion from another model family, hand the session over in one click. Ownward injects bounded recent history, instructs the new engine to inspect live Git/workspace state first (never replaying past side effects), and preserves every native session ID + paste-ready terminal resume command under **Session lineage & resume commands**.
- **External CLI observation & one-click takeover**: `agy`, `claude`, and `codex` sessions started directly in external terminals are discovered automatically under **Sources → External**, where you can watch live transcripts read-only or take them over into Ownward once idle.

```text
Antigravity (agy) ──rate limit / second opinion──→ Claude Code ──same workspace──→ Codex / CodeBuddy
         └────────────── native session lineage, Runs, and Flight Records stay intact ──────────────┘
```

### Unified Shift scheduling & collapsed routine reports

Recurring checks, daily digests, and timed reminders run on **Shift** (`cron` expressions, fixed `every` intervals, and one-shot `at` timers):

- Missed runs while your Mac was asleep execute at most once on wake (`catch-up-once`), with automatic exponential backoff on consecutive failures.
- Automated outputs are grouped cleanly under **Work → Automated** and **Today → Routine reports (`×N`)** so recurring jobs never drown out human-initiated work.

### Plain Markdown project memory (Vault)

Stored by default at `~/Documents/ownward-vault/` as plain Markdown files compatible with Obsidian, Git, and any text editor:

```text
~/Documents/ownward-vault/
├── ownward/             # Ownward's own daily activity log
├── roles/<id>/          # role README, principles, and durable decisions
├── projects/<slug>/     # project README, evolution logs, and current truth
├── flights/             # auditable Flight Record for every completed task
└── memory/              # people / preferences / commitments / goals
    └── _candidates/     # candidate long-term knowledge awaiting human promotion
```

## Where your data lives and security boundaries

| Data | Default location / destination | Notes |
| --- | --- | --- |
| Config, session index, Shifts, logs | Local `data/` directory | `config.json`, `data/`, secrets, and Vault are gitignored — never commit them |
| Project & role memory | Your local Markdown Vault | Plain files you own, search, edit, version, and back up |
| Prompts & tool calls | Selected CLI's model provider | Governed by Google / Anthropic / OpenAI / Tencent terms of service |
| Remote mobile access | Bound to `127.0.0.1:4517` by default | `listen: "all"` enforces Bearer token / session auth; pair over Tailscale or TLS |

Four security invariants to keep in mind:

- Local loopback only by default; `dashboard.listen="all"` binds `0.0.0.0` and must be paired with Tailscale or a TLS proxy.
- Agents inherit your OS user's file and command access. Keep `safe` mode for daily work (policy auto-approves safe reads while prompting on risky commands); enable `allowFullAccess` only when you explicitly accept the risk.
- Background `worktree` isolation separates Git checkouts, not OS filesystem permissions.
- Three human checkpoints remain mandatory: high-risk command approvals, sending staged external replies, and promoting `_candidates/` into formal memory.

See [SECURITY.md](SECURITY.md) and the [remote access guide](docs/remote-access.md) for full details.

## Support matrix

| Capability | Antigravity (`agy`) | Claude Code (`claude`) | Codex (`codex`) | CodeBuddy |
| --- | :---: | :---: | :---: | :---: |
| Dispatch, stream, approve, and wrap up in Ownward | ✓ | ✓ | ✓ | ✓ |
| In-session model & reasoning effort switch | ✓ | ✓ | ✓ | ✓ |
| Bounded cross-engine session handoff | ✓ | ✓ | ✓ | ✓ |
| Universal MCP tool injection (Orchestrator / Shift / Plugins) | ✓ | ✓ | ✓ | ✓ |
| Unified Run & Flight Record archiving | ✓ | ✓ | ✓ | ✓ |
| External CLI session discovery, live watch & takeover | ✓ | ✓ | ✓ | — |

Clients, connectors, and plugins:

- **Web workbench**: served directly by the daemon at `http://127.0.0.1:4517` (auto-adapting to English or Chinese).
- **macOS native app shell**: build `Ownward.app` with [clients/macos/build.sh](clients/macos/build.sh) (docs: [clients/macos/README.md](clients/macos/README.md)).
- **Android**: download signed APKs from [GitHub Releases](https://github.com/whtis/ownward/releases) or build locally per [clients/android/README.md](clients/android/README.md).
- **iPhone (iOS)**: build and sign with Xcode per [clients/ios/README.md](clients/ios/README.md) and [Signing.xcconfig.example](clients/ios/Signing.xcconfig.example).
- **Optional connectors (all off by default)**: Feishu / Lark (message triage, calendar agenda, interactive assistant DM cards), GitHub (notifications & PR review/merge inspector), and Gmail (triage & reply drafts). Setup details in [AGENTS.md](AGENTS.md).
- **File-convention plugins**: drop `plugin.json` + optional `index.ts` + `SKILL.md` into `~/.ownward/plugins/<id>/` to add custom MCP tools, HTTP endpoints, and message hooks. Start from [examples/plugins/oncall-triage](examples/plugins/oncall-triage).

## Troubleshooting quick reference

| Symptom | What to check first |
| --- | --- |
| Browser can't open port `4517` | Run `bin/own status` and `bin/own logs`; verify `bun run build:web` has built `web/dist` and the port is free |
| `own: command not found` | Add `~/.local/bin` to your `PATH`, or invoke `bin/own` from the repository |
| A provider shows as unavailable | Confirm the CLI is installed and logged in from a terminal, or pick another engine in the top-bar switcher |
| A background task isn't progressing | Check `ai.ownward.runner` and `bin/own logs`; never blindly replay a turn whose outcome is unknown |
| Phone app can't connect | Ensure `dashboard.listen` is `"all"`, restart the daemon once, and connect over Tailscale / HTTPS with `api-token.txt` |

## Developing Ownward

Ownward is a Bun / TypeScript daemon + isolated Runner with a Preact + Signals web workbench in `web/` (`main.js` < 80KB raw, bundled into `web/dist` via `bun run build:web`; `croner` is the sole lightweight runtime dependency for timezone-accurate Shift scheduling). The daemon drains active work cleanly before restarting.

```bash
bun install --frozen-lockfile
./verify.sh
```

`./verify.sh` runs bundle checks, strict root and web TypeScript checks, 2,400+ unit & DOM smoke tests, a `<3s` cold-start daemon smoke test, API probes, bundle budget checks, and path-traversal guards. Read [ARCHITECTURE.md](ARCHITECTURE.md) and [SELF.md](SELF.md) before modifying core internals, and see [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines.

## Documentation map

- **Getting started**: this README → [Up and running in 3 minutes](#up-and-running-in-3-minutes) → [SECURITY.md](SECURITY.md)
- **Architecture & internals**: [ARCHITECTURE.md](ARCHITECTURE.md) · [SELF.md](SELF.md)
- **Configuration & connectors**: [AGENTS.md](AGENTS.md)
- **Remote mobile access**: [docs/remote-access.md](docs/remote-access.md)
- **Plugin example**: [examples/plugins/oncall-triage](examples/plugins/oncall-triage)
- **Native client builds**: [clients/ios/README.md](clients/ios/README.md) · [clients/android/README.md](clients/android/README.md) · [clients/macos/README.md](clients/macos/README.md)
- **Releases & roadmap**: [CHANGELOG.md](CHANGELOG.md) · [ROADMAP.md](ROADMAP.md) · [CONTRIBUTING.md](CONTRIBUTING.md)

## License

[Apache License 2.0](LICENSE)
