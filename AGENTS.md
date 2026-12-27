# AGENTS.md

Binding rules for every agent. Current truth: STATUS.md. The full-tier order below is repeated in the same words in CLAUDE.md and STATUS.md.

## Rules

1. One vault per device (founder ruling 2026-12-04). Each device, and each subscriber, has its own vault. Vaults are not synced between devices. On one device there is exactly one vault and no second key store. Laptop: `E:\OpenVault\.openvault`. NAS `netie`: `/mnt/cache/netie-apps/svc/openvault/home` (container `netie-openvault`).
2. HUMAN_STOP: do not bind `:5000` on a public or LAN interface.
3. Refs only. Agents close nothing. Write `Refs` and the issue. Never Closes, Fixes, or Resolves.
4. Auth and key paths are full tier. Use the full-tier order below.
5. Product boundaries: [PRODUCT_ROLES.md](PRODUCT_ROLES.md). Leave that file's content alone.
6. CORE paths, founder 2026-10-06 11:59 MYT: `OpenMW/rust` (Rust console), `apps/shell` (Electron), `OpenMW/openmw/openvault/ship/` (FreeBuild hosting), and product-role code. They are CORE. Cleanup and dead-code work never remove or edit them. Only truly dead code is removed.
7. Building the product comes before cleanup.
8. GitHub issues are the ticket list. Do not keep a markdown backlog.
9. A feature or defect you are told about goes to the PRD agent before it is built.

## Fast lane

`tier:fast` is docs, tests, UI/console/Electron UI, and #137 dead-code cleanup. Dead-code removal keeps an attic copy and needs a green import check.

Merge on CI 9/9 on the exact head. CI runs again after the merge. Revert immediately if it fails.

No merge waits for a second reviewer, a second model, an AGREE, a PR Bot CLEAR or a Security YES (founder, 2026-12-25). Full tier is auth, HttpGuard, `admin_token`, keys, custody, unseal, FreeRoute routing, prove-host redeploys, and #135. It merges one PR at a time on CI 9/9 on the exact head, squashed with `--match-head-commit`. The writer tries to break the change first and records the result in the PR body. CI runs again on the merge SHA, and a failure is reverted at once. A prove-host redeploy happens only with founder GO. A head move means CI runs again.

The author labels each PR. When unsure, it is full.

## Pointers

| Need | Where |
|------|--------|
| What is true now | STATUS.md (60 lines max) |
| Claude Code entry | CLAUDE.md |
| Product roles | PRODUCT_ROLES.md |
| Map | docs/ACTIVE.md |
| History | CHANGELOG.md |
| Deferred | PARKING_LOT.md |
| Decisions | docs/decisions/ |
| Human-test gates | Epic 18, HT1-HT5 cleared. Humans perform them. Agents record them. |
| Removed long copies | docs/archive/ |

Code rules for `uv`, mypy, and `nvme_sentinel/` stay in CLAUDE.md.
