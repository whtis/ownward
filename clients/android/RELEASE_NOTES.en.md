# Ownward Android · V3 (Alpha draft)

> For the Alpha release: `scripts/android-publish.sh -n "$(cat android/RELEASE_NOTES.en.md)" …`, or pick a few lines for the tag message.

## A new layout

- **Three tabs: Work / Today / Chat.** A cold start opens Work, and after that the app remembers which tab you were on. The old "Agent" tab is retired; a position saved by an older version goes to Work.
- **Side drawer**: Roles · Sources · Extensions · Settings, with "+ New" at the bottom.

## Work

- One row per item, grouped as Needs you / Running / Has result, each with a one-line status; items you've seen fold to the end of the group. Long-press to mark as seen, or mark a whole group at once.
- Search by title, role or project.

## An item: Result / Chat / Process

- Three views of the same item: Result (what each pipeline stage produced and the final answer), Chat (the original session) and Process (turn by turn, with the error count always on the tab).
- The header shows who is working on it, how far it has got and the approval mode.

## Approvals: decision cards and the capsule bar

- A capsule bar at the top of every screen shows "N waiting". Low-risk requests can be approved right from the bar; for the rest, open the sheet and read "Why you're asked" before answering.
- Approval cards: Allow / Deny and Remember (just this once / this task / 2 hours / always). High-risk commands can only be remembered for the task. Requests already answered in Lark or on the web show "Handled elsewhere".
- A new request for a session you're not looking at gives a short vibration and a toast.

## + New and the Assistant

- "+ New" lets you pick the Assistant, a specific role, Just ask, or Dispatch to a folder.
- Tell the Assistant what needs doing: it decides which role takes it and only asks you when unsure. Dispatched tasks and their results show up on the Assistant page.

## Deep links

- "Open in app" on Lark cards goes straight to the item, the approval or Today (`ownward://item/…`, `ownward://decision/…`, `ownward://today`).

## Today

- A greeting with "N to do", then meetings, vetting, agent status, routines, action cards, this week's goals and project health.
- Pre-drafted replies on action cards can be expanded and edited before sending; sending always needs your tap.

## Sources

- The notification feed (filter by notified / logged only and by channel) and Lark chats (read-only).

## Also

- English UI: Settings → Language → System default / 中文 / English.
- A pass over readability and touch targets at 200% font size, on small screens and with TalkBack; no animations when the system's "Remove animations" is on.
- Times follow the server time zone, and Settings says which one.

## Known limitations

- **No background notifications**: the app doesn't poll or post local notifications while it's in the background; reminders come only from Lark cards and their deep links.
- **No approvals on older daemons**: the capsule bar and approval cards need `/api/decisions`. On a daemon without it they stay empty — approve on the web or in Lark.
- The dispatch-to-folder form, the vetting detail sheet and the terminal observe page are not translated yet.
- Content that the server sends in Chinese (statuses, titles) is shown as is in the English UI.
