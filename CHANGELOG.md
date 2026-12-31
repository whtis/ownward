# Changelog

All notable public changes to Ownward are documented here.

## [4.16.0] — 2027-01-01

- **Try the next-generation React 19 unified workbench at `/next`** alongside the existing `/` Preact workbench across Web, macOS, Windows, iOS, and Android. Run the full V4 workbench—resizable 248px WideSidebar and 56px SlimRail, multi-select batch actions, Collaboration Rooms, Today Session Board & Calendar, Roles, Library (`/next/library`), Plugins, and full Settings—on standard React 19 (`react@19.3.1` + `@preact/signals-react`) with instant one-tap switching back to `/` or the legacy native mobile UI while keeping `/` under its 80 KB bundle budget.
- **Switch seamlessly between native UI and `/next` inside iOS and Android apps** via `POST /api/auth/session` (Bearer-to-HttpOnly session cookie exchange without URL tokens), complete with same-origin Library share preview subframes, authenticated file downloads and native `UIActivityViewController` / `FileProvider` exports, camera capture and MIME-validated file uploads, first-screen native fallback & timeout recovery, deep-link routing, and Android back-button overlay dismissal.
- **Extend macOS and Windows native desktop bridges to `/next` and `/library`** with strict workbench path allowlists, mode-preserving notification and menu navigation, and isolated `/next/manifest.webmanifest` standalone PWA launch metadata.
- **Polish Markdown notes, Settings numeric editors, notifications, and resource cleanup**: preserve reading-mode todo checkbox auto-save and managed read-only `status.md` rollback under React 19, allow clearing and typing intermediate values in Settings numeric inputs with instant draft discard reset, key Calendar rule history views against stale responses, support `/library`, `/next`, and `ownward://shares` in-app notification targets, and revoke conversation share-card Blob URLs immediately on redraw and close.

## [4.15.0] — 2026-12-30

- **Switch Codex default Fast directly in the composer and inherit tiers on fork** across Web, iOS, and Android. Toggle the default Fast tier beside the model selector without leaving your conversation, and choose whether a forked Codex session keeps its parent service tier or follows the default setting.
- **Scroll long conversations smoothly and follow handoffs in Main chat.** Segment-level windowing in Web keeps 2,400+ message sessions under 1,200 DOM nodes and within the 60 fps scroll budget while preserving reading anchors and search jumps. Main chat also continues existing matters on demand, showing live tool elapsed time, queue duration, and read-only handoff context.
- **Harden multi-device pairing and remote origin isolation** across Windows, macOS, iOS, and Android. Changing a host address now requires fresh credentials and isolated session storage, Windows restricts bridge permissions per window and origin, iOS safely tears down active streams when switching servers, and Android prewarms WebView off the main thread.
- **Preview opt-in host-served model comparison and guide pages** in **Settings → Labs** (`labs.draftModelPage` and `labs.sharedInfoPages`) across Web, iOS, and Android for draft Codex model comparison, subscription quota details, live CLI model capabilities, and session fork rules, alongside Codex × Antigravity dual-engine cross-review and CLI effort capability detection.

## [4.14.0] — 2026-12-29

- **Manage multiple conversations** on desktop, mobile Web, iOS and Android. Archive eligible sessions, mark selected ordinary results as read, or compare selected summaries in a draft you review before sending. Pending requests stay open.
- **Organize Library shares** from each row or in batches. Archive and restore shares, select a filtered list, and confirm permanent deletions. Expired links remain blocked while their content stays available to the owner.
- **Work more comfortably on touch screens.** Quote or share selected text from chat messages. The Web selection toolbar follows the last selected line, and desktop connection status now sits beside Settings.

## [4.13.0] — 2026-12-27

- **Mobile session fork & three-platform composer engine quota** — Added session forking on iOS and Android (reusing `POST /api/dev/fork` with shared-directory confirmation, preserved drafts, and explicit unavailability reasons), and moved live engine subscription quota badges into the composer across Web, iOS, and Android with per-session / per-role engine resolution, expired-window filtering, and Codex account matching.
- **Mobile links, text selection, local redacted share cards & Android screenshot preview** — Fixed Markdown links inside bold text and Library relative/preview URLs (preserving query parameters and `#code` fragments) while stripping raw Markdown from conversation titles; upgraded text selection and whole-message copy across iOS (`UITextView`) and Android; added editable, redacted local share card previews across main-assistant, task, and observed sessions (hiding share links, passcodes, and credentials); and added Android 14+ foreground screenshot callback preview without reading the photo gallery.
- **Android in-app updater stability (carried forward from 4.12.0 build 202612262)** — Kept the update bottom sheet steady during download progress updates, allowed collapsing non-forced downloads to continue in the background, added automatic retry on stream drop or read timeout, and fixed the 5-second update pill timer.
- **Structured Settings, Codex service tiers & live catalog verification** — Upgraded Web Settings with structured editors for CLI commands, stdio MCP servers, project routes, and allowed roots (zero hand-edited JSON fields), complete 132-field schema coverage and reload-scope indicators, fork onboarding guidance, Codex `serviceTier` (`Standard` / `Fast`) with explicit parent-tier fork option, and per-`CODEX_HOME` Runner catalog re-verification.
- **R&D Workflows, clickable task file links & local connectors** — Added the 7-node R&D Workflow and custom read-only sequential templates in Collaboration Rooms (behind `labs.rooms`, with optional Lark draft capture), enabled clickable absolute local path links and read-only `.command` preview in Web task answers, added an opt-in local BOSS Zhipin application tracking connector (macOS only, disabled by default), and fixed Windows cross-platform CI test issues across config coverage, local ledger permissions, and workflow Git/verify checks.

## [4.12.0] — 2026-12-26

- **Independent sessions & Today Session Board** — Start each new topic in its own isolated Runner session; single-role dispatches hand off in place to the execution chat while preserving orchestration history, and the Today **Session Board** tracks cross-day runs, pending requests, and new results across Web, iOS, and Android, alongside desktop multi-select consultation drafts.
- **Parent-session replies, PR tracking, batch review & dual-engine comparison** — Answer clearly attributed subtask requests directly from the parent session with round-level verification, track PR CI and review waiting states, stage cross-file diff review notes to send back in one batch, compare two engines side by side on isolated worktrees, and run queued dispatches with configurable concurrency limits.
- **Graded memory triage** — Automatically archive verified facts, commitments, and duplicates while keeping preferences, principles, major decisions, and conflicts for human confirmation, with daily briefings and 14-day one-click undo.
- **Per-engine defaults & Antigravity quota** — Configure each engine's default model and reasoning effort in Settings without ambiguous placeholder picker entries, and display official `agy` CLI per-model-group quota usage and reset times across Web, iOS, and Android.
- **Antigravity App desktop observation** — Read-only observe and harvest local Antigravity App desktop sessions alongside CLI transcripts without crowding CLI session listings.
- **Library & sharing polish** — Collapse the Library sidebar and keep independent search keywords per tab (Notes / Shares / Files), harden cross-site private share authentication with trusted outer-frame restoration, and lay out Markdown tables cleanly in long share images.

## [4.11.0] — 2026-12-22

- **Mobile conversations** — iOS and Android now open each conversation from a unified list, with scoped history search and access to archived chats. Work status refreshes across devices on reconnect.
- **Search and files** — Web search can filter by source and time, highlight the matching message and jump to it. Review Codex output files before saving them to the private Library.
- **Today and project memory** — Review memory candidates together, act on weekly goals and recover from routine failures in Today. Project status snapshots stay separate from hand-written notes.
- **Sharing and coordination** — Open a protected share with a passcode link, edit expiration dates and print shared pages. Lark supports role-specific bots and interactive delivery decisions.
- **Reliability** — Improved input ownership checks, retry handling, scheduled runs, notification indexing and context compression settings.

## [4.10.0] — 2026-12-15

- **Native Windows 10/11 desktop app & silent atomic auto-update**: added the Tauri v2 + Edge WebView2 Windows desktop client (`clients/windows/`) supporting both **Local mode** (supervising local `Runner` + `daemon` via bundled `bun.exe` with health-check auto-rollback) and **Remote mode** (Windows Credential Manager token storage + HttpOnly session cookie sync), dynamic Shiba status-dot system tray, single-instance `ownward://` deep links, per-user Inno Setup installer (`Ownward-Windows-x64-Setup.exe`), and detached SHA-256-verified silent `.zip` self-updates (`site/windows.json`); adapted cross-platform UI copy, Explorer/Finder local file actions, and `Ctrl+` / `⌘` shortcut hints; and unified Windows CLI discovery (`.cmd` shim unwrapping), PowerShell quoting, Win32 Named Pipe Runner IPC fallback, and NTFS junction skill links.
- **Library private Files & customizable tab order across Web, iOS & Android**: added private **Files** storage to **Library** alongside Notes and HTML Shares with chunked uploads, inline media/text previews, and original file downloads, plus customizable Library tab ordering synced across Web, iOS, and Android.
- **Unified multi-device switching, live model catalogs & role-session engine selection**: unified multi-device connection lists and single-select switching across macOS, Windows, iOS, and Android; added engine and model selection when opening new conversations in Role workspaces across Web, iOS, and Android; connected Settings model selectors to live CLI catalogs; and enabled follow-up replies, context write-back, and sidebar indexing on proactive reminder cards in Main chat.
- **Multi-tab right split preview, multi-dispatch grouping & V4 streamlining**: added a docked multi-tab right preview pane in Web with an extensible native side-browser protocol (`docs/side-browser-protocol.md`); grouped multi-dispatch tasks in Main chat with back-navigation and search; distinguished routine report warnings from execution failures; restored daily first-person project decision and memory candidate extraction; and streamlined the V4 codebase by retiring legacy `Topic × Master` orchestration and obsolete compatibility layers.

## [4.9.0] — 2026-12-10

- **Main chat live turn progress, controls & B+ dual-view across Web, iOS & Android**: streamed live turn progress (phase, elapsed timer, step trail, heartbeat, context tokens, and partial previews) with inline **Stop**, **Withdraw queued**, and **Resolve stalled** controls; renamed the home workspace to **Main chat** across all clients; added the **All active / Main chat only** dual-view toggle including unlinked direct role sessions; and simplified dispatch card status badges.
- **Unified archive/restore, bidirectional sync & full-text archive search**: unified archiving and recovery across sessions, Main chat cards, and collaboration rooms with Undo toasts, active linked-work archive guards, archived lists, full-text search across archived sessions (`/api/search`), and stale exited-session running-state convergence.
- **Work attention hierarchy, 5-tag action signals & quiet PR handling**: upgraded Web, iOS, and Android work lists with orthogonal **Action** and **Unread** filters, 5-tag action badges (**Error / Release / Decide / Reply / Confirm**), safe **Read all** and manual unread, full collaborative parent-child hierarchy (keeping urgent subtasks nested under visible parents and elevating child action signals when collapsed), and quiet collapsible **PRs** handling in **Today**.
- **Library (Notes + HTML Shares) with revision rollback & duplicate cleanup**: upgraded **Notes** to **Library** across Web, iOS, and Android with 3-tier share visibility (**Private / Passcode / Public link**), cross-tab search, inline title/visibility/passcode/expiry management, copy link/bundle, 3-revision snapshot rollback, and same-source duplicate cleanup.
- **macOS remote client mode, expanded `own` CLI, split-pane Web workbench & reliability**: added macOS remote-only client mode (automatically stopping local services when switching to remote); expanded the `own` CLI with `share publish`, `shift`, `ask`, `task`, `engine`, `roles`, `doctor`, and enhanced log/status inspection; unified resizable split panes and docked right inspectors across Web views; governed tool-process error semantics and file attribution across clients; added isolated role-managed Shift scheduling; and hardened delivery receipts, staging hot-swap, and 3-way conflict resolution.

## [4.8.0] — 2026-12-07

- **Non-intrusive silent auto-updates across macOS, Web, Android & iOS**: added zero-dependency background `.zip` pre-downloading with SHA-256 and code-signature checks plus atomic `.app` swap on restart or quit for macOS Desktop; added a subtle sidebar update pill/popover with running-task guard and live daemon build refresh notice in Web; added 12-hour throttled background checks, unmetered Wi-Fi APK pre-download (Android), one-time 5s bottom pills, More-tab badges/inline cards, and per-build dismiss across Android and iOS; and updated release workflows and GitHub Pages feeds (`site/macos.json`, `site/android.json`) with package size and self-update metadata.
- **Mobile & narrow-Web collaborative subtasks**: added nested collaborative subtask hierarchy in Android, iOS, and narrow-screen Web work lists along with a direct collaboration jump bar in task detail views.
- **Operational Insights, Labs switches & share visibility paths**: added the Operational Insights dashboard and merged Settings status & usage into System Status; added Settings **Labs** switches gating experimental collaboration rooms off by default; and separated share URLs into unauthenticated `/share/link/<token>` and token-gated `/share/auth/<token>` routes with clear restricted-access prompts.
- **Cross-platform polish & reliability**: unified centered paper-ink dialogs and configuration diff review layouts in Web; replaced generic default reasoning-effort labels with real per-engine effort identifiers across Web, iOS, and Android; prevented benign Codex tool-routing stderr from being misreported as turn failures; and hardened install-lock recovery and detached `launchd` delivery execution.

## [4.7.0] — 2026-12-06

- **Unified Shiba brand icon across sharing, website, favicons & clients**: replaced the legacy blue-chevron logo on Web conversation share cards with the Shiba shopkeeper icon, added `favicon.ico`, `apple-touch-icon.png`, and `192`/`512` PWA PNG icons, injected Shiba favicon and OpenGraph/Twitter preview metadata into hosted `/share/<token>` HTML pages and server utility pages (with public static icon serving in remote mode), updated the project website (`site/`) wordmark and social preview card, refreshed README screenshots, and aligned remaining assistant avatars across Web, iOS, and Android.
- **Multi-role collaboration rooms, sidebar subtasks & unified delivery cards**: added in-app multi-role collaboration rooms with presets, nested collaborative subtask visibility in the left sidebar with an upgraded top collaboration bar, and unified one-click delivery release cards (`request_delivery`) with hardened shared-process MCP registration.
- **`pi` Provider & live CLI model catalogs across 5 engines**: added the opt-in `pi` Runner provider (`providers.pi.enabled = false`, thanks to @DeeWooo in #2) and unified live CLI model discovery across Claude Code, Antigravity (`agy`), Codex, CodeBuddy, and `pi` (with `/api/providers/catalog?refresh=1`) across Web, iOS, and Android.
- **Multi-platform approval, Shift routing, vault & CI fixes**: aligned signoff and delivery card option rendering with `answer`/`deny` submission on Web, iOS, and Android; kept successful Shift runs in routine sessions while surfacing only failures and alerts into Main Assistant cards; normalized integer-millisecond vault `mtime` timestamps with float-compatible mobile decoding; fixed unstaged diffstat path resolution and added active long-run watchdog alerts; and split GitHub Pages upload/deploy jobs on Node 24 Actions.

## [4.6.0] — 2026-12-04

- **Main assistant image & file attachments (Server, Android & iOS)**: added end-to-end attachment sealing (`uploadScope`) and directory forwarding across the main assistant, `dispatch_task`, and `follow_task`, plus multi-image and file upload support with previews, progress states, removal, and rendered attachments in Android and iOS main assistant cards.
- **Today scheduled tasks & report draft preview**: consolidated Shift scheduling into **Today**, unified active scheduled task sorting, restored report draft Markdown previews with Lark deep links, and fixed iOS `todayDraft` route handling.
- **Roles, Notes & Session workspace refinements**: redesigned Roles list, detail, and edit views with centered hairline panels and timeline pagination (**Load earlier**), unified the **Notes** paper editor with debounced auto-save status indicators, and streamlined session headers into a single row with mutually exclusive side drawers.
- **Runner storage compaction & sharing utilities**: added incremental snapshot bucketing, 2-hex payload sharding, and storage compaction in the Runner, along with sandboxed HTML share publishing, daily Git hygiene reminders, and Longbridge portfolio holding parsing fixes.

## [4.5.0] — 2026-12-03

- **macOS desktop updater & About/Updates UI**: added built-in desktop update checks, an **About & Updates** settings section, DMG SHA-256 verification, and an automated Apple Silicon DMG release workflow.
- **Plugins Hub redesign**: rebuilt the **Plugins** view with directory navigation, hairline rows, and an inspector drawer, and retired legacy built-in source entries.
- **Android readability & ask-card fixes**: fixed truncated conclusions, collapsible inline ask cards in conversations, long message wrapping, and horizontal scrolling for wide Markdown tables.
- **Approval isolation & multi-engine reliability**: scoped approval requests per run, tightened no-shell external MCP boundaries with main-assistant pending-approval fallback, kept unanswered ask cards intact on failed turns with image-reply hints, and pre-approved Ownward orchestration MCP tools for Codex no-shell sessions.
- **Role memory closure, Shift cleanup & security guards**: completed the role memory candidate review loop, added multi-scope memory candidate reminders, replaced built-in `daily-digest` with explicit `Shift` rule IDs, removed the retired coding pipeline, and added guards blocking cutover config backups from commits and public exports.

## [4.4.0] — 2026-12-02

- Onboarding opens the workbench as soon as your import choices are saved. Follow project owners and session history as they appear in the sidebar.
- Open **Observe** beside **Status** and **Project** to read local CLI sessions. Project roles also list matching conversations and can take them over.
- On Apple Silicon, install the macOS app from the DMG. The app starts the local services and opens onboarding in its own window.
- Web, iOS and Android keep a conversation’s model choice separate from the sidebar default. The Web contact picker opens in the center, and Android aligns the bottom input bar.
- Plugins share one navigation entry. The portfolio view can be pinned and multiple tasks can run under the same role.

## [4.3.0] — 2026-12-02

### Main Assistant, Sidebar & Conversation UI

- **Unified main-assistant cards in sidebar & single-card focus view**: surfaced main-assistant matter cards (`as:<key>`) across **Status** and **Project** sidebar views with bidirectional read/archive sync, and added a dedicated single-card focus view (`item=as:<key>`) with breadcrumb back-navigation and a pinned follow-up composer.
- **State-tinted Shiba contour mark for main-assistant matters**: replaced the generic leading dot on Web sidebar matters originating from the main assistant with a monochrome Shiba head contour (`currentColor` across active pulse, unread result, needs-you, failed, and muted states) while preserving standard status dots for direct role sessions, external takeovers, delegated subtasks, and automated shifts.
- **Safe Markdown rendering & attachment badges for user prompts**: rendered user and dispatch prompts across the main assistant, session chat, conclusion view, and observe view through Ownward's HTML-escaped Markdown parser (supporting multi-level nested ordered/unordered lists and selection-to-Markdown sharing) and separated leading `📎×N` prefixes into a dedicated attachment chip.

### Shift Scheduler UI, Disabled Cards & Legacy Migration

- **Unified V4 `Shift` management & legacy migration**: connected the Web automation editor, role schedule overview, Today header bar, and `shift_*` MCP tools to V4 `Shift`, and added `scripts/migrate-legacy-shifts.ts` to import historical role automations cleanly.
- **Structured disabled-schedule cards & human-readable cron labels**: redesigned **Disabled schedules** in **Today → Schedules** into a collapsible card with item counts, role chips, localized human-readable schedule descriptions alongside raw cron/timezone metadata, and inline **Enable** and **Edit** actions.

### macOS Companion, Android Updates & Runtime Performance

- **Built-in Shiba desktop companion (`Ownward.app`)**: integrated an optional GPU-composited floating Shiba desktop pet, menu-bar status item, and quick workbench popover into the native macOS shell (`clients/macos/build.sh`).
- **Dual-source Android update resolution & Pages auto-sync**: Android **Check for updates** now queries public GitHub Pages `android.json` and daemon `/api/app/android` concurrently, chooses the higher `versionCode`, falls back from direct GitHub Release asset downloads to authenticated `/app/ownward.apk` with SHA-256 verification when versions match, and refreshes Pages metadata automatically when `android-release` finishes.
- **Faster session switching, full `agy` history & staging train**: cached Runner snapshots during index sweeps, deduplicated role-session projections, raised long-message projection caps with full Antigravity (`agy`) history readback, and restored multi-branch `own stage --ship` verification and promotion.

## [4.2.1] — 2026-12-01

### Runner, Session Index & Multi-Engine Performance

- **Hot-path scan elimination & ordered terminal reporting**: removed full-table Runner journal and session-index scans on hot request paths and switched task completion reporting to ordered event-driven wake-ups while waiting for in-flight ledger sweeps.
- **Streaming deltas, usage accounting & Antigravity (`agy`) lifecycle**: fixed real-time streaming deltas and zeroed `assistant`-frame usage on compatible Claude gateways, unified tri-engine usage aggregation, and added synchronous `providers.agy.mcpServers` preloading, `idleTtlMs` idle ACP process recycling, and rate-limited auto-`/compact` (exempting maintenance `/compact` turns from mutating task exit state or triggering harvest/flight records).

### Main Assistant Card Wall & Sidebar Refinements

- **Unified card archival & persistent Bento home**: unified matter-card completion archival and automatic read state across Web, iOS, and Android, removed the legacy **New conversation** header action on Web so **New card** is the single creation entry and historical `/new` dividers never blank out the Bento card wall, and cleared stale back-breadcrumbs when returning to the main assistant home.
- **Consistent collapsible sidebar groups & quieter batch read**: unified all four **Status** sidebar groups (**Needs you**, **Active**, **Done · Earlier**, and **Automated**) under consistent collapsible stroke-chevron headers, tightened desktop shell grid height containment so long active lists scroll cleanly without bottom clipping, and softened **Mark all read** into a hover-revealed text action.

## [4.2.0] — 2026-12-01

### Main Assistant Desk & Bento Card Wall

- **Card-first main assistant across Web, iOS, and Android**: replaced the permanent bottom chat bar on the main assistant home with a Shiba shopkeeper desk header (avatar badge, clickable live status pills for waiting / running / unread results, and an inverted-ink **New card** trigger), a first-grid inline new-card composer, a 2-column equal-height Bento card wall on desktop (single column on mobile) prioritizing waiting and active matters with collapsible **Settled** threads, and in-card inline follow-up composers.
- **Brand bar alignment**: switched the desktop BrandBar and SlimRail mark from the legacy chevron emblem to the Shiba shopkeeper icon and upgraded `AskUserCard` submit actions to primary accent styling.

### One-Click Mark-Read for Concluded Matters

- **Sidebar & mobile list quick close**: added a one-click circular checkmark action on unread concluded items in the desktop left sidebar (hover-revealed on desktop, visible on touch, plus a **Mark all read** batch action when two or more unread results exist) and trailing quick-close buttons on iOS and Android work lists.
- **Pinned matter-header mark-read**: added a persistent **Mark as read** action beside the top-right menu / info button on Web, iOS, and Android matter detail views so long reports can be closed without scrolling back to the top.

## [4.1.2] — 2026-11-30

### Android Launcher Icon Fix

- **3D Shiba adaptive icon & OEM launcher cache invalidation**: replaced the simplified vector foreground on Android with the full 3D Shiba shopkeeper adaptive foreground + multi-density raster mipmaps, renamed the launcher resource (`@mipmap/ic_launcher_baki` with explicit `roundIcon` and `MainActivity` icon override) so OEM Android launchers immediately invalidate cached home-screen icons on in-place APK upgrades, and ensured GitHub Pages `android.json` syncs after APK publication.

## [4.1.1] — 2026-11-30

### Brand & Four-Platform App Icon

- **Shiba shopkeeper app icon**: replaced the legacy chevron emblem with the new Shiba shopkeeper steward icon across Web/PWA (`icon.svg` and inline favicon), macOS (`Ownward.app` `.icns`), iOS (`AppIcon.appiconset`), and Android adaptive + Android 13+ monochrome launcher icons.

### Workbench Sidebar

- **Streamlined Status / Project sidebar grouping**: focused left-sidebar matter grouping on **Status** and **Project** (`⌘G` two-way toggle, with automatic fallback from cached `role` preference) while keeping the Roles page anchored on direct role conversation access.

## [4.1.0] — 2026-11-30

### Onboarding & Historical Session Importer

- **CLI setup wizard & multi-depth session importer**: added a guided onboarding flow accessible from the welcome card, Roles page, and **Settings → General**. Probes local CLI engines (`claude`, `codex`, `agy`) with one-click primary selection or installation, scans Git-backed past sessions across `~/.claude`, `~/.codex`, and `~/.gemini/antigravity-cli`, and imports discovered repositories into project roles at three selectable depths (**Roles & index only**, **Distill core memory**, or **Full work-log archive**).

### Main Assistant & Multi-Matter Continuation

- **One matter per card & inline follow-ups**: grouped main-assistant conversations by matter across Web, iOS, Android, and Feishu DM instead of splitting every follow-up into a separate card. Cards now include a **Follow up** action that mounts a `Continuing: …` context bar above the composer (preserving image attachments, slash commands, and per-card drafts), automatically merge `ask_user` answers, role-picker choices, `follow_task` dispatches, and semantic `thread_id` continuations into the root card, and auto-collapse earlier settled turns while keeping errors and pending states visible.

### Workbench Sidebar & Antigravity (`agy`) Fixes

- **In-place two-level sidebar grouping**: replaced the full-screen matter library jump with an in-place two-level collapsible matter tree in the left sidebar, supporting instant grouping switches (**Status / Project / Role** via `⌘G`), inline **Load earlier** expansion, and dedicated collapsible sections for automated shifts.
- **Preserve preceding plan text on `ask_question` & session question cards**: fixed Antigravity (`agy acp`) sessions so plan or context text emitted before a built-in `ask_question` tool call is preserved rather than overwritten, and unified interactive question card rendering across session chat, observe view, and mobile feeds.

## [4.0.1] — 2026-11-29

### Permissions & Approval UX

- **Full-access by default, opt-in approvals**: `config.default.json` now defaults `architecture.allowFullAccess` to `true`; new tasks, main-assistant sessions, delegations, and adopted sessions run in `full-access` unless you explicitly opt into `safe` (`dispatch.defaults.permission: "safe"`) or restrict an individual session. The four human sign-off gates (`evolve`, `routine`, `memory`, and `staged outbound`) and untrusted extension capability bounds remain enforced.
- **In-place per-session approval switching**: clicking the approval chip in the composer bar or the Task drawer switches that session's approval mode (`Full access` / `Policy auto` / `Ask for everything`) in place via `POST /api/dev/approval-mode` instead of navigating away to Settings.
- **Clearer Settings → Approvals & dock popover**: surfaced the global **Default permission for new sessions** switch at the top of **Settings → Approvals**, aligned dispatch form labels, and fixed clipping of the `More ▾` menu in the approval request dock.

### Main Assistant, Antigravity (agy) & Workbench UI

- **Antigravity MCP tool approval & assistant dock**: recognized Antigravity's `mcp_ownward_*` tool naming for automatic Ownward MCP tool approval and wired pending main-assistant decisions into the main assistant's inline request dock.
- **Solid theme palettes & streamlined engine menu**: replaced legacy V1 skins with 6 curated light/dark solid palettes (**Paper / Slate / Sage / Graphite / Midnight / Obsidian**) plus **System** auto light/dark switching, and simplified the sidebar and composer engine pickers with readable model names and instant apply.
- **Docs & digest fixes**: refreshed V4 README quick-start and workbench screenshots with a prominent `1.x` breaking notice, and made previous-day digest bucket lookup timezone-independent.

## [4.0.0] — 2026-11-29

Ownward V4 is a clean-architecture release focused on multi-engine agility, lightweight orchestration, and zero-ceremony extensibility. V3 is archived at the `v3-final` tag.

### Architecture & Active Engine Routing

- **Identity vs. session decoupling**: the main assistant and roles are durable identities (prompts, directory grants, and Markdown memory in your vault) rather than immortal single-engine context windows. The main assistant runs as a rolling session that inherits your active engine, while `role-main`, legacy `/next` & `/verticals` shims, and full-repo release snapshot sagas (`src/release/`) have been removed.
- **Active Engine First & single-CLI out-of-the-box support**: engine resolution follows explicit per-dispatch overrides → the live top-bar Active Engine profile (`config.json` atomic hot-reload) → role preferences → automatic CLI probing (`agy`, `claude`, `codex`, `codebuddy`). Machines with only a single installed CLI (for example `agy` or `codex` without `claude`) work out of the box across the main assistant, task dispatch, and background JSON helpers.
- **Unified tri-engine MCP injection**: Ownward's internal tools (`dispatch_task`, `consult_role`, `ask_user`, Topic/Line orchestration, `Shift` scheduling, and plugin tools) are injected uniformly across Claude Code (`--mcp-config`), Antigravity (`agy` ACP `mcpServers`), and Codex (`-c mcp_servers`).

### Orchestration, Shift Scheduling & Plugins

- **Topic × Master orchestration & dual-engine debate**: complex multi-step initiatives can run in dedicated Topic sessions with structured Lines (`dispatchId`, worker session tracking, automatic parent wake-up via `<ownward-dispatch-result>`, read-only Watcher verification against acceptance criteria, and bounded in-place rework) plus inline dual-engine plan debate cards (`debate_plan`).
- **Unified `Shift` scheduler**: standard `at`, drift-free `every`, and 5-field `cron` (`croner` + IANA timezone) schedules stored in `data/shifts.json`, supporting `isolated` or `persistent` sessions, `silent` / `announce` / `main` delivery, laptop-sleep catch-up, automatic pause after repeated failures, MCP tools (`shift_*`), and a calendar/list UI.
- **Zero-IPC file-convention plugins (`~/.ownward/plugins/<id>/`)**: replaces out-of-process V3 Vertical hosts with lightweight directory plugins (`plugin.json` + optional `index.ts` + `SKILL.md`) that can register MCP tools, `/api/plugins/<id>/*` HTTP routes, Lark message prefix handlers, role skills, and Shift hooks, managed directly from **Settings → Skills**. Ships with a neutral reference plugin in `examples/plugins/oncall-triage`.

### Clients, Internationalization & Developer Experience

- **Out-of-the-box language & timezone defaults**: `config.default.json` now defaults to `lang: "auto"` (follows browser language) and `timezone: "auto"` (resolves the machine's local IANA timezone at runtime and during `install.sh` bootstrap), and the main assistant replies in the same language as the user's message.
- **Unified `clients/` layout & 4-tab mobile apps**: optional native clients live under `clients/macos`, `clients/ios`, and `clients/android`. iOS and Android adopt the V4 4-tab navigation (**Chat / Work / Today / More**) with top-bar/sheet engine switching, Topic cards, wider responsive conversation columns on Web, and strict remembered-permission limits on every-time approvals.

## [1.10.1] — 2026-11-18

- Automation settings now expose one role-owned schedule editor. The duplicate document Routine forms for daily, weekly and monthly reports have been removed; saved rules, historical drafts and human review remain intact.

## [1.10.0] — 2026-11-18

- Roles can collaborate through ordinary tasks with durable parent/child tracking, bounded context, and reports delivered to the original conversation. Non-repository roles get isolated persistent workspaces; web and mobile show the same task tree.
- Role automations support weekly, interval, single-run and exact calendar schedules. Each occurrence reserves its original command before dispatch, never silently replays an uncertain run, and displays runtime outcome separately from the model's business report. A read-only tool supplies verified execution identity; manual trials stay isolated.
- Role main conversations can mark memory candidates per completed turn. Immutable receipts prevent duplicate issuance; formal memory promotion still requires a person.
- Offline external-bot review bundles and Anthropic-compatible gateway start/resume canaries support migration through Claude Code harness. GitHub polling and heartbeat can be restricted to named repositories.
- Paired release installation supports explicit cold recovery only when both old services are disabled and unloaded. Durable ownership checks protect active or externally replaced services during rollback.

### Mobile 1.9.0-alpha.20261107 — 2026-11-07 (package version 1.9.0)

- iOS and Android catch up with the web assistant: an `ask_user` card renders as a tappable card (one card, up to four questions, recommended options pre-selected, one Submit; answering by typing still works), each question shows a "consulted roles" card (who was asked, running / answered / timed out / late answer, expandable answers) with an "asking …" line above the input, and a "simple mode" chip when the assistant falls back to one-shot dispatch.
- Assistant replies and returned conclusions render as markdown and can be long-pressed to select text on both platforms.
- Android: at 200% font size the assistant header no longer grows into a large blurred blank area; the filter row scrolls horizontally.
- Build 202611072: tap any image (task and session screenshots, attachments, AI chat images, unsent attachment previews) to open a full-screen viewer — pinch to zoom up to 5×, double-tap to zoom, pan, swipe between images, swipe down to close, and share (save to Photos from the share sheet on iOS).

### Feishu DM → main assistant — 2026-11-05

- With `assistant.lark.enabled`, a text message you send to the bot in a private chat goes to the main assistant (`prompts/assistant.md`), and every reply comes back to that chat quoting your original message (a failed quote is only logged, not re-sent unquoted, so a timeout cannot produce two copies): a plain line for answers and failures, a card with "Open task" when work is dispatched or followed up, a role-picker card with buttons when the assistant is unsure who should take it (the buttons use the same entry as the web picker), and the task's conclusion as full markdown text when it comes back (up to 6000 characters, with a sign-off line naming the role and linking the task) so it can be forwarded as-is. Only your own private messages are relayed; "排查 …" / "纠正 …" still go to the support assistant when it is on, non-text messages get a short "text only" reply, and relayed messages are no longer triaged or counted as unread. The staging overlay switches it off. (`src/lark-assistant.ts`)

### V3 — 2026-11-04 (package version unchanged: 1.8.1)

V3 is a refactor of how Ownward decides, projects and shows things: approvals, the work list, your decisions and the coding pipeline each have one place where they are decided and one shape every client reads. V2 is frozen at the local git tag `v2-final` (`fcf099e`, the last V2 production commit); V3 does not keep compatibility with it. To run V2 again, check out `v2-final` in the production checkout and run `bash install.sh`, after backing up `data/` and the vault. The architecture is described in `docs/architecture-v3.md`; the file-by-file map and a "where is X" index are in `SELF.md`.

#### Approvals

- Every approval is one Decision with a policy verdict and the reason it asks you (`src/kernel/approval/`). What the session mode, the policy or a remembered rule can answer is answered on the spot and never shown to you.
- There is one way for a person to answer: `POST /api/decisions/:id`. The old `POST /api/dev/decision` and Feishu card buttons forward to it. An approval answered elsewhere returns 409 and every client shows "handled elsewhere" instead of an error.
- `GET /api/decisions` (filter by state and task, `limit`) and the SSE `decision` event carry each Decision with `rememberLimit`, so clients know which "remember" choices are allowed without asking the session.
- Remembered rules record which piece of work they were approved in; Settings → Approvals lists them and can export and clear old rules in one step (`POST /api/approvals/revoke-many`, backed up first). High-risk commands can only be remembered for the current task.

#### One thing at a time (work items)

- The server builds the work list (`GET /api/work/items`, SSE `work`): which column a task, thread, question or pull request belongs in, its title, a short headline, and families of repeated requests. Web, iOS, Android and Feishu cards read the same list instead of computing their own.
- `GET /api/work/items?since=` returns only what changed; the SSE frame carries `since` so clients can merge.
- `GET /api/work/items/:id` gives one item's conclusion, the output of each pipeline stage and its timeline. `POST /api/work/items/:id/note` adds a remark for the agent.
- Your decisions about a piece of work reach its agent: when you restart a pipeline stage, mark work as shipped, pick an option on a decision card or give a reason for denying an approval, Ownward records it and puts it at the top of the agent's next turn as "【用户的决定】" (`src/kernel/approval/notices.ts`). It is sent once; if the send is rejected it is kept for the next turn.

#### New web frontend

- The workbench at `/` is a new frontend in `web/` (Preact and signals, bundled by Bun into `web/dist`; the installer builds it). Its design rules live in `web/DESIGN.md`.
- Work page: a list grouped by status or project with a peek view, the main area as a header card plus the conversation, a request dock above the composer that replaces approval cards in the conversation, and a side panel with Process, Changes, Task and Checks pages.
- Today page rebuilt as a view of the day: what needs you, drafts waiting for review, assistant observations, schedule, projects and what was closed today.
- Sources (Feishu, mail, notification feed), Notes, Roles, Pull requests, plan review (Vet), share images, the ⌘K palette, Settings (run, approvals, engines, connectors, Routines, Skills, interface, extensions, worktrees) and extension pages are all in the new frontend. Settings → Skills → Operation log can now review and run a recovery plan for a committed Skill transaction.
- Keyboard shortcuts (press `?`), focus handling for dialogs, and the interface language from `config.lang` (`zh`, `en` or `auto`).
- Old addresses such as `/?tab=tasks&session=<id>` from Feishu cards and bookmarks are translated to the new routes. `/next/` redirects to `/` for one more version.

#### Mobile

- iOS and Android answer approvals through Decisions, with a capsule bar for quick approvals; they have a Work tab that reads the server's work list, a one-thing page (conclusion, conversation, process), ＋ New, the main assistant and `ownward://` deep links. Feishu cards can show an "Open in app" button (`notify.appLinks`).
- Both apps settle on three tabs: Work, Today and Chat. Today replaces the inbox; the sidebar has New, Roles, Sources, Extensions and Settings.
- English interface text with a language switch in Settings, plus Dynamic Type, VoiceOver and reduced motion on iOS and large text and TalkBack on Android.
- Pure logic shared with the web (approval cards, work list, assistant, contacts, today, sources, conversation folding, deep links) is tested against the same expected-value tables on all three clients.

#### Pipelines

- The coding pipeline's route is a script, `prompts/pipelines/coding.js`: it lists the stages and decides the next step with `run`, `stop`, `answered` and `ship`. The engine replays the script on every sweep, so editing the file changes the route from the next turn; a broken script stops the pipeline with the file and error instead of guessing.

#### Contract

- `src/contract/` holds the request, response and SSE types shared by web, mobile and Feishu cards. `verify.sh` step 7 starts an isolated daemon and compares every read-only route with `test/contract/*.shape.json` and the payload samples in `test/contract/payloads/`, which the iOS and Android decoding tests also read. Regenerate them with `bun scripts/contract-snapshot.ts --update --payload` when a response changes on purpose.
- `/api/state` reports `version`, `build`, `timezone`, `lang` and whether the instance is the staging one.

#### Removed

- The V2 static workbench (`web/*.js`), the `/legacy/` route and its banner. Files it alone served, such as `/tasks.js`, now return 404.
- The old approval cards and inbox approvals on iOS and Android, and the Agent tab.
- Tests that only covered the old web code; their expected-value tables live on in the web, iOS and Android columns.

#### Known limitations

- The iOS app has not been verified on a simulator for this release; the shared logic tables can be run on macOS through a temporary Swift package, as described in `SELF.md`.
- Neither app fetches in the background or posts local notifications; notifications arrive only through Feishu cards with deep links.
- Against an older daemon without `/api/decisions`, the phones cannot show approvals.
- The Codex provider's interrupt test fails now and then.
- Text sent by the server (summaries, reasons, error messages) is not translated in the English interface.

### V2 — workbench redesign (2026-10-29)

This is the start of Ownward V2, a redesign of the workbench. V1 is frozen at the git tag `v1-final` and is no longer maintained; V2 does not keep compatibility with it. To run V1 again, check out `v1-final` in the production checkout and run `bash install.sh`.

#### Changed

- The web workbench has a new desktop layout. On screens 1024 px and wider, the top navigation becomes a vertical bar on the left with icons and short labels, and the Tasks tab comes first. Recent sessions are listed like a chat app: an avatar in the role's color, the session title, who is working on it and the last line, with a warm badge when something waits for your approval and a pulsing dot while the agent works. The list is ordered by latest activity only; pinned sessions keep their place and carry a small pin mark.
- A session now shows only inputs and outputs: what you said, the agent's answer at the end of each turn, screenshots, real errors and the cards that need you. Thinking, tool calls, interim narration, system messages, the plan, and the session readouts and actions move to a drawer on the right with Process and Task tabs (⌘J toggles it). Each finished turn leaves a one-line entry with the number of thinking steps, tool steps, time taken and failures; a running turn shows a status line with the current step instead. Failure counts are always visible on the entry, the status line and the drawer tab. The Process tab shows one turn at a time, in order from top to bottom: the turn whose entry you clicked, or the latest turn if you opened the drawer another way. Closing the drawer returns it to the latest turn.
- The built-in light and dark skins are now Paper (warm paper and ink) and Graphite (neutral dark gray). The skin ids are unchanged, so anyone using the native skins gets the new colors automatically. A single warm color is reserved for things that need you.
- Deep links: `/?tab=tasks&session=<task id>&drawer=process|task` opens a session, optionally with the drawer.
- Approval cards offer five choices: allow once, this task, for 2 hours, always allow, and deny. "For 2 hours" allows the same kind of action in every session and expires on its own; the System page lists remembered rules with their scope and remaining time.
- The context usage and subscription quota are back in the composer bar.
- When the last turn of a session finished and changed files, a report card under the answer lists the changed files with buttons to view all changes or commit and open a pull request. Each turn's process entry also says how many files it changed.
- The session list has a third view, By role, that groups sessions by the role that handled them. A role's page lists its recent sessions.
- A main assistant, Ownward, sits at the top of the session list. Tell it what needs doing and it hands the work to the right role: it dispatches a new task, or adds your message to that role's existing session, and only asks you to pick a role when it can't tell who should take it. It doesn't do the work itself. Each dispatched task shows up as a card with its live status, and when its first turn finishes, the conclusion comes back to this conversation with a link to the full session. Anything you discuss afterwards in that session stays there. The routing rules are in `prompts/assistant.md`.
- On wide screens the row of open session tabs above a session is no longer shown; the chat-style session list on the left is the switcher. Narrow screens keep the tabs.
- The report card now shows whether the turn's tests and checks passed, and the state of the repository: uncommitted files, unpushed commits, a branch that was never pushed, and the pull request (draft, open, merged or closed). Ownward reads results from the command's exit status, not from its output text, and only counts commands that actually run a test, so reading `verify.sh` or a commit message that mentions `bun test` doesn't count. When the exit status can't be trusted, the card says the result is unknown: for example, the command was piped into another command without `pipefail`, was followed by `||` or `;`, timed out, or was sent to the background. A failing full run and a later passing run of a single file are listed separately. If Ownward doesn't recognize any test or check in that turn, the card says so.
- A repository with several unrelated domains can now have a separate domain role for each one you actually work on. Create a domain role whose directory is the repository. Tasks sent to that repository are matched against those roles by description and go to the repository's Owner when they don't belong to one, when the match is unsure, or when the model hasn't answered, and the dispatch result says so in the last two cases. These tasks start from the latest origin default branch instead of the checkout's current branch, and you're told when the latest couldn't be fetched. Repositories with no such role behave as before.
- In the By role view, clicking a role opens its timeline: the role's six most recent tasks in one conversation, oldest first, each showing only your input and the final answer, with a divider per task that opens the full session. The composer continues the task in progress (running, or active in the last two hours) and otherwise starts a new task for that role. If more than one task is in progress, you choose which one to send to. A role's page links to the same timeline.
- Pilot, off by default: a role can have a main session (`roles.mainSession` in `config.json`). In the By role view, clicking the role opens one long-running conversation with it. It answers simple questions itself, and when code needs to change it starts a task or continues one of its existing tasks. A task's conclusion appears directly in the main session without being rephrased by the model, and the main session learns it the next time you speak. Main sessions run on Claude only.

#### Fixed

- Saving a monthly draft no longer fails with "no draft" on the last day of a month when the machine's time zone differs from the configured one.
- Command timeouts now hold when a child process keeps the output open. A `git fetch` to an unreachable host could block for over a minute past its timeout.

## [1.8.1] - 2026-10-17

### Fixed

- Extension pages opened from the Android app's sidebar now fill the screen. The page view was attached with a content-sized height, which made the Android WebView report a viewport height of zero, so pages sized with viewport units (`100vh`, `100dvh`) collapsed: a bottom tab bar ended up under the top bar and the content area was empty.

## [1.8.0] - 2026-10-17

### Added

- The iOS and Android apps have an Extensions section in the sidebar. It lists the pages that installed Verticals declare in their manifest `navigation`, marks a Vertical that is running degraded, and opens the page inside the app. The page signs in with the token the app already uses: the app sets the same session cookie a browser gets after entering the token, so the token never appears in a URL and the server's authentication is unchanged. Pages can only navigate within your Ownward server; other links open in the system browser. A page that cannot load, is not signed in or is rate limited shows a native message with a Retry button. `docs/remote-access.md` describes how this works.

## [1.7.0] - 2026-10-17

### Added

- Verticals can notify you and publish events (ADR 0003). `ctx.notify.send()` goes through the same notification policy as Ownward's own notifications, including quiet hours, focus suppression and cooldowns. The source and key are always prefixed with the Vertical's id, links must be http(s) or point to the Vertical's own pages, urgent delivery needs a local grant, and each Vertical is rate limited. `ctx.events.publish()` feeds the event queue, where triage decides how each event is graded; a batch is validated as a whole, deduplicated across restarts and rate limited. Both capabilities are also available to external Vertical hosts. `KERNEL_API_VERSION` is unchanged.
- Staged Actions (off by default, `staging.enabled`). Once an action has been open for a while (10 minutes by default), Ownward prepares a reply draft for Lark and Gmail threads, or a review brief for GitHub pull requests, and shows it in the action's draft panel. The draft is dropped if the action is handled or its input changes in the meantime, a daily budget caps the model calls, and nothing is ever sent until you click.
- The Today page has an assistant shelf for heartbeat observations that don't need a notification: suggestions, risks and recurring patterns, each with the evidence behind it. You can dismiss an observation or adopt it, which dispatches a task or opens an action. Observations expire after 72 hours, and adopting one that refers to an action already in the queue points to that action instead of opening a duplicate. Action cards that look like a failure get a one-click Investigate button that dispatches a root-cause task.
- The Today page shows your active roles in an avatar strip with their current state (on duty, working, needs attention), worked out from running tasks, open actions, uncommitted changes and how recent the project log is. A weekly Active Goals panel lists the open items for the current week in `memory/goals.md` and lets you tick them off.
- Routines can be closed without a draft: skip a routine from its card, mark it as already filled in by hand, or skip every overdue routine at once.
- Support investigations (off by default, `support.enabled`). Send the bot a direct message that starts with the trigger word (`排查` by default), and Ownward routes the report to one of the roles you listed in `support.roles`, runs a one-off read-only investigation as that role in a sandbox (only the commands in `support.allowedCommands` may run, and the credential files in `support.denyRead` can't be read), and sends the conclusion card to you alone. Your verdict is written back to the role's project log, and a correction becomes a project memory candidate.
- Session share images. Select messages in a session, or highlight just a passage, and Ownward draws them on your machine as a note-style image with an Ownward footer. You can edit the title, choose one of four styles and hide local paths and secrets (on by default), then copy, download or share the image.
- English is a first-class language. The README is now in English, with the Chinese version in `README.zh-CN.md`; the install scripts print English or Chinese according to the system language (`OWNWARD_LANG` overrides it); and the web dictionary covers the strings that were still missing.
- `own stage [--ref <branch>]` runs a pre-release next to production. It fast-forwards a separate dev checkout to the branch, runs the verification gate, and starts a dev instance on port 4519 from a copy of your configuration with event sources, notifications, background jobs and vault sync turned off. It then smoke-tests every workbench page in headless Chrome. `own stage promote` only accepts a commit that passed.

### Changed

- A Claude session dispatched with per-approval permissions can be switched to "allow all" while it runs. The session header has an approval-mode toggle and approval cards have an "Allow all" button; tool approvals already pending in the current turn are granted and audited, while questions still wait for your answer. The "Always" option now says which kind of command it will remember.
- Actions can carry an expiry time, and project memory candidates record the date of the source they came from. The Roles page can filter candidates by source date and dismiss them in bulk; promotion is still one at a time.
- Work logs for long tasks are written from the task's conclusions and changes instead of the first part of its command log, and the flight record lists the final answer of every round instead of only the last one.

### Fixed

- Dispatching to a directory that is not a git repository runs the task in place instead of failing to create a worktree, and a repeated system notice in a session is shown once.
- A failed check for the Claude CLI's `--effort` support is no longer cached until the Runner restarts, and the check now waits up to 10 seconds instead of 2. Right after a CLI upgrade, sessions that set a reasoning effort used to be refused.
- Codex warnings about unrecognised `config.toml` settings are shown once as non-fatal warnings and no longer hide the real reason a round failed. Failure lines include the exit code.
- The sender of a Lark message is no longer lost when the event is normalised more than once.
- The scope hint on the "Always" approval button is fully translated in the English interface.

## [1.6.0] - 2026-10-15

### Added

- Roles are generated and maintained automatically. Dispatching a task into a git repository gives that repository a project owner role on first use, and the task goes to it with the project's memory attached to the first message: README, decisions, operations notes and the recent work log. An owner you archive is not recreated.
- When a task spans several projects and no role covers all of them, the dispatch dialog and the Roles page offer to create a cross-project role that reads the memory of every project involved. The Roles page also suggests such roles from recent work that touched several projects.
- Domain roles cover work that has no repository, such as operations or device maintenance done from a workspace root. When a task is dispatched from a directory that is not a git repository, its description is matched against the domain roles: a role is attached only when the match is confident, otherwise the dialog lists the likely candidates and asks you to pick one. Work done in such directories is filed under the matched domain role when it is harvested.
- A role can record former project names, so the notes of a renamed project are read as history next to the current memory.
- The iOS and Android apps support roles. The dispatch form shows which role will take the task and offers cross-project roles and domain-role candidates, and a Roles screen lists project owners, domain roles, cross-project roles and suggestions.
- Decisions that the daily digest extracts for a specific project are filed as that project's memory candidates and reviewed on the Roles page. Promotion is still manual.

### Changed

- `llm.roleMatchModel` (default `haiku`) chooses the model for domain-role matching. Matches are cached per description, concurrent requests for the same description share one call, and both the dispatch preview and the dispatch itself stop waiting for the model after a few seconds.

### Fixed

- Claude sessions no longer report a missing result when the main thread stays silent during a background report, and session notices are translated in the English interface.
- The mobile dispatch form no longer shows a stale error or applies a stale role preview after the directory or description changes.

## [1.5.0] - 2026-10-10

### Added

- Sessions can be forked. A fork opens a new session that carries the full context of the original, and the original stays usable, so you can try a different direction without losing the thread you were on.
- The web workbench has an English interface, switchable in Settings. Generated task titles follow the selected language: with English selected, new tasks get English titles even when the task itself is written in Chinese. Existing titles are left as they are.
- The notes page remembers where you were, saves as you type, and can search and jump between notes.

### Changed

- Long session histories load in pages. The web page and the iOS and Android apps fetch only the most recent part of a session (`/api/dev/messages?tail=N`) and load earlier messages on demand, and the web page renders only the latest 200 items and builds collapsed tool groups lazily. Very long sessions used to exhaust the browser tab's memory and crash it.
- Task detail polling dropped from every 2.5 seconds to every 10 seconds and stops for finished tasks.
- The "default" model in the dispatch dialog follows the CLI's own configuration instead of a hard-coded model.

### Fixed

- Background subagents started by Claude are no longer killed when the turn ends; their reports land in the same run, and a background task that finishes in the turn that started it is no longer labelled as left over from a previous turn.
- Provider errors show their details instead of a bare `provider_input_invalid`.
- The release canary uses a copy of the credentials without the refresh token, so installing a release no longer signs you out of the CLI.

## [1.4.0] - 2026-09-20

### Added

- Notifications are graded by whether they need you to act. Only the ones that do reach Lark, and they arrive as a card that states what happened, the context behind it (project, reason, exit code) and a button that opens the right page. Everything else stays in the feed and the desktop banner. Previously every task that finished was pushed to Lark, so the pushes that mattered were buried.
- Notifications are suppressed while the workbench window is focused and you are actually working in it, because the feed in front of you already shows them. The window reports its focus every 30 seconds and stops reporting once it loses focus or sits idle, so the Lark fallback still fires when you walk away.
- Repeated notifications about the same thing are collapsed for 30 minutes. A relayed session reaps a run at the end of every turn, which used to announce "task finished" each time.
- Time-critical notifications (meeting reminders, stop-loss alerts) are exempt from quiet hours, and manually triggered test notifications bypass every suppression rule and report honestly whether a channel accepted them.
- Isolated worktrees for coding tasks are cleaned up by whether deleting them would lose anything, and the daemon reclaims the landed ones daily. Deleting a worktree collapses its group in the workbench and archives the tasks inside it.
- Routine drafts (daily and weekly reports) first read back what you previously wrote by hand in the target document, so a draft reconciles against last period's plan instead of restating the raw work log.

### Fixed

- A vault sync that cannot reach its Git remote is no longer reported as a conflict with another machine. Transport failures (SSH, DNS, proxy drops, timeouts) retry silently; only a real rebase conflict raises a notification, and it names the repository and the exact steps to resolve it.
- Meeting reminders reach Lark. They were tagged with the `lark` source, which the "do not echo Lark events back to Lark" rule skipped, so the one notification type with a join button never arrived.
- Bare URLs in session and chat bubbles are clickable. Only `[text](url)` markdown links were rendered, so a pasted link had to be copied by hand.
- Session history projection is no longer truncated at 200 messages or 128K, so a relayed session keeps its full history.

## [1.3.0] - 2026-09-17

### Added

- Task and session composers accept arbitrary file attachments, not just images. Files are stored on the server and their absolute paths are appended to the message, and the directory holding them is granted to the agent so it can read them with its own tools. Images keep travelling inline as before.
- The Today page has a multi-select mode that completes, dismisses, or snoozes many action items at once, so a queue of items that need no individual judgement can be cleared in one pass.
- Recent sessions can be archived from the list. Archiving hides a session without touching anything on disk, and a session that sees new activity afterwards returns to the list on its own. Archived sessions remain fully searchable.
- CodeBuddy can serve as the decision engine and as the failover engine, alongside Claude and Codex.
- Two built-in "Ink" appearance skins (dark and light).

### Fixed

- Approvals raised by CodeBuddy sessions can now be answered. The CLI has no `--permission-prompt-tool` flag, which had been read as "no approval bridge"; the bridge is actually the stream-json control channel, which CodeBuddy speaks. Previously the approval card appeared but could not be answered, and the turn hung until the Runner restarted.
- Engines disabled through `providers.<id>.enabled` no longer appear in the dispatch dialog, where selecting one could only fail.

## [1.2.8] - 2026-09-17

### Fixed

- Image attachments in the task composer and the dispatch dialog are now type-checked, HEIC-converted, and downscaled locally before upload, so a phone screenshot no longer fails after the upload with an attachment size error. Pasting several images at once no longer drops all but one.
- Incoming image attachments are validated server-side on the session paths as well (type allowlist, magic-byte sniffing, canonical base64, per-image and per-message size caps), matching what the AI chat path already enforced.
- Releasing and re-acquiring session input control is reflected in the session state immediately, so the "take over input" button reappears after a release instead of leaving the session unreachable.

## [1.2.7] - 2026-09-15

### Fixed

- Runner approval rules now resolve handoff sessions to their owning task and trigger the approval sweep immediately, so “always approve” works reliably without waiting for the periodic sweep.

## [1.2.6] - 2026-09-15

### Fixed

- Routine draft editor on Android keeps its Close / Save / Save and write actions above the text, so they stay reachable on devices where the full-screen dialog pushed the bottom row off screen.
- Image attachments on user messages are right-aligned with the user bubble on Android and iOS; agent images stay on the left.

## [1.2.5] - 2026-09-15

### Added

- Mobile settings now groups update status, source code, project homepage, version, and license details in one consistent About section.
- Android and iOS keep a visible update indicator after an update is deferred, and reuse the existing GitHub Pages update channel with daemon fallback.

### Fixed

- Mobile update metadata and download links now follow the public release channel consistently.

## [1.2.4] - 2026-09-15

### Fixed

- Recent session cards label each session with the engine that is currently running it. A session handed off to another engine is no longer shown with the engine it was originally dispatched to.

## [1.2.3] - 2026-09-14

### Fixed

- Runner approval rules remembered from the “always approve” action now apply to matching requests, preventing repeated approval prompts.
- Claude approval replies no longer wait for a nonexistent CLI acknowledgement, so accepted approvals complete promptly.

## [1.2.2] - 2026-09-14

### Added

- Codex models and their supported reasoning levels now come from the CLI's own official catalog (`~/.codex/models_cache.json`), so new models such as GPT-6-Astra appear without a code change; a built-in snapshot is only a fallback. Exposed to clients as `/api/providers/catalog`.
- Switching the model or reasoning depth within the same engine now happens in place: the native session is resumed with the new parameters instead of creating a handoff session with a truncated transcript. Mobile clients get this automatically through the existing handoff API.
- The session composer understands `/model <name>` and `/effort <level>` (Web) and shows Ownward's own slash commands for Codex sessions too.
- Claude Code and CodeBuddy reasoning levels, and the CodeBuddy model list, are parsed from each CLI's `--help`; Claude models also include the account's server-provided extra models from `~/.claude.json`. CodeBuddy gains its `minimal` level.
- Session lineage: the session state now lists every session in a handoff chain (and refs rotated by `/new`) with its native session ID and a ready-to-paste resume command per engine (`claude --resume`, `codex resume`, `codebuddy --resume`). Web shows it as a collapsible panel; Android and iOS show it in the session info sheet, and their headers now show engine · model · depth.

### Changed

- Chat replies start much sooner: Claude chats keep one resident `claude` process per conversation (the CLI cold start of roughly four seconds used to be paid on every message), and Codex chats resume their native thread with streamed increments instead of replaying history and returning one block at the end.
- The built-in Codex model lineup follows the official catalog of 2026-09-05: GPT-6-Astra and GPT-5.3-Codex-Spark added, GPT-5.4 removed.
- The built-in CodeBuddy model lineup follows `codebuddy --help` of 2026-09-05 (hy3-x, glm-5.3, kimi-k3-2, deepseek-v4-flash and more; retired ids removed).

### Fixed

- The dispatch dialog on the Web no longer keeps the previously chosen engine while resetting the model to the configured default, which produced impossible combinations such as Codex with `opus`.

## [1.2.1] - 2026-09-02

### Added

- iOS can now review routine drafts like Android: view, edit, save, save-and-write, retry, and stale-draft warnings.
- Skill tidy-up shows live progress and diagnostics instead of a single disabled button.
- Settings can enable or disable installed extensions, and the settings entry moved into the overflow menu with extension entries following their enabled state.

### Changed

- Quick notes moved to the Today page and state where they are written.
- The draft review dialog on the Web can be resized freely and no longer loses edits when closed.

### Fixed

- The dispatch dialog shows recent directories again as an always-visible chip row, and the configured default directory has `~` expanded before it reaches clients.
- Routine draft review on mobile browsers and Android keeps the editor above the on-screen keyboard.
- Skill tidy-up no longer times out by default, explains zero-suggestion results, and stops flagging managed multi-engine deployments as duplicates.
- The Skill approval gate compares writable roots only, so read-only roots refreshed by external tools no longer veto manual approvals.
- Skill suggestions use plain language, keep primary actions in a sticky top bar, and center their dialogs.
- Codex sessions are no longer reported busy between the final frame and cleanup, so queued messages are no longer silently dropped.
- Removed a stale scheduled sync whose timeouts caused cascading false failures.

## [1.2.0] - 2026-08-31

### Added

- Added model and reasoning-depth selection when dispatching tasks, with live session reconfiguration across Web, Android, and iOS.
- Added GPT-5.6 Sol as the default Codex model while keeping explicit model choices available.

### Changed

- Android and iOS now reopen the last selected Inbox, Agent, or Chat area after relaunch while preserving the first-launch Chat experience.

### Fixed

- Restored visible Codex conversation history for current rollout formats and large sessions, including returned tool images.
- Limited harvested Git evidence to commits attributed to the configured owner identity.
- Consolidated identical Skill deployments into one manageable entry and made multi-location adoption visibly actionable.

## [1.1.9] - 2026-08-31

### Fixed

- Fixed messages being silently swallowed when resuming a session that left a
  background task running. Claude Code replays the stale background-task
  notification as its own pseudo turn, whose result was mistaken for the
  turn's own; the session is now kept alive and the notification is surfaced in
  the conversation.

## [1.1.8] - 2026-08-30

### Added

- Settings can now control Dashboard listening scope and the default directory,
  provider, model, and permission used when dispatching a new task.

### Changed

- Updated the English and Chinese setup documentation to use the Settings page
  for everyday configuration, while keeping manual file editing as a fallback.

## [1.1.7] - 2026-08-30

### Fixed

- Restore owner write permission before recovering a read-only stale release
  lock on macOS runners.

## [1.1.6] - 2026-08-30

### Fixed

- Removed the public exporter's dependency on `rg`, so the fallback metadata
  parser works on a clean GitHub Actions macOS runner.

## [1.1.5] - 2026-08-30

### Changed

- README now includes English and Simplified Chinese sections with language
  links, so the public project overview is readable in both languages.

## [1.1.4] - 2026-08-30

### Fixed

- Added the missing release link for the `1.1.3` changelog entry.

## [1.1.3] - 2026-08-30

### Changed

- Added an English README so developers can discover Ownward's workflow,
  architecture boundaries, configuration, and remote-access setup.

## [1.1.2] - 2026-08-29

### Added

- Added a public extension and contribution contract for separating reusable
  Kernel capabilities from external Vertical and Connector implementations.

### Changed

- Clarified contribution boundaries, data handling, capability requests, and
  verification expectations for extensions.

## [1.1.1] - 2026-08-28

### Added

- Added a settings and skills control plane for reviewing configuration and extension changes before applying them.
- Improved the public release workflow so downstream clients can pin an Ownward version and commit together.

### Changed

- Improved settings navigation and system status presentation across the web workbench.
- Hardened extension, connector, session, and deployment recovery paths.

[1.1.8]: https://github.com/whtis/ownward/releases/tag/v1.1.8
[1.1.7]: https://github.com/whtis/ownward/releases/tag/v1.1.7
[1.1.6]: https://github.com/whtis/ownward/releases/tag/v1.1.6
[1.1.5]: https://github.com/whtis/ownward/releases/tag/v1.1.5
[1.1.4]: https://github.com/whtis/ownward/releases/tag/v1.1.4
[1.1.3]: https://github.com/whtis/ownward/releases/tag/v1.1.3
[1.1.2]: https://github.com/whtis/ownward/releases/tag/v1.1.2
[1.1.1]: https://github.com/whtis/ownward/releases/tag/v1.1.1
