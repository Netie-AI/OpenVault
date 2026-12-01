"""Local mesh — OpenVault ↔ Cortex ↔ FreeIDE perfect localhost connection.

Peers announce, OpenVault probes health, operator (or auto-approve on loopback)
approves the connection pack used by FreeIDE and Cortex.
"""

from __future__ import annotations

import json
import os
import time
import uuid
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit

import httpx
import structlog

from openmw.openvault.paths import ensure_home
from openmw.openvault.peers_io import atomic_write, mesh_lock, operator_url, read_text

log = structlog.get_logger()

PeerKind = Literal["openvault", "cortex", "openide", "airgpt", "rust_console"]
PeerStatus = Literal["unknown", "online", "offline", "pending_approve", "approved", "rejected"]

DEFAULT_PORTS: dict[str, int] = {
    "openvault": 5000,
    "cortex": 8010,
    # FreeIDE is served by AirGPT on :8765 (PRODUCT_ROLES). :5100 is the legacy
    # standalone stub (scripts/openide_stub.py) and is no longer the default.
    "openide": 8765,
    "rust_console": 5055,
}

# Canonical loopback URLs — single source of truth for the mesh contract.
DEFAULT_URLS: dict[str, str] = {
    kind: f"http://127.0.0.1:{port}" for kind, port in DEFAULT_PORTS.items()
}
DEFAULT_CORTEX_URL = DEFAULT_URLS["cortex"]
OPENIDE_DEFAULT_URL = DEFAULT_URLS["openide"]
# R-0016 skill registry (MCP+REST). Not a mesh peer — Cortex stirs, KB stores.
DEFAULT_NETIE_KB_URL = "http://127.0.0.1:8030"


def cortex_base_url() -> str:
    """Cortex base URL: CORTEX_URL env override, else shared mesh default (:8010)."""
    return os.environ.get("CORTEX_URL", DEFAULT_CORTEX_URL).rstrip("/")


def netie_kb_base_url() -> str:
    """Netie-KB skill registry: NETIE_KB_URL env override, else :8030 (R-0016)."""
    return os.environ.get("NETIE_KB_URL", DEFAULT_NETIE_KB_URL).rstrip("/")


def mesh_path() -> Path:
    return ensure_home() / "local_mesh.json"


def connect_pack_path() -> Path:
    return ensure_home() / "connect_pack.json"


@dataclass
class Peer:
    kind: PeerKind
    name: str
    base_url: str
    status: PeerStatus = "unknown"
    detail: str = ""
    last_seen: float | None = None
    approved: bool = False
    meta: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class HandshakeRequest:
    request_id: str
    peer_kind: PeerKind
    name: str
    base_url: str
    capabilities: list[str]
    created_at: float
    status: Literal["pending", "approved", "rejected"] = "pending"
    note: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class LocalMeshState:
    peers: dict[str, Peer] = field(default_factory=dict)
    handshakes: dict[str, HandshakeRequest] = field(default_factory=dict)
    auto_approve_loopback: bool = True
    updated_at: float = field(default_factory=time.time)
    schema: int = 2

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": self.schema,
            "peers": {k: v.to_dict() for k, v in self.peers.items()},
            "handshakes": {k: v.to_dict() for k, v in self.handshakes.items()},
            "auto_approve_loopback": self.auto_approve_loopback,
            "updated_at": self.updated_at,
        }


_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost"})

# Every mesh read and read-modify-write holds ``mesh_lock`` (OpenVault#189,
# imported from peers_io). Probes run outside it, so a slow peer never
# blocks an operator decision.


def _is_loopback(url: str) -> bool:
    """The parsed host is loopback. Not a substring: localhost.evil.example fails."""
    try:
        host = (urlsplit(url).hostname or "").lower()
    except ValueError:
        return False
    return host in _LOOPBACK_HOSTS


def _default_url(kind: str) -> str | None:
    """The operator's URL for a kind (app flag, env or default port), or None."""
    peer = default_mesh().peers.get(kind)
    return peer.base_url.rstrip("/") if peer is not None else None


def default_mesh() -> LocalMeshState:
    ov_port = int(os.environ.get("OPENVAULT_PORT", str(DEFAULT_PORTS["openvault"])))
    # The URL the running app was given (create_app / --cortex-url) is the
    # operator's default; the environment is the fallback.
    cortex = operator_url("cortex") or cortex_base_url()
    openide = operator_url("openide") or os.environ.get(
        "OPENIDE_URL", f"http://127.0.0.1:{DEFAULT_PORTS['openide']}"
    )
    rust = os.environ.get("OPENVAULT_RUST_URL", f"http://127.0.0.1:{DEFAULT_PORTS['rust_console']}")
    state = LocalMeshState()
    state.peers["openvault"] = Peer(
        kind="openvault",
        name="OpenVault Python console",
        base_url=f"http://127.0.0.1:{ov_port}",
        status="online",
        approved=True,
        detail="self",
        last_seen=time.time(),
    )
    state.peers["cortex"] = Peer(
        kind="cortex",
        name="Cortex / Netie Engine",
        base_url=cortex.rstrip("/"),
        status="unknown",
    )
    state.peers["openide"] = Peer(
        kind="openide",
        name="FreeIDE local bridge",
        base_url=openide.rstrip("/"),
        status="unknown",
    )
    state.peers["rust_console"] = Peer(
        kind="rust_console",
        name="OpenVault Rust auth console",
        base_url=rust.rstrip("/"),
        status="unknown",
    )
    return state


def load_mesh() -> LocalMeshState:
    # Under the lock: a read while a save replaces the file fails on Windows,
    # and a first-run default save must not land on a decision.
    with mesh_lock():
        path = mesh_path()
        if not path.is_file():
            state = default_mesh()
            save_mesh(state)
            return state
        raw = json.loads(read_text(path))
    return _mesh_from_raw(raw)


def _mesh_from_raw(raw: Any) -> LocalMeshState:
    state = LocalMeshState(
        auto_approve_loopback=bool(raw.get("auto_approve_loopback", True)),
        updated_at=float(raw.get("updated_at", time.time())),
    )
    for key, row in raw.get("peers", {}).items():
        state.peers[key] = Peer(**row)
    for key, row in raw.get("handshakes", {}).items():
        state.handshakes[key] = HandshakeRequest(**row)
    base = default_mesh()
    if int(raw.get("schema") or 1) < 2:
        _migrate_v1(state, base)
    # Ensure required peers always exist
    for k, peer in base.peers.items():
        if k not in state.peers:
            state.peers[k] = peer
    # The self URL is this process, never what a file says (OpenVault#189).
    state.peers["openvault"] = base.peers["openvault"]
    return state


def _migrate_v1(state: LocalMeshState, base: LocalMeshState) -> None:
    """A file from before #189: any handshake could approve any URL.

    A peer whose URL is not the operator's default for its kind loses its
    approval; the operator re-approves it in the console. Runs once: the next
    save writes schema 2.
    """
    for kind, peer in state.peers.items():
        if kind == "openvault":
            continue
        default = base.peers.get(kind)
        if default is None or peer.base_url.rstrip("/") != default.base_url.rstrip("/"):
            if peer.approved:
                log.warning("local_mesh_migrate_unapproved", kind=kind)
            peer.approved = False
            if peer.status == "approved":
                peer.status = "pending_approve"


def save_mesh(state: LocalMeshState) -> Path:
    """Atomic, retried while Windows has the target open, under the mesh lock."""
    state.updated_at = time.time()
    state.schema = 2
    path = mesh_path()
    with mesh_lock():
        atomic_write(path, json.dumps(state.to_dict(), indent=2))
    return path


def _probe_url(url: str, paths: tuple[str, ...], timeout_s: float = 2.0) -> tuple[bool, str]:
    if not paths:
        return False, "no paths"
    detail = "unreachable"
    try:
        with httpx.Client(timeout=timeout_s) as client:
            for path in paths:
                try:
                    resp = client.get(f"{url.rstrip('/')}{path}")
                except httpx.HTTPError as exc:
                    detail = f"{path} → {exc}"
                    continue
                if 200 <= resp.status_code < 300:
                    return True, f"{path} → HTTP {resp.status_code}"
                detail = f"{path} → HTTP {resp.status_code}"
            return False, detail
    except httpx.HTTPError as exc:
        return False, str(exc)


PROBE_PATHS: dict[str, tuple[str, ...]] = {
    "openvault": ("/api/healthz", "/api/local/mesh"),
    "cortex": ("/health", "/api/health", "/"),
    "openide": ("/api/healthz", "/health", "/api/openvault/ping", "/"),
    "rust_console": ("/api/healthz", "/"),
    "airgpt": ("/health", "/api/healthz", "/"),
}


def probe_peer(peer: Peer) -> Peer:
    paths = PROBE_PATHS.get(peer.kind, ("/health", "/api/healthz", "/"))
    online, detail = _probe_url(peer.base_url, paths)
    peer.status = "online" if online else "offline"
    peer.detail = detail
    if online:
        peer.last_seen = time.time()
    return peer


def refresh_mesh(state: LocalMeshState | None = None) -> LocalMeshState:
    """Probe every peer, then merge only what a probe learns.

    Probes run outside the lock. The merge re-reads the file under it and
    writes status/detail/last_seen only for a peer whose URL is unchanged, so
    a decision made during the probes is never undone. A peer is approved
    here only at the operator's own default URL for its kind.
    """
    snapshot = state if state is not None else load_mesh()
    probed: dict[str, Peer] = {}
    for key, peer in snapshot.peers.items():
        if key == "openvault":
            continue
        probed[key] = probe_peer(replace(peer))
    with mesh_lock():
        current = load_mesh()
        for key, peer in current.peers.items():
            if key == "openvault":
                peer.status = "online"
                peer.approved = True
                peer.last_seen = time.time()
                peer.detail = "self"
                continue
            seen = probed.get(key)
            if seen is None or seen.base_url != peer.base_url:
                continue
            peer.status, peer.detail, peer.last_seen = seen.status, seen.detail, seen.last_seen
            if (
                peer.status == "online"
                and not peer.approved
                and current.auto_approve_loopback
                and _is_loopback(peer.base_url)
                and peer.base_url.rstrip("/") == _default_url(key)
            ):
                peer.approved = True
                peer.status = "approved"
                peer.detail = f"{peer.detail}; auto-approved operator default"
        save_mesh(current)
    log.info(
        "local_mesh_refresh",
        peers={k: v.status for k, v in current.peers.items()},
    )
    return current


#: Handshake records kept on disk, per status group. An unauthenticated
#: loopback caller can announce, so both lists are bounded; oldest go first.
MAX_PENDING_HANDSHAKES = 64
MAX_DECIDED_HANDSHAKES = 64


def _trim_handshakes(state: LocalMeshState) -> None:
    pending = [k for k, hs in state.handshakes.items() if hs.status == "pending"]
    decided = [k for k, hs in state.handshakes.items() if hs.status != "pending"]
    for keys, cap in ((pending, MAX_PENDING_HANDSHAKES), (decided, MAX_DECIDED_HANDSHAKES)):
        keys.sort(key=lambda k: state.handshakes[k].created_at)
        for key in keys[: max(0, len(keys) - cap)]:
            del state.handshakes[key]


def announce_peer(
    *,
    peer_kind: PeerKind,
    name: str,
    base_url: str,
    capabilities: list[str] | None = None,
    admin: bool = False,
) -> dict[str, Any]:
    """FreeIDE / Cortex call this to join the local mesh.

    A handshake is a request, never a write (OpenVault#189). It does not
    touch ``state.peers``, so it cannot change the URL OpenVault advertises.
    Approval comes from the operator: ``decide_handshake`` behind loopback
    plus X-OpenVault-Admin. Two cases answer "approved" at once:
    - the kind is already approved at this exact URL (a re-announce). Nothing
      is written: not the caller's name or capabilities, not a record.
    - the caller presented the admin token, the operator's
      ``auto_approve_loopback`` is on, and the URL is loopback.
    The caller cannot ask for approval itself. ``peer`` in the reply is the
    caller's approved peer, or None while the request is pending.
    """
    if peer_kind == "openvault":
        raise SelfPeerError(peer_kind)
    caps = capabilities or []
    url = base_url.rstrip("/")
    hs = HandshakeRequest(
        request_id=uuid.uuid4().hex[:12],
        peer_kind=peer_kind,
        name=name,
        base_url=url,
        capabilities=caps,
        created_at=time.time(),
    )
    with mesh_lock():
        state = load_mesh()
        current = state.peers.get(peer_kind)
        if current is not None and current.approved and current.base_url == url:
            hs.status = "approved"
            hs.note = "re-announce of the approved peer"
            return {
                "handshake": hs.to_dict(),
                "peer": current.to_dict(),
                "connect_pack": build_connect_pack(state),
            }
        peer: Peer | None = None
        if admin and state.auto_approve_loopback and _is_loopback(url):
            hs.status = "approved"
            hs.note = "auto-approved loopback (admin)"
            peer = _approve(state, hs)
        state.handshakes[hs.request_id] = hs
        _trim_handshakes(state)
        save_mesh(state)
        return {
            "handshake": hs.to_dict(),
            "peer": peer.to_dict() if peer else None,
            "connect_pack": build_connect_pack(state),
        }


def _approve(state: LocalMeshState, hs: HandshakeRequest) -> Peer:
    """Create or update the peer from an approved handshake."""
    if hs.peer_kind == "openvault":
        raise SelfPeerError(hs.peer_kind)
    peer = state.peers.get(hs.peer_kind)
    if peer is None:
        peer = Peer(kind=hs.peer_kind, name=hs.name, base_url=hs.base_url)
        state.peers[hs.peer_kind] = peer
    peer.name = hs.name
    peer.base_url = hs.base_url
    peer.meta = {**peer.meta, "capabilities": hs.capabilities}
    peer.approved = True
    # No probe under the mesh lock; the next refresh_mesh fills in status.
    peer.status = "approved"
    peer.detail = "approved; not probed yet"
    return peer


class HandshakeDecidedError(ValueError):
    """The request was already approved or rejected."""


class SelfPeerError(ValueError):
    """``openvault`` is this process. Its URL is never announced or approved."""


def decide_handshake(request_id: str, *, approve: bool, note: str = "") -> dict[str, Any]:
    """Operator decision on a pending request. A reject leaves the peer as it was."""
    with mesh_lock():
        state = load_mesh()
        hs = state.handshakes.get(request_id)
        if hs is None:
            raise KeyError(request_id)
        if hs.status != "pending":
            raise HandshakeDecidedError(request_id)
        if approve and hs.peer_kind == "openvault":
            # An old file may hold one. Reject still clears it.
            raise SelfPeerError(hs.peer_kind)
        hs.status = "approved" if approve else "rejected"
        hs.note = note
        peer = _approve(state, hs) if approve else state.peers.get(hs.peer_kind)
        state.handshakes[request_id] = hs
        _trim_handshakes(state)
        save_mesh(state)
        return {"handshake": hs.to_dict(), "peer": peer.to_dict() if peer else None}


def _rust_auth_ui(rust: Peer | None) -> str | None:
    """Live #auth URL, or None. Never advertise a down sandbox as a UI."""
    if rust is None or rust.status not in ("online", "approved"):
        return None
    return f"{rust.base_url.rstrip('/')}/#auth"


def _advertised(state: LocalMeshState, kind: str) -> Peer | None:
    """The peer as the pack may advertise it (OpenVault#189).

    An unapproved peer keeps its status but is advertised at the operator's
    env default, never at a URL an old unauthenticated handshake wrote.
    """
    peer = state.peers.get(kind)
    if peer is None or peer.approved:
        return peer
    seeded = default_mesh().peers.get(kind)
    return replace(peer, base_url=seeded.base_url) if seeded is not None else peer


def build_connect_pack(state: LocalMeshState | None = None) -> dict[str, Any]:
    """Single JSON pack FreeIDE + Cortex paste/load for perfect local wiring."""
    state = state if state is not None else load_mesh()
    # The self block is this process, never a peer record (OpenVault#189).
    ov = default_mesh().peers["openvault"]
    cortex = _advertised(state, "cortex")
    openide = _advertised(state, "openide")
    rust = _advertised(state, "rust_console")
    pack = {
        "schema": "openvault.local.connect_pack/v1",
        "generated_at": time.time(),
        "bind": "127.0.0.1",
        "openvault": {
            "base_url": ov.base_url if ov else "http://127.0.0.1:5000",
            "v1": f"{(ov.base_url if ov else 'http://127.0.0.1:5000').rstrip('/')}/v1",
            "mesh": f"{(ov.base_url if ov else 'http://127.0.0.1:5000').rstrip('/')}/api/local/mesh",
            "deploy_from_cortex": (
                f"{(ov.base_url if ov else 'http://127.0.0.1:5000').rstrip('/')}"
                "/api/deploy/from-cortex"
            ),
            "access_resolve": (
                f"{(ov.base_url if ov else 'http://127.0.0.1:5000').rstrip('/')}/api/access/resolve"
            ),
            "crew_gate": (
                f"{(ov.base_url if ov else 'http://127.0.0.1:5000').rstrip('/')}/api/crew/gate"
            ),
            "approved": bool(ov.approved) if ov else True,
        },
        "cortex": {
            "base_url": cortex.base_url if cortex else DEFAULT_CORTEX_URL,
            "health": f"{(cortex.base_url if cortex else DEFAULT_CORTEX_URL).rstrip('/')}/health",
            "crew": f"{(cortex.base_url if cortex else DEFAULT_CORTEX_URL).rstrip('/')}/api/crew",
            "approved": bool(cortex and cortex.approved),
            "status": cortex.status if cortex else "unknown",
        },
        "netie_kb": {
            "base_url": netie_kb_base_url(),
            "skills": netie_kb_base_url(),
            "mcp": netie_kb_base_url(),
            "role": "R-0016 one skill+MCP registry. Cursor/Claude/Crew are clients.",
        },
        "constructor": {
            "repo": "https://github.com/Netie-AI/constructor",
            "engine": (f"{(cortex.base_url if cortex else DEFAULT_CORTEX_URL).rstrip('/')}/cortex"),
            "note": "Consumer skin. Stays its own app. Do not merge into Cortex.",
        },
        "openide": {
            "base_url": openide.base_url if openide else OPENIDE_DEFAULT_URL,
            "announce": (
                f"{(ov.base_url if ov else 'http://127.0.0.1:5000').rstrip('/')}"
                "/api/local/handshake"
            ),
            "invoke_signin": (
                f"{(ov.base_url if ov else 'http://127.0.0.1:5000').rstrip('/')}/api/freeide/invoke"
            ),
            "approved": bool(openide and openide.approved),
            "status": openide.status if openide else "unknown",
        },
        "rust_console": {
            "base_url": rust.base_url if rust else "http://127.0.0.1:5055",
            "auth_ui": _rust_auth_ui(rust),
            "status": rust.status if rust else "unknown",
            "optional": True,
            "role": "sandbox, not identity SoT (DR-0015)",
        },
        "env": {
            "CORTEX_URL": cortex.base_url if cortex else DEFAULT_CORTEX_URL,
            "OPENIDE_URL": openide.base_url if openide else OPENIDE_DEFAULT_URL,
            "OPENVAULT_URL": ov.base_url if ov else "http://127.0.0.1:5000",
            "OPENVAULT_RUST_URL": rust.base_url if rust else "http://127.0.0.1:5055",
        },
        "perfect_local": _perfect_local(state),
    }
    connect_pack_path().write_text(json.dumps(pack, indent=2), encoding="utf-8")
    return pack


def _perfect_local(state: LocalMeshState) -> dict[str, Any]:
    need = ("openvault", "cortex", "openide")
    missing = []
    for k in need:
        p = state.peers.get(k)
        if p is None or not p.approved:
            missing.append(f"{k}:not_approved")
        elif k != "openvault" and p.status == "offline":
            missing.append(f"{k}:offline")
    cortex = state.peers.get("cortex")
    openide = state.peers.get("openide")
    ready = (
        cortex is not None
        and cortex.approved
        and cortex.status in ("online", "approved")
        and openide is not None
        and openide.approved
    )
    return {
        "ready": ready and not any(m.endswith(":not_approved") for m in missing),
        "missing": missing,
        "message": (
            "OpenVault ↔ Cortex ↔ FreeIDE approved and reachable on loopback"
            if ready and not missing
            else "Approve peers and start Cortex + FreeIDE locally"
        ),
    }


def openide_invoke(
    *,
    action: str,
    username: str = "",
    payload: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """FreeIDE asks OpenVault to complete a local laptop action."""
    state = refresh_mesh()
    openide = state.peers.get("openide")
    if openide is None or not openide.approved:
        return {
            "ok": False,
            "error": (
                "FreeIDE not approved: POST /api/local/handshake, then an operator "
                "approves it in the OpenVault console"
            ),
            "connect_pack": build_connect_pack(state),
        }
    action = action.strip().lower()
    rust = _advertised(state, "rust_console")
    rust_ui = _rust_auth_ui(rust)
    rust_status = rust.status if rust else "unknown"
    cortex_peer = _advertised(state, "cortex")
    ov = state.peers["openvault"]
    if action == "complete_signin":
        return {
            "ok": True,
            "action": action,
            "username": username,
            "instructions": [
                "Open the OpenVault vault page and sign in with a passkey (DR-0017)",
                "The optional Rust #auth sandbox is not identity SoT (DR-0015)",
                "Vault secrets remain in OpenVault; Cortex uses /v1 via connect pack",
            ],
            "urls": {
                "rust_auth": rust_ui,
                "openvault": ov.base_url,
                "cortex": cortex_peer.base_url if cortex_peer else DEFAULT_CORTEX_URL,
            },
            "rust_console": {"status": rust_status, "optional": True},
            "payload": payload or {},
        }
    if action == "register_passkey":
        return {
            "ok": True,
            "action": action,
            "username": username,
            "open_url": rust_ui,
            "rust_console": {"status": rust_status, "optional": True},
            "message": (
                "Register laptop passkey under username; password stays argon2 backup"
                if rust_ui
                else (
                    "Rust #auth is not running. "
                    "Register a passkey on the OpenVault vault page (DR-0017)."
                )
            ),
        }
    if action == "push_selection_to_cortex":
        return {
            "ok": True,
            "action": action,
            "message": (
                "OpenVault keeps keys; Cortex reads models via approved mesh. "
                "Use PUT /api/orchestration/selection then Cortex engine refresh."
            ),
            "cortex_url": cortex_peer.base_url if cortex_peer else DEFAULT_CORTEX_URL,
        }
    return {"ok": False, "error": f"unknown action: {action}"}
