"""In-process ship engine — steal FreeBuild operating concept into OpenVault.

Primary path (no vendor OpenShip client; DR-0003):
  library source -> detect -> cicd -> domain teach -> internal host
  -> optional clone -> build commands (local) -> record deployment artifact
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
import time
import uuid
from collections.abc import Iterator, Mapping
from contextlib import contextmanager, suppress
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import structlog

from openmw.openvault.paths import ensure_home
from openmw.openvault.ship.cicd import detect_cicd
from openmw.openvault.ship.cloud_targets import (
    ShipTarget,
    build_ship_blueprint,
    load_bill_budget,
)
from openmw.openvault.ship.detect import detect_project
from openmw.openvault.ship.domain_guide import build_domain_guide
from openmw.openvault.ship.inject import HOST_ENV_LABELS
from openmw.openvault.ship.library import ensure_local_clone, inspect_folder, inspect_github_url

if TYPE_CHECKING:
    from openmw.openvault.ship.hosts.base import HostAdapter
    from openmw.openvault.ship.hosts.cloudflare_pages import CloudflarePagesAdapter
    from openmw.openvault.ship.hosts.coolify import CoolifyAdapter
    from openmw.openvault.ship.hosts.netlify import NetlifyAdapter
    from openmw.openvault.ship.hosts.spaceship_ftp import SpaceshipFtpAdapter
    from openmw.openvault.ship.hosts.vps_ssh import VpsSshAdapter

log = structlog.get_logger()

StepStatus = Literal["pass", "fail", "pending", "skipped", "simulated", "running"]


@dataclass
class EngineStep:
    id: str
    title: str
    status: StepStatus
    detail: str = ""
    #: Host step only: app env names the adapter placed on the host. Names only.
    env_delivered: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class ShipDeployment:
    deployment_id: str
    target: ShipTarget
    project_path: str
    hostname: str
    github_url: str = ""
    steps: list[EngineStep] = field(default_factory=list)
    stack: dict[str, Any] = field(default_factory=dict)
    cicd: dict[str, Any] = field(default_factory=dict)
    blueprint: dict[str, Any] = field(default_factory=dict)
    ready: bool = False
    #: live | simulated | planned | blocked | failed. `ready` is a bool that
    #: cannot say *why*, and "blocked" is the case that used to read as success.
    status: str = "planned"
    public_url: str = ""
    created_at: float = field(default_factory=time.time)
    mode: str = "local_engine"

    def to_dict(self) -> dict[str, Any]:
        return {
            "deployment_id": self.deployment_id,
            "target": self.target,
            "project_path": self.project_path,
            "hostname": self.hostname,
            "github_url": self.github_url,
            "steps": [s.to_dict() for s in self.steps],
            "stack": self.stack,
            "cicd": self.cicd,
            "blueprint": self.blueprint,
            "ready": self.ready,
            "status": self.status,
            "public_url": self.public_url,
            "created_at": self.created_at,
            "mode": self.mode,
        }


def _deployments_dir() -> Path:
    path = ensure_home() / "ship_engine"
    path.mkdir(parents=True, exist_ok=True)
    return path


def save_deployment(dep: ShipDeployment) -> Path:
    path = _deployments_dir() / f"{dep.deployment_id}.json"
    path.write_text(json.dumps(dep.to_dict(), indent=2), encoding="utf-8")
    return path


def load_deployment(deployment_id: str) -> ShipDeployment | None:
    path = _deployments_dir() / f"{deployment_id}.json"
    if not path.is_file():
        return None
    raw = json.loads(path.read_text(encoding="utf-8"))
    steps = [EngineStep(**s) for s in raw.get("steps", [])]
    return ShipDeployment(
        deployment_id=raw["deployment_id"],
        target=raw.get("target", "local_demo"),  # type: ignore[arg-type]
        project_path=raw.get("project_path", ""),
        hostname=raw.get("hostname", ""),
        github_url=raw.get("github_url", ""),
        steps=steps,
        stack=dict(raw.get("stack", {})),
        cicd=dict(raw.get("cicd", {})),
        blueprint=dict(raw.get("blueprint", {})),
        ready=bool(raw.get("ready")),
        # Deployments saved before `status` existed: derive it rather than
        # defaulting to "planned", which would relabel a live deploy.
        status=raw.get("status") or ("live" if raw.get("public_url") else "planned"),
        public_url=raw.get("public_url", ""),
        created_at=float(raw.get("created_at", time.time())),
        mode=raw.get("mode", "local_engine"),
    )


def classify_deployment(steps: list[EngineStep], *, mode: str, public_url: str) -> tuple[str, bool]:
    """Name what happened, and whether it counts as success.

    The old rule was ``all(status in ("pass","simulated","skipped","pending"))``,
    which treats a *pending* step as good enough. That is how a vps_ssh run with
    no server address — whose host step says "no server address yet" — answered
    ``ok: true``. The host step is the one that puts the app on the internet; if
    it did not run, the deploy did not happen, whatever the other steps say.
    """
    if any(s.status == "fail" for s in steps):
        return "failed", False

    host_steps = [s for s in steps if s.id == "host"]
    if any(s.status == "pending" for s in host_steps):
        return "blocked", False

    if mode == "live":
        # Belt and braces: "live" without an observed URL is the exact lie
        # hosts/base.py exists to prevent.
        return ("live", True) if public_url else ("blocked", False)
    if mode == "simulated":
        return "simulated", True
    return "planned", True


class DeployInProgressError(RuntimeError):
    """A second deploy for the same project arrived while one was running.

    Concurrent deploys to one VPS is not a hypothetical: both runs read the
    live colour, both pick the same one, both derive the same CRC32 port block,
    and then they race ``docker rm -f`` on identically named containers. The
    openship primitive worth stealing here is exactly this much — one in flight
    per project — and no more. A generic job runner with a cron registry would
    be the third orchestrator PRODUCT_ROLES forbids.
    """

    def __init__(self, project_key: str, *, since: float) -> None:
        super().__init__(f"a deploy for {project_key} is already running")
        self.project_key = project_key
        self.since = since


_ACTIVE_DEPLOYS: dict[str, float] = {}
_ACTIVE_DEPLOYS_LOCK = threading.Lock()


def active_deploys() -> dict[str, float]:
    """Snapshot of in-flight deploys, newest state. For status surfaces."""
    with _ACTIVE_DEPLOYS_LOCK:
        return dict(_ACTIVE_DEPLOYS)


def remote_project_name(*, hostname: str, project_path: str) -> str:
    """The name the host adapter will actually use on the box.

    One helper, used by both the lock and the adapter, because they disagreed:
    the lock keyed on ``project_path or hostname`` while ``_host_vps_ssh`` keyed
    on ``hostname or basename(path)``. With the precedence inverted, two runs
    could take different lock keys and then collide on the same remote
    directory, port block and container names — the exact race the lock exists
    to stop.
    """
    from openmw.openvault.ship.hosts.vps_ssh import normalize_project_name

    if hostname.strip():
        return normalize_project_name(hostname.strip().split(".")[0])
    return normalize_project_name(Path(project_path).name if project_path else "")


def deploy_key(
    *,
    target: str,
    project_path: str,
    hostname: str,
    vps_host: str = "",
    github_url: str = "",
) -> str:
    """Identity of "the same deploy" — the thing two runs would collide on.

    Keyed on the **remote** identity, because that is what physically collides.
    ``D:\\work\\a\\site`` and ``D:\\work\\b\\site`` are different local folders
    that both deploy to ``/srv/openvault/site`` on the same box, sharing a port
    block and container names — so they must share a lock, even though nothing
    about their local paths matches. Adding the local path to the key would let
    both run and race ``rm -rf`` on the same directory.

    Two hostnames from one checkout (staging vs www) get different remote names
    and therefore correctly do not block each other.

    The local path or ``github_url`` is used only when there is no remote name
    yet — otherwise every pre-clone GitHub deploy keyed to the same empty string
    and the second one got a 409 meant for an unrelated repo.
    """
    remote = remote_project_name(hostname=hostname, project_path=project_path)
    if not remote or remote == "openvault-app":
        # No usable remote identity yet. Fall back to the source so unrelated
        # deploys do not share one lock.
        if project_path.strip():
            try:
                remote = os.path.normcase(os.path.realpath(project_path.strip()))
            except (OSError, ValueError):
                remote = os.path.normcase(project_path.strip())
        elif github_url.strip():
            remote = github_url.strip().lower().rstrip("/")
    return "|".join((target, vps_host.strip().lower(), remote))


@contextmanager
def project_deploy_lock(project_key: str) -> Iterator[None]:
    """Hold the slot for one project. Releases on success *and* on failure."""
    with _ACTIVE_DEPLOYS_LOCK:
        started = _ACTIVE_DEPLOYS.get(project_key)
        if started is not None:
            raise DeployInProgressError(project_key, since=started)
        _ACTIVE_DEPLOYS[project_key] = time.time()
    try:
        yield
    finally:
        with _ACTIVE_DEPLOYS_LOCK:
            _ACTIVE_DEPLOYS.pop(project_key, None)


_BUILD_TIMEOUT_S = 600.0
#: After a tree kill, how long to wait for the pipes to close before giving up
#: on the output. Bounded so a process that escaped the kill cannot hold the
#: request, and with it the project deploy lock, forever.
_KILL_GRACE_S = 10.0


def build_commands(stack: Any) -> list[str]:
    """The commands the local build step runs: install, then build. Never start.

    ``suggested_build`` is a display list that ends with the start command, and
    a start command is a server that does not exit. Chaining it into the build
    launched the app on the operator's machine and held the step until the
    timeout (ov#191).
    """
    install = (getattr(stack, "install_command", "") or "").strip()
    build = (getattr(stack, "build_command", "") or "").strip()
    return [c for c in (install, build) if c]


def _kill_tree(proc: subprocess.Popen[str]) -> None:
    """Kill ``proc`` and everything it started. Never raises."""
    if os.name == "nt":
        # cmd.exe dies on proc.kill(), but its children keep the pipes open.
        try:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                check=False,
                capture_output=True,
                timeout=30.0,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            log.warning("ship_build_taskkill_failed", error=str(exc))
    else:
        import signal

        # start_new_session made the shell a group leader: pgid == pid.
        with suppress(ProcessLookupError, PermissionError):
            os.killpg(proc.pid, signal.SIGKILL)
    with suppress(OSError):
        proc.kill()


def _run_command_tree(command: str, *, cwd: Path, timeout_s: float) -> tuple[int | None, str]:
    """Run a shell command in its own process group. Returns (exit code, output).

    The exit code is ``None`` when the command timed out; the whole tree is
    killed before the output is read, so the call always returns.
    """
    group: dict[str, Any] = (
        {"creationflags": getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)}
        if os.name == "nt"
        else {"start_new_session": True}
    )
    proc = subprocess.Popen(
        command,
        shell=True,
        cwd=str(cwd),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        encoding="utf-8",
        errors="replace",
        **group,
    )
    try:
        out, _ = proc.communicate(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        _kill_tree(proc)
        try:
            out, _ = proc.communicate(timeout=_KILL_GRACE_S)
        except subprocess.TimeoutExpired:
            out = ""
        return None, out or ""
    return proc.returncode, out or ""


def _run_build(commands: list[str], cwd: Path) -> tuple[bool, str]:
    if not commands:
        return False, "no build commands"
    joined = " && ".join(commands)
    try:
        code, output = _run_command_tree(joined, cwd=cwd, timeout_s=_BUILD_TIMEOUT_S)
    except OSError as exc:
        return False, str(exc)
    detail = output.strip()
    if code is None:
        reason = f"Command {joined!r} timed out after {_BUILD_TIMEOUT_S} seconds"
        return False, f"{reason}\n{detail[:4000]}".strip()
    return code == 0, detail[:4000] or f"exit={code}"


def _from_env(
    host_env: Mapping[str, str] | None, name: str, default: str | None = None
) -> str | None:
    """Vault-held host credential wins. Process env is the fallback. Never logs the value."""
    if host_env is not None:
        raw = host_env.get(name)
        if raw is not None and str(raw).strip():
            return str(raw).strip()
    value = os.environ.get(name)
    if value is not None and value.strip():
        return value.strip()
    return default


def cloudflare_pages_adapter(host_env: Mapping[str, str] | None) -> CloudflarePagesAdapter:
    from openmw.openvault.ship.hosts.cloudflare_pages import CloudflarePagesAdapter

    return CloudflarePagesAdapter(
        api_token=_from_env(host_env, "CLOUDFLARE_API_TOKEN"),
        account_id=_from_env(host_env, "CLOUDFLARE_ACCOUNT_ID"),
    )


def spaceship_ftp_adapter(host_env: Mapping[str, str] | None) -> SpaceshipFtpAdapter:
    from openmw.openvault.ship.hosts.spaceship_ftp import SpaceshipFtpAdapter

    return SpaceshipFtpAdapter(
        host=_from_env(host_env, "SPACESHIP_FTP_HOST"),
        user=_from_env(host_env, "SPACESHIP_FTP_USER"),
        password=_from_env(host_env, "SPACESHIP_FTP_PASS"),
        remote_dir=_from_env(host_env, "SPACESHIP_FTP_DIR"),
        public_url=_from_env(host_env, "SPACESHIP_PUBLIC_URL"),
        env_dir=_from_env(host_env, "SPACESHIP_FTP_ENV_DIR"),
    )


def coolify_adapter(host_env: Mapping[str, str] | None) -> CoolifyAdapter:
    from openmw.openvault.ship.hosts.coolify import CoolifyAdapter

    return CoolifyAdapter(
        base_url=_from_env(host_env, "COOLIFY_URL"),
        api_token=_from_env(host_env, "COOLIFY_TOKEN"),
        app_uuid=_from_env(host_env, "COOLIFY_APP_UUID"),
    )


def netlify_adapter(host_env: Mapping[str, str] | None) -> NetlifyAdapter:
    from openmw.openvault.ship.hosts.netlify import NetlifyAdapter

    return NetlifyAdapter(
        api_token=_from_env(host_env, "NETLIFY_AUTH_TOKEN"),
        site_id=_from_env(host_env, "NETLIFY_SITE_ID"),
    )


def vps_ssh_adapter(
    host_env: Mapping[str, str] | None, *, vps_host: str, stack: Any = None
) -> VpsSshAdapter:
    from openmw.openvault.ship.hosts.vps_ssh import VpsSshAdapter

    return VpsSshAdapter(
        host=vps_host,
        user=_from_env(host_env, "OPENVAULT_VPS_USER", "root") or "root",
        port=int(_from_env(host_env, "OPENVAULT_VPS_PORT", "22") or "22"),
        key_path=_from_env(host_env, "OPENVAULT_VPS_KEY", "") or "",
        stack=stack,
        replicas=int(_from_env(host_env, "OPENVAULT_VPS_REPLICAS", "2") or "2"),
    )


def host_adapter(
    target: str, *, host_env: Mapping[str, str] | None, vps_host: str = ""
) -> HostAdapter | None:
    """The adapter a deploy to ``target`` would use, built from the same credentials.

    Preflight calls this so that "ready" is a statement about the credentials
    the host step will actually read: vault rows by exact label (see
    ``inject.TARGET_HOST_LABELS``), then process env. ``None`` for targets with
    no adapter (local_demo, aws_guide).
    """
    if target == "cloudflare_pages":
        return cloudflare_pages_adapter(host_env)
    if target == "spaceship_ftp":
        return spaceship_ftp_adapter(host_env)
    if target == "coolify":
        return coolify_adapter(host_env)
    if target == "netlify":
        return netlify_adapter(host_env)
    if target == "vps_ssh":
        return vps_ssh_adapter(host_env, vps_host=vps_host)
    return None


def _host_cloudflare_pages(
    *,
    work_path: Path,
    stack: Any,
    hostname: str,
    run_build: bool,
    host_env: Mapping[str, str] | None = None,
) -> tuple[EngineStep, str]:
    """Publish to the user's Cloudflare account. Returns (step, public_url).

    Deliberately unforgiving about preconditions. Every early return here is a
    case that the old ``simulated`` host step would have reported as a
    successful deploy with a URL that did not exist.
    """
    if not run_build:
        return (
            EngineStep(
                "host",
                "Cloudflare Pages",
                "fail",
                "nothing was built — publishing needs run_build=true so there is "
                "an artifact to upload",
            ),
            "",
        )

    output_dir = (getattr(stack, "output_directory", "") or "").strip()
    if not output_dir:
        return (
            EngineStep(
                "host",
                "Cloudflare Pages",
                "fail",
                "the detected stack has no output directory, so we do not know "
                "which folder to upload",
            ),
            "",
        )

    root = getattr(stack, "root_directory", "") or ""
    artifact = work_path / root / output_dir
    project = hostname.split(".")[0] if hostname else work_path.name

    adapter = cloudflare_pages_adapter(host_env)

    result = adapter.deploy(artifact, project=project)
    if not result.ok:
        return EngineStep("host", "Cloudflare Pages", "fail", result.detail), ""

    detail = result.detail
    if hostname:
        domain = adapter.attach_domain(project=project, hostname=hostname)
        if domain.ok:
            detail = f"{detail} · {domain.detail}"
        else:
            # A failed domain attach does not undo a successful upload; the
            # site is live on pages.dev either way. Say both things.
            records = "; ".join(
                f"{r['type']} {r['name']} -> {r['value']}" for r in domain.required_records
            )
            detail = f"{detail} · {domain.detail}{f' [{records}]' if records else ''}"

    return (
        EngineStep("host", "Cloudflare Pages", "pass", detail),
        result.url,
    )


def _host_spaceship_ftp(
    *,
    work_path: Path,
    stack: Any,
    hostname: str,
    ship_env: Mapping[str, str] | None,
    host_env: Mapping[str, str] | None = None,
) -> tuple[EngineStep, str]:
    """Publish static files to the existing Spaceship FTP account.

    Never invents ``https://netie.ai``. URL comes from SPACESHIP_PUBLIC_URL
    only after a successful probe.
    """
    output_dir = (getattr(stack, "output_directory", "") or "").strip() or "."
    root = getattr(stack, "root_directory", "") or ""
    artifact = work_path / root / output_dir
    project = hostname.split(".")[0] if hostname else work_path.name
    adapter = spaceship_ftp_adapter(host_env)
    result = adapter.deploy(artifact, project=project, env=dict(ship_env or {}))
    delivered = list(result.env_delivered)
    if not result.ok:
        return EngineStep("host", "Spaceship FTP", "fail", result.detail, delivered), ""
    return (
        EngineStep("host", "Spaceship FTP", "pass", result.detail, delivered),
        result.url or "",
    )


def _host_coolify(
    *,
    work_path: Path,
    hostname: str,
    host_env: Mapping[str, str] | None = None,
) -> tuple[EngineStep, str]:
    """Trigger redeploy on the user's Coolify instance. Returns (step, public_url).

    Coolify builds from the app's configured source — no local artifact upload.
    """
    project = hostname.split(".")[0] if hostname else work_path.name
    adapter = coolify_adapter(host_env)
    # Artifact path unused by Coolify; pass work_path for protocol symmetry.
    result = adapter.deploy(work_path, project=project)
    if not result.ok:
        return EngineStep("host", "Coolify", "fail", result.detail), ""

    detail = result.detail
    if hostname:
        domain = adapter.attach_domain(project=project, hostname=hostname)
        if domain.ok:
            detail = f"{detail} · {domain.detail}"
        else:
            records = "; ".join(
                f"{r['type']} {r['name']} -> {r['value']}" for r in domain.required_records
            )
            detail = f"{detail} · {domain.detail}{f' [{records}]' if records else ''}"

    return EngineStep("host", "Coolify", "pass", detail), result.url


def _host_netlify(
    *,
    work_path: Path,
    stack: Any,
    hostname: str,
    run_build: bool,
    host_env: Mapping[str, str] | None = None,
) -> tuple[EngineStep, str]:
    """Publish to the user's Netlify account. Returns (step, public_url).

    Same honesty as Cloudflare Pages: needs a built artifact directory. URL
    comes only from Netlify's deploy response — never constructed.
    """
    if not run_build:
        return (
            EngineStep(
                "host",
                "Netlify",
                "fail",
                "nothing was built — publishing needs run_build=true so there is "
                "an artifact to upload",
            ),
            "",
        )

    output_dir = (getattr(stack, "output_directory", "") or "").strip()
    if not output_dir:
        return (
            EngineStep(
                "host",
                "Netlify",
                "fail",
                "the detected stack has no output directory, so we do not know "
                "which folder to upload",
            ),
            "",
        )

    root = getattr(stack, "root_directory", "") or ""
    artifact = work_path / root / output_dir
    project = hostname.split(".")[0] if hostname else work_path.name

    adapter = netlify_adapter(host_env)
    result = adapter.deploy(artifact, project=project)
    if not result.ok:
        return EngineStep("host", "Netlify", "fail", result.detail), ""

    detail = result.detail
    if hostname:
        domain = adapter.attach_domain(project=project, hostname=hostname)
        if domain.ok:
            detail = f"{detail} · {domain.detail}"
        else:
            records = "; ".join(
                f"{r['type']} {r['name']} -> {r['value']}" for r in domain.required_records
            )
            detail = f"{detail} · {domain.detail}{f' [{records}]' if records else ''}"

    return EngineStep("host", "Netlify", "pass", detail), result.url


def _host_vps_ssh(
    *,
    work_path: Path,
    stack: Any,
    hostname: str,
    vps_host: str,
    ship_env: Mapping[str, str] | None = None,
    host_env: Mapping[str, str] | None = None,
) -> tuple[EngineStep, str]:
    """Run the project on the user's own box. Returns (step, public_url).

    This is the only target where OpenVault does the hosting work itself:
    install Docker + Caddy, build, run replicas, load-balance, TLS. A missing
    server address is ``pending`` (the user has nothing to deploy to yet), not
    ``fail`` — everything after that is a real failure with a real reason.
    """
    label = f"Your VPS {vps_host}" if vps_host else "Your VPS"
    if not vps_host:
        return (
            EngineStep(
                "host",
                "Your VPS",
                "pending",
                "no server address yet — rent a VPS (Hetzner CX22 and up is enough), "
                "put your SSH key on it, then set it here. No URL until it deploys.",
            ),
            "",
        )

    project = remote_project_name(hostname=hostname, project_path=str(work_path))
    adapter = vps_ssh_adapter(host_env, vps_host=vps_host, stack=stack)
    result = adapter.deploy(
        work_path,
        project=project,
        hostname=hostname,
        env=dict(ship_env or {}),
    )
    delivered = list(result.env_delivered)
    if not result.ok:
        return EngineStep("host", label, "fail", result.detail, delivered), ""

    detail = result.detail
    if hostname:
        domain = adapter.attach_domain(project=project, hostname=hostname)
        if not domain.ok:
            records = "; ".join(
                f"{r['type']} {r['name']} -> {r['value']}" for r in domain.required_records
            )
            detail = f"{detail} · {domain.detail}{f' [{records}]' if records else ''}"

    return EngineStep("host", label, "pass", detail, delivered), result.url


_HOST_TITLES: dict[str, str] = {
    "spaceship_ftp": "Spaceship FTP",
    "cloudflare_pages": "Cloudflare Pages",
    "coolify": "Coolify",
    "netlify": "Netlify",
    "vps_ssh": "Your VPS",
    "aws_guide": "AWS teach plan",
    "local_demo": "Local demo",
}


def run_ship_engine(
    *,
    target: ShipTarget,
    project_path: str = "",
    github_url: str = "",
    hostname: str = "",
    vps_host: str = "",
    cloud_tier: str = "low",
    monthly_cap_usd: float | None = None,
    run_build: bool = False,
    prefer_remote_openship: bool = False,
    ship_env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """One-stop ship — FreeBuild concept in-process.

    ``prefer_remote_openship`` is accepted so old clients do not 422, then
    ignored. Vendor OpenShip is not a product path (DR-0003).

    Raises :class:`DeployInProgressError` when the same project is already being
    deployed. ``/api/ship/engine`` is a sync endpoint, so FastAPI runs it in a
    threadpool and two clients really can be inside this function at once.
    """
    with project_deploy_lock(
        deploy_key(
            target=target,
            project_path=project_path,
            hostname=hostname,
            vps_host=vps_host,
            github_url=github_url,
        )
    ):
        return _run_ship_engine_locked(
            target=target,
            project_path=project_path,
            github_url=github_url,
            hostname=hostname,
            vps_host=vps_host,
            cloud_tier=cloud_tier,
            monthly_cap_usd=monthly_cap_usd,
            # Pass the caller's value through; the target-derived decision
            # happens inside, where the detected stack is known.
            run_build=run_build,
            prefer_remote_openship=prefer_remote_openship,
            ship_env=ship_env,
        )


def _run_ship_engine_locked(
    *,
    target: ShipTarget,
    project_path: str = "",
    github_url: str = "",
    hostname: str = "",
    vps_host: str = "",
    cloud_tier: str = "low",
    monthly_cap_usd: float | None = None,
    run_build: bool = False,
    prefer_remote_openship: bool = False,
    ship_env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """The engine proper. Only ``run_ship_engine`` may call this — it holds the lock."""
    # Host credentials (Cloudflare token, FTP password, VPS key) authenticate
    # the deploy. They never ride along as the deployed app's environment.
    host_env = {k: v for k, v in (ship_env or {}).items() if k in HOST_ENV_LABELS}
    ship_env = {k: v for k, v in (ship_env or {}).items() if k not in HOST_ENV_LABELS}
    budget = load_bill_budget()
    if monthly_cap_usd is not None:
        from openmw.openvault.ship.cloud_targets import BillBudget, save_bill_budget

        budget = save_bill_budget(
            BillBudget(
                monthly_cap_usd=float(monthly_cap_usd),
                spent_usd_estimate=budget.spent_usd_estimate,
                soft_warn_pct=budget.soft_warn_pct,
                hard_stop=budget.hard_stop,
            )
        )
    if budget.to_dict().get("blocked") and target != "local_demo":
        return {
            "ok": False,
            "error": "monthly bill cap exceeded",
            "budget": budget.to_dict(),
        }

    steps: list[EngineStep] = []
    work_path = project_path
    gh_url = github_url.strip()

    # 1) Resolve source
    if gh_url and not work_path:
        steps.append(EngineStep("source", "Resolve GitHub source", "running", gh_url))
        inspected = inspect_github_url(gh_url)
        if not inspected.get("ok"):
            steps[-1].status = "fail"
            steps[-1].detail = str(inspected.get("error"))
            dep = _finish(steps, target, "", hostname, gh_url)
            return {"ok": False, "deployment": dep.to_dict()}
        clone = ensure_local_clone(gh_url)
        if not clone.get("ok"):
            steps[-1].status = "fail"
            steps[-1].detail = str(clone.get("error") or clone.get("detail"))
            dep = _finish(steps, target, "", hostname, gh_url)
            return {"ok": False, "deployment": dep.to_dict(), "clone": clone}
        work_path = str(clone["path"])
        steps[-1].status = "pass"
        steps[-1].detail = f"{clone.get('action')} → {work_path}"
    elif work_path:
        inspected = inspect_folder(work_path)
        steps.append(
            EngineStep(
                "source",
                "Resolve folder source",
                "pass" if inspected.get("ok") else "fail",
                work_path,
            )
        )
        if not inspected.get("ok"):
            dep = _finish(steps, target, work_path, hostname, gh_url)
            return {"ok": False, "deployment": dep.to_dict()}
    else:
        steps.append(EngineStep("source", "Resolve source", "fail", "need folder or github_url"))
        dep = _finish(steps, target, "", hostname, gh_url)
        return {"ok": False, "deployment": dep.to_dict()}

    stack = detect_project(work_path)
    cicd = detect_cicd(work_path)
    steps.append(
        EngineStep(
            "detect",
            "Stack detection",
            "pass" if stack.primary != "unknown" else "fail",
            f"{stack.primary} conf={stack.confidence:.2f}",
        )
    )
    steps.append(
        EngineStep(
            "cicd",
            "CI/CD scan",
            "pass" if cicd.status == "present" else "pending",
            f"{cicd.status}: {', '.join(cicd.detected) or 'suggest workflow'}",
        )
    )

    blueprint = build_ship_blueprint(
        target=target,
        project_path=work_path,
        hostname=hostname,
        github_url=gh_url,
        vps_host=vps_host,
        cloud_tier=cloud_tier,
        monthly_cap_usd=monthly_cap_usd,
    )
    domain = build_domain_guide(hostname) if hostname else build_domain_guide("")
    steps.append(
        EngineStep(
            "domain",
            "Domain / DNS teach",
            "pass" if hostname and "." in hostname else "pending",
            f"apex={domain.apex}" if hostname else "set hostname",
        )
    )

    if prefer_remote_openship:
        log.info("prefer_remote_openship_ignored")

    # Whether a build has to happen HERE is a property of the target, not of
    # whichever caller happened to build the request. one-press hardcoded
    # run_build=False, so Cloudflare Pages and Netlify could never finish
    # through it: their deploy needs a directory that nothing had produced.
    # An explicit run_build=True still forces a build for targets that do not
    # need one (useful to surface build errors before shipping).
    from openmw.openvault.ship.hosts import needs_local_build

    build_here = run_build or needs_local_build(target)

    # Local build (off unless this target needs an artifact from this machine)
    local_build = build_commands(stack)
    if build_here and local_build:
        steps.append(EngineStep("build", "Local build", "running", " -> ".join(local_build)))
        # Detected commands belong to stack.root_directory — in a monorepo that
        # is the sub-app, not the repo root.
        ok_b, detail = _run_build(local_build, Path(work_path, stack.root_directory))
        steps[-1].status = "pass" if ok_b else "fail"
        steps[-1].detail = detail
    elif build_here:
        steps.append(
            EngineStep(
                "build",
                "Build plan",
                "pass",
                "no compile step - artifact is the project folder",
            )
        )
    else:
        steps.append(
            EngineStep(
                "build",
                "Build plan",
                "pass" if stack.suggested_build else "fail",
                " → ".join(stack.suggested_build) if stack.suggested_build else "unknown stack",
            )
        )

    # Target-specific closing step.
    # Honesty rule: never invent a live-looking host URL. Only real adapters
    # (Spaceship FTP, Cloudflare Pages, Coolify, Netlify, or a remote FreeBuild
    # response that already carries an observed URL) may set public_url.
    public = ""
    dep_mode = "local_engine"
    # A failed detect or local build stops here. The host step would otherwise
    # upload whatever stale output directory is on disk (or, for Spaceship FTP,
    # the project folder) and the record would say "failed" about a site that
    # had just changed.
    blocker = next(
        (
            s
            for s in steps
            if s.status == "fail"
            and (s.id == "detect" or (s.id == "build" and s.title == "Local build"))
        ),
        None,
    )
    if blocker is not None:
        what = "build" if blocker.id == "build" else "stack detection"
        steps.append(
            EngineStep(
                "host",
                _HOST_TITLES.get(target, "Host"),
                "skipped",
                f"{what} failed: nothing was published",
            )
        )
    elif target == "spaceship_ftp":
        step, public = _host_spaceship_ftp(
            work_path=Path(work_path),
            stack=stack,
            hostname=hostname,
            ship_env=ship_env,
            host_env=host_env,
        )
        steps.append(step)
        if step.status == "pass" and public:
            dep_mode = "live"
        elif step.status == "pass" and not public:
            steps[-1] = EngineStep(
                "host",
                "Spaceship FTP",
                "fail",
                "deploy reported success but no observed public URL - refusing to invent one",
                step.env_delivered,
            )
            public = ""
    elif target == "cloudflare_pages":
        # Requires a real build — nothing to upload otherwise.
        step, public = _host_cloudflare_pages(
            work_path=Path(work_path),
            stack=stack,
            hostname=hostname,
            run_build=build_here,
            host_env=host_env,
        )
        steps.append(step)
        if step.status == "pass" and public:
            dep_mode = "live"
        elif step.status == "pass" and not public:
            # Adapter contract: success without an observed URL is a failure.
            steps[-1] = EngineStep(
                "host",
                "Cloudflare Pages",
                "fail",
                "deploy reported success but no observed pages.dev URL — refusing to invent one",
            )
            public = ""
    elif target == "coolify":
        step, public = _host_coolify(
            work_path=Path(work_path),
            hostname=hostname,
            host_env=host_env,
        )
        steps.append(step)
        if step.status == "pass" and public:
            dep_mode = "live"
        elif step.status == "pass" and not public:
            steps[-1] = EngineStep(
                "host",
                "Coolify",
                "fail",
                "deploy reported success but no observed Coolify URL — refusing to invent one",
            )
            public = ""
    elif target == "netlify":
        step, public = _host_netlify(
            work_path=Path(work_path),
            stack=stack,
            hostname=hostname,
            run_build=build_here,
            host_env=host_env,
        )
        steps.append(step)
        if step.status == "pass" and public:
            dep_mode = "live"
        elif step.status == "pass" and not public:
            steps[-1] = EngineStep(
                "host",
                "Netlify",
                "fail",
                "deploy reported success but no observed Netlify URL — refusing to invent one",
            )
            public = ""
    elif target == "vps_ssh":
        step, public = _host_vps_ssh(
            work_path=Path(work_path),
            stack=stack,
            hostname=hostname,
            vps_host=vps_host,
            ship_env=ship_env,
            host_env=host_env,
        )
        steps.append(step)
        if step.status == "pass" and public:
            dep_mode = "live"
        elif step.status == "pass" and not public:
            steps[-1] = EngineStep(
                "host",
                "Your VPS",
                "fail",
                "deploy reported success but no observed URL — refusing to invent one",
                step.env_delivered,
            )
            public = ""
        else:
            dep_mode = "guide" if step.status == "pending" else "local_engine"
    elif target == "aws_guide":
        steps.append(
            EngineStep(
                "host",
                "AWS teach plan",
                "pass",
                "S3+CloudFront+ALB+Lambda/Fargate+Budgets — see blueprint.aws_plan "
                "(teach-only; no live host URL)",
            )
        )
        dep_mode = "guide"
    else:
        steps.append(
            EngineStep(
                "host",
                "Local demo",
                "simulated",
                "non-production simulate — no public URL",
            )
        )
        dep_mode = "simulated"

    status_name, ready = classify_deployment(steps, mode=dep_mode, public_url=public)
    dep = ShipDeployment(
        deployment_id=uuid.uuid4().hex[:12],
        target=target,
        project_path=work_path,
        hostname=hostname,
        github_url=gh_url,
        steps=steps,
        stack=stack.to_dict(),
        cicd=cicd.to_dict(),
        blueprint=blueprint,
        ready=ready,
        status=status_name,
        public_url=public,
        mode=dep_mode,
    )
    save_deployment(dep)
    log.info(
        "ship_engine_run",
        deployment_id=dep.deployment_id,
        target=target,
        ready=ready,
        status=status_name,
    )
    out: dict[str, Any] = {"ok": ready, "deployment": dep.to_dict()}
    # AWS skill pointer
    out["aws_skill"] = {
        "vendor": "vendor/awslabs-agent-plugins/plugins/deploy-on-aws/skills",
        "skills": ["deploy", "aws-architecture-diagram", "elastic-beanstalk"],
        "mcp_hint": "Configure awsiac / awsknowledge / awspricing MCP in Cursor for IaC+pricing",
    }
    return out


def _finish(
    steps: list[EngineStep],
    target: ShipTarget,
    project_path: str,
    hostname: str,
    github_url: str,
) -> ShipDeployment:
    dep = ShipDeployment(
        deployment_id=uuid.uuid4().hex[:12],
        target=target,
        project_path=project_path,
        hostname=hostname,
        github_url=github_url,
        steps=steps,
        ready=False,
    )
    save_deployment(dep)
    return dep
