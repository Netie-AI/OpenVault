# CLAUDE.md

Claude Code reads this file. Binding rules are in [AGENTS.md](AGENTS.md).

## Full tier order

No merge waits for a second reviewer, a second model, an AGREE, a PR Bot CLEAR or a Security YES (founder, 2026-12-25). Full tier is auth, HttpGuard, `admin_token`, keys, custody, unseal, FreeRoute routing, prove-host redeploys, and #135. It merges one PR at a time on CI 9/9 on the exact head, squashed with `--match-head-commit`. The writer tries to break the change first and records the result in the PR body. CI runs again on the merge SHA, and a failure is reverted at once. A prove-host redeploy happens only with founder GO. A head move means CI runs again.

## Role

Review diffs, plan the next gate, and prioritize [PARKING_LOT.md](PARKING_LOT.md). Cursor executes the patch and pastes evidence. Do not rewrite a file Cursor is already editing.

## Code rules

- Three `uv sync` roots: the repo root, `OpenMW/`, and `Profiler/`. Use `uv run` and `uv add`. Do not use pip, poetry, or conda.
- `npm` only, in `apps/web` and `apps/shell`.
- Do not delete a test to make a build pass. If a test is wrong, explain why and ask.
- On a HIGH_RISK task, name the file paths first and wait for confirmation.
- Do not rename a public API silently.
- No `print()` for logging. Use structlog.
- `nvme_sentinel/` and `Profiler/` are the hardware-protocol library. CI runs mypy strict and coverage on `hal/` and `adapters/`. Field offsets and opcodes come from [docs/reference/nvme-sentinel-spec.md](docs/reference/nvme-sentinel-spec.md). Cite section 4 in comments. Do not invent an offset.
- Python 3.10, 3.11, and 3.12. No newer syntax. Annotate every public function. No `typing.Any` on a public signature. No unjustified type ignore.
- Flat layout: `nvme_sentinel/` at the repo root, tests in `tests/`.
- Hardware tests use `@pytest.mark.requires_nvme` and a mock path.
- Linux ioctl structs follow `<linux/nvme_ioctl.h>`. Windows structs follow `ntddstor.h` / `storport.h`. Use `ctypes.Structure` with `_pack_ = 1` where the header packs, and assert `ctypes.sizeof` at import.
- Do not call `os.system`. Do not call subprocess without `check=` and `timeout=`.
- A new top-level dependency needs the right `pyproject.toml` entry and a reason an existing dependency does not cover it.
- Comments are for protocol references and non-obvious intent.

The previous long copy, including the generated Netie block, is in [docs/archive/CLAUDE-removed-2026-10-06.md](docs/archive/CLAUDE-removed-2026-10-06.md).

## Bugs: log it, then fix the cause (founder, 2026-12-27; Netie `DR-0005`)

- A bug outside your task is one line in `BUGS.md` with its cause, then you carry on.
- Three open lines with one cause, or a cause that came back: one ticket and one fix at the root, with a test that
  fails without the fix.
- Fix at once instead: a bug in your own change, one that blocks you, lost data, or a wrong figure a customer sees.
- Security holes, keys and customer data never go in the file. Tell the founder.
- Say "pre-existing" only after running the old code and seeing it fail there.
