# Ownward for iOS · V3 release notes (draft)

> For the Alpha build. Version and build numbers are filled in at release time per `docs/app-guidelines.md`
> (`X.Y.Z-alpha.YYYYMMDD` / `YYYYMMDDN`), so none are hard-coded here.

## What's new

- **Work is the new home screen.** One row per item, grouped into “Waiting for you / Running / Concluded”. Each row shows who's on it,
  how far it got, and the first line of the conclusion. Seen items fold away, and you can mark them all seen at once.
- **Three views per item.** Open an item to switch between Conclusion, Chat and Process. Conclusion gives an overview plus what each
  pipeline stage produced (plan, changes, self-test, review, ship). Process shows one round at a time, with error counts in red.
- **Approvals now use Decisions, with a “Waiting for you” capsule.** A bar at the top of every screen shows how many approvals are waiting.
  Low-risk ones the policy flags can be approved with one tap; risky ones only open the card. Each card says why you're being asked,
  “Remember” is capped by what the server allows (risky commands can only be remembered for the current task), and approvals handled
  elsewhere turn grey and say so.
- **+ New and the Assistant.** Tap + (top right) or “New” in the sidebar to send something to the Assistant (it decides which role takes it),
  to a specific role, to a plain chat, or to dispatch a task to a folder yourself. The Assistant page shows one block per request and links
  to the tasks it dispatched.
- **`ownward://` deep links.** “Open in app” on Lark cards jumps straight to the item, the approval, or Today.
- **Today.** Greeting and to-do count, agent status, plan reviews, routines, action cards with prepared drafts (sending always needs your tap),
  this week's goals and project health.
- **Sources in the sidebar.** The notification feed (filter by source and kind) and Lark chats (read-only).
- **English UI.** Settings › Display › Language: System, 中文 or English.
- **Accessibility.** Text follows the system size, including the accessibility sizes; VoiceOver reads each row and the approval buttons
  meaningfully; animations are turned off when Reduce Motion is on.

## Known limitations

- **No background notifications.** The app doesn't alert you about new approvals while it's in the background. Notifications come only
  from Lark cards (tap “Open in app”).
- **No approvals on older daemons.** If the server has no `/api/decisions` (versions before V3), the capsule and approval cards don't appear
  and approvals have to be handled on the web. Upgrade the daemon first.
- **The English UI isn't complete.** Screens that predate V3 (the dispatch form, some session-page hints, plan review, roles, observe,
  chat, etc.) still show Chinese, and server-provided text (titles, reasons, conclusions) is shown as-is.
- The “Remembers …” line appears on approval cards in the session view only, not yet in the capsule's expanded panel.
- iOS can only open the install page (TestFlight link) to update; it can't download and install an update itself like Android.
