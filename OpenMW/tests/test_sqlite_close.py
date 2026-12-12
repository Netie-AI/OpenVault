"""Vault and usage-store sqlite handles are pooled, not leaked.

Linux checks /proc/self/fd. After close_all the temp db has no open fds.
"""

from __future__ import annotations

import os
from pathlib import Path

from cryptography.fernet import Fernet

from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.sqlite_pool import close_pooled_connections, journal_mode
from openmw.openvault.vault.store import KeyVault
from openmw.openvault.vault.usage_store import UsageEvent, UsageStore


def _db_fd_count(db: Path) -> int | None:
    root = Path("/proc/self/fd")
    if not root.is_dir():
        return None
    needle = str(db.resolve())
    count = 0
    for item in root.iterdir():
        try:
            target = os.readlink(item)
        except OSError:
            continue
        if target == needle or target.startswith(needle + "-"):
            count += 1
    return count


def test_vault_and_usage_connections_are_pooled(tmp_path: Path) -> None:
    db = tmp_path / "keys.db"
    vault = KeyVault(db_path=db, seal=Seal(Fernet.generate_key()))
    usage = UsageStore(db_path=db)
    assert journal_mode(db) == "wal"
    rounds = 25
    after_first: int | None = None
    for i in range(rounds):
        record = vault.create(
            label=f"k{i}",
            provider="openai",
            secret=f"sk-test-ov88-close-{i}",
            role="primary",
            priority=1,
            base_url="https://api.openai.com/v1",
        )
        listed = vault.list_keys()
        assert [row.id for row in listed].count(record.id) == 1
        assert len(listed) == i + 1
        got = vault.get(record.id)
        assert got is not None
        assert got.label == f"k{i}"
        assert got.masked_secret
        event = usage.record(
            UsageEvent(
                identity="local",
                tier="free",
                provider="openai",
                vault_key_id=record.id,
                total_tokens=i + 1,
                status=200,
            )
        )
        rows = usage.events(identity="local")
        assert rows[-1]["event_id"] == event.event_id
        assert len(rows) == i + 1
        summary = usage.summary(identity="local")
        assert summary["requests"] == i + 1
        assert summary["total_tokens"] == sum(range(1, i + 2))
        open_now = _db_fd_count(db)
        if open_now is not None:
            if after_first is None:
                after_first = open_now
            # WAL may hold the db plus -wal/-shm. Reuse must not grow with rounds.
            assert open_now == after_first
            assert open_now >= 1
            assert open_now <= 6
    close_pooled_connections()
    leftover = _db_fd_count(db)
    if leftover is not None:
        assert leftover == 0
