"""Unsealed dev mode for tests that go through OpenVault (OV-DEV-TEST-MODE).

Tests and demos call the real gateway: the same ``create_app``, HTTP guard,
issued-key auth, spend caps, rate limiter and usage ledger as production. Two
things differ, and only these two:

* **The seal.** A fresh throwaway vault holds a dev root key with the ``plain``
  wrap, so the process starts unsealed with no human step. Production keeps
  whatever wrap it has (a passphrase vault still starts sealed).
* **The keys.** The throwaway vault holds only what the test puts in it. The
  real vault is never opened, read or moved.

Dev mode also turns on the in-memory lookup cache (``vault/lookup_cache.py``)
and refuses every hop to the Anthropic API (``dev_hop_refusal``). Model calls
in dev go to a vaulted test upstream or to the loopback CLI shim
(``vault/cli_shim.py``).

Opt-in is ``OPENVAULT_DEV_MODE=1``, exactly the digit. Start is refused when:

* the bind host is not loopback, or
* a production marker is present. The markers come from config the repo
  already ships:

  - ``OPENVAULT_REQUIRE_API_KEY`` on: the posture for an exposed gateway
    (``vault/auth.py``).
  - ``OPENVAULT_ALLOW_PUBLIC_BIND`` set to anything: the public-bind escape
    hatch (``vault/system_plane.py``).
  - ``OPENVAULT_HOME`` unset, so the home would be the real ``~/.openvault``.
  - ``OPENVAULT_HOME`` is ``/var/lib/openvault``: the deploy image's vault
    volume (``deploy/Dockerfile``).
  - the home directory is named ``.openvault``: the one-vault path
    (``E:\\OpenVault\\.openvault``, AGENTS.md rule 1) and ``~/.openvault``.
  - ``OPENVAULT_ADMIN_TOKEN_PATH`` points outside the dev home.
  - the home already has a ``master.key`` but no dev marker file: a real
    vault. Only the file's existence is checked. It is never read.
"""

from __future__ import annotations

import contextlib
import os
import urllib.parse
from pathlib import Path
from typing import Final

import structlog
from cryptography.fernet import Fernet

from openmw.openvault.vault import keywrap
from openmw.openvault.vault.crypto import Seal
from openmw.openvault.vault.store import KeyVault

log = structlog.get_logger()

DEV_MODE_ENV: Final = "OPENVAULT_DEV_MODE"
#: Written into a dev home on first start. A home with a master.key and no
#: marker is a real vault and dev mode will not touch it.
DEV_MARKER_FILENAME: Final = "OPENVAULT_DEV_THROWAWAY"
DEPLOY_IMAGE_HOME: Final = Path("/var/lib/openvault")
REAL_HOME_NAME: Final = ".openvault"
_ANTHROPIC_HOST_SUFFIX: Final = "anthropic.com"
DEV_NO_CLAUDE_API: Final = "dev mode never calls the Claude API"


class DevModeRefusedError(RuntimeError):
    """Dev mode was asked for where it must not run. The message names why."""


def dev_mode_requested() -> bool:
    """True only when ``OPENVAULT_DEV_MODE`` is exactly ``1``."""
    return os.environ.get(DEV_MODE_ENV, "") == "1"


def _env_on(name: str) -> bool:
    return (os.environ.get(name) or "").strip().lower() in ("1", "true", "yes", "on")


def _bind_is_loopback(host: str) -> bool:
    from openmw.openvault.vault.auth import is_loopback

    value = (host or "").strip()
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    return is_loopback(value)


def _within(child: Path, parent: Path) -> bool:
    try:
        child.relative_to(parent)
    except ValueError:
        return False
    return True


def production_markers() -> list[str]:
    """Names of every production marker present. Empty means dev may start."""
    from openmw.openvault.vault.admin_token import ADMIN_TOKEN_PATH_ENV

    found: list[str] = []
    if _env_on("OPENVAULT_REQUIRE_API_KEY"):
        found.append("OPENVAULT_REQUIRE_API_KEY is on")
    if (os.environ.get("OPENVAULT_ALLOW_PUBLIC_BIND") or "").strip():
        found.append("OPENVAULT_ALLOW_PUBLIC_BIND is set")
    raw_home = (os.environ.get("OPENVAULT_HOME") or "").strip()
    if not raw_home:
        found.append("OPENVAULT_HOME is unset (that is the real ~/.openvault)")
        return found
    home = Path(raw_home).expanduser().resolve()
    if home == DEPLOY_IMAGE_HOME:
        found.append(f"OPENVAULT_HOME is the deploy image vault {DEPLOY_IMAGE_HOME}")
    if home.name.lower() == REAL_HOME_NAME:
        found.append(f"OPENVAULT_HOME is named {REAL_HOME_NAME} (a real vault home)")
    token_override = (os.environ.get(ADMIN_TOKEN_PATH_ENV) or "").strip()
    if token_override and not _within(Path(token_override).expanduser().resolve(), home):
        found.append(f"{ADMIN_TOKEN_PATH_ENV} points outside the dev home")
    if (home / "master.key").exists() and not (home / DEV_MARKER_FILENAME).is_file():
        found.append("OPENVAULT_HOME holds a master.key that dev mode did not create")
    return found


def check_dev_start(host: str) -> Path:
    """Refuse or return the dev home. Reads no vault file."""
    if not dev_mode_requested():
        raise DevModeRefusedError(f"dev mode is off; set {DEV_MODE_ENV}=1 to opt in")
    cleaned = (host or "").strip() or "127.0.0.1"
    if not _bind_is_loopback(cleaned):
        raise DevModeRefusedError(
            f"dev mode binds loopback only; refusing host {cleaned!r}"
        )
    markers = production_markers()
    if markers:
        raise DevModeRefusedError(
            "dev mode refused, production marker present: " + "; ".join(markers)
        )
    return Path(os.environ["OPENVAULT_HOME"]).expanduser().resolve()


def _write_dev_root_key(key_path: Path) -> None:
    key = Fernet.generate_key()
    blob = keywrap.wrap(key, method=keywrap.METHOD_PLAIN)
    fd = os.open(key_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        os.write(fd, blob)
    finally:
        os.close(fd)


def open_dev_vault(host: str = "127.0.0.1") -> KeyVault:
    """Check, then open the throwaway vault unsealed.

    A first start writes the marker and a fresh dev root key. A later start on
    the same dev home reuses them. A dev home whose key someone rewrapped under
    a passphrase is refused: dev mode never waits for a human.
    """
    home = check_dev_start(host)
    home.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        home.chmod(0o700)
    marker = home / DEV_MARKER_FILENAME
    key_path = home / "master.key"
    if not marker.is_file():
        marker.write_text(
            "OpenVault dev mode throwaway vault. Never used for customers.\n",
            encoding="utf-8",
        )
    if not key_path.exists():
        _write_dev_root_key(key_path)
    elif keywrap.peek_method(key_path.read_bytes()) != keywrap.METHOD_PLAIN:
        raise DevModeRefusedError(
            "dev vault master.key is not the plain dev root key; delete the dev home "
            "and start again"
        )
    seal = Seal(key_path=key_path)
    if seal.is_sealed:
        raise DevModeRefusedError("dev vault did not unseal")
    log.warning(
        "openvault_dev_mode_start",
        bind=host,
        home=str(home),
        note="throwaway vault, dev root key, never for customers",
    )
    return KeyVault(db_path=home / "keys.db", seal=seal)


def dev_hop_refusal(provider: str, base_url: str) -> str | None:
    """Skip reason for a hop dev mode must not take, else None.

    In dev mode a hop to the Anthropic API is never sent, whatever key or
    policy put it on the walk. Claude Code goes through the CLI shim on the
    local hop instead.
    """
    if not dev_mode_requested():
        return None
    host = (urllib.parse.urlsplit(base_url or "").hostname or "").lower()
    if provider == "anthropic" or host == _ANTHROPIC_HOST_SUFFIX or host.endswith(
        "." + _ANTHROPIC_HOST_SUFFIX
    ):
        return DEV_NO_CLAUDE_API
    return None


__all__ = [
    "DEPLOY_IMAGE_HOME",
    "DEV_MARKER_FILENAME",
    "DEV_MODE_ENV",
    "DEV_NO_CLAUDE_API",
    "DevModeRefusedError",
    "check_dev_start",
    "dev_hop_refusal",
    "dev_mode_requested",
    "open_dev_vault",
    "production_markers",
]
