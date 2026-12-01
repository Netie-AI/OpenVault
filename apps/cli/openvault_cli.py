#!/usr/bin/env python3
"""OpenVault CLI - run the real app stack (apps/web + custody API).

  openvault up          # OpenMW custody API (:5000) + Next OpenVault app (:3010) + browser
  openvault app         # Electron desktop shell -> wraps the same two processes
  openvault grant request --client MyApp   # other local app: wait for Grant
  openvault home pack                      # sealed home zip for another laptop you own
  openvault home unpack ZIP --to DIR       # restore that zip (passphrase unseal there)
  openvault doctor      # environment preflight (filesystem, node, npm, ports)
  openvault doctor      # environment preflight (filesystem, node, npm, ports)
  openvault add PROVIDER  # catalog id; key from hidden prompt or stdin only
  openvault demo        # mock-health demo: API + app + open browser
  openvault demo-path   # scripted vault->FreeRoute refuse->ship allow->deny (mocks only)

Topology is deliberately two processes. The vendor trees under ``vendor/`` are
upstream *sources we copied from*, not services we run.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path


def ensure_utf8_stdio() -> None:
    """Make stdout/stderr survive a console that is not UTF-8.

    R-0012 has two halves and this repo only had the fragile one. Substituting
    plain characters holds exactly as long as nobody types an em dash again,
    and it cannot protect text produced elsewhere and printed through here.

    The failure it prevents: spawned by a launcher with redirected or detached
    stdout on Windows, Python picks the ANSI codepage (cp1252). One
    unencodable character then raises UnicodeEncodeError at the print, and the
    process dies before doing any work - which is how the demo stack came up
    without its custody API and failed downstream with an unrelated-looking
    error about /keys/services.

    ``errors="replace"`` is deliberate: a stray character should degrade to a
    question mark, never take the process down. Called before argparse, since
    --help renders the module docstring.
    """
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:  # not a TextIOWrapper (captured, or replaced)
            continue
        # A stream that refuses reconfiguration is not worth dying over - the
        # whole point of this function is that output can never be fatal.
        with contextlib.suppress(ValueError, OSError):
            reconfigure(encoding="utf-8", errors="replace")


ROOT = Path(__file__).resolve().parents[2]
OPENMW = ROOT / "OpenMW"
WEB = ROOT / "apps" / "web"
SHELL = ROOT / "apps" / "shell"


def _home_dir() -> Path:
    """The vault home this launcher and its children will agree on."""
    return Path(os.environ.get("OPENVAULT_HOME", str(ROOT / ".openvault")))


def _resolve_port(service_key: str, env_var: str, default: int) -> int:
    """Environment, then the operator's saved choice, then the default.

    Deliberately a small duplicate of openmw.openvault.ports.resolve_port:
    this launcher runs on the system Python and cannot import the OpenMW
    package. The two are kept in step by
    tests/test_ports.py::test_the_launcher_resolver_agrees_with_the_package,
    so the duplication is a gated invariant rather than a drift risk.
    """
    from_env = os.environ.get(env_var, "").strip()
    if from_env:
        try:
            return int(from_env)
        except ValueError:
            pass
    saved = _home_dir() / "ports.json"
    if saved.is_file():
        try:
            data = json.loads(saved.read_text(encoding="utf-8"))
            value = (data.get("ports") or {}).get(service_key)
            if value is not None:
                return int(value)
        except (OSError, ValueError, TypeError):
            pass
    return default


API_PORT = _resolve_port("api", "OPENVAULT_API_PORT", 5000)
WEB_PORT = _resolve_port("web", "OPENVAULT_WEB_PORT", 3010)

# Keep in step with openmw.openvault.vault.key_add._SAFE_PROVIDER_ID.
_SAFE_PROVIDER_ID = re.compile(r"[a-z0-9_]{1,32}\Z")
_ARGV_KEY_ERROR = (
    "refusing a key passed on the command line; paste it at the hidden prompt or pipe it on stdin"
)


def refuse_add_command_line(argv: list[str]) -> int | None:
    """Refuse `add` when a key was passed in argv. Never echo that key.

    Returns an exit code when the command must stop, or None to keep parsing.
    """
    if not argv or argv[0] != "add":
        return None
    rest = argv[1:]
    providers = [item for item in rest if item not in ("-h", "--help")]
    unsafe = [item for item in providers if _SAFE_PROVIDER_ID.fullmatch(item) is None]
    if unsafe or len(providers) > 1:
        print(_ARGV_KEY_ERROR, file=sys.stderr)
        return 2
    return None


def _wait(url: str, timeout: float = 60.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            urllib.request.urlopen(url, timeout=2)
            return True
        except Exception:
            time.sleep(0.5)
    return False


def _html_ready(url: str, timeout: float = 3.0) -> bool:
    """True only when the URL returns real HTML, not a TCP bind or Compiling page.

    Next 16 Turbopack on this volume panics, then keeps :3010 listening while
    document requests hang or stick on 'Compiling...'. urlopen success is not
    enough: a 200 JSON healthz or a compiling overlay must not count as up.
    """
    try:
        req = urllib.request.Request(url, headers={"Accept": "text/html"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            status = int(getattr(resp, "status", 200) or 200)
            ctype = (resp.headers.get("Content-Type") or "").lower()
            body = resp.read(8192).decode("utf-8", errors="replace")
    except Exception:
        return False
    if status != 200 or "text/html" not in ctype:
        return False
    lowered = body.lower()
    if "compiling" in lowered and ("proxy" in lowered or "please wait" in lowered):
        return False
    return "<html" in lowered


def _wait_html(url: str, timeout: float = 120.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if _html_ready(url):
            return True
        time.sleep(0.5)
    return False


def _port_busy(port: int) -> bool:
    with socket.socket() as s:
        s.settimeout(0.4)
        return s.connect_ex(("127.0.0.1", port)) == 0


def _popen(
    args: list[str],
    cwd: Path,
    env: dict | None = None,
    *,
    log_path: Path | None = None,
    detach: bool = False,
) -> subprocess.Popen:
    e = os.environ.copy()
    if env:
        e.update(env)
    creationflags = 0
    if detach and os.name == "nt":
        # Cursor/agent shells die and take children with them. A new process
        # group keeps `next start` serving after the launcher is torn down.
        creationflags = subprocess.CREATE_NEW_PROCESS_GROUP | getattr(
            subprocess, "DETACHED_PROCESS", 0
        )
    extra: dict = {"creationflags": creationflags} if creationflags else {}
    if log_path is not None:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_f = open(log_path, "w", encoding="utf-8")  # noqa: SIM115
        return subprocess.Popen(
            args,
            cwd=str(cwd),
            env=e,
            stdout=log_f,
            stderr=subprocess.STDOUT,
            **extra,
        )
    return subprocess.Popen(
        args,
        cwd=str(cwd),
        env=e,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        **extra,
    )


def _npm() -> str:
    return shutil.which("npm") or ("npm.cmd" if os.name == "nt" else "npm")


def _ensure_web_deps() -> None:
    if (WEB / "node_modules" / "next").is_dir():
        return
    print(f"Installing {WEB} dependencies (npm)...")
    subprocess.check_call([_npm(), "install", "--no-audit", "--no-fund"], cwd=str(WEB))


class PortBlockedError(Exception):
    """A foreign application holds a port the stack needs."""


def _port_owner_report(env: dict[str, str]) -> tuple[int, str]:
    """Ask OpenMW who holds the stack ports. Returns (exit code, output).

    Shelling out rather than importing: this launcher runs on the system
    Python, where psutil is not guaranteed, while OpenMW already declares it.
    One implementation, in the package that owns the vault.
    """
    uv = shutil.which("uv") or str(Path.home() / ".local" / "bin" / "uv.exe")
    try:
        proc = subprocess.run(
            [uv, "run", "--no-sync", "openmw", "ports"],
            cwd=str(OPENMW),
            env={**os.environ, **env},
            capture_output=True,
            text=True,
            timeout=60,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return (0, f"(could not check port owners: {exc})")
    return (proc.returncode, (proc.stdout or "") + (proc.stderr or ""))


def _start_api(env: dict[str, str], *, mock_health: bool = False) -> subprocess.Popen | None:
    if _port_busy(API_PORT):
        # Something is on the port. Reusing our own already-running server is
        # legitimate work; adopting a stranger's is how the console ends up
        # talking to a server that is not ours - or to another stack pointed at
        # a different vault. Find out which before deciding.
        code, report = _port_owner_report(env)
        if code != 0:
            raise PortBlockedError(report.rstrip())
        print(f"Custody API already listening on :{API_PORT} - reusing it.")
        return None
    uv = shutil.which("uv") or str(Path.home() / ".local" / "bin" / "uv.exe")
    # --no-sync avoids Windows file locks on openmw.exe during rebuild mid-flight.
    args = [
        uv,
        "run",
        "--no-sync",
        "openmw",
        "console",
        "--host",
        "127.0.0.1",
        "--port",
        str(API_PORT),
        "--cortex-url",
        env["CORTEX_URL"],
        "--openide-url",
        env["OPENIDE_URL"],
        "--no-open-browser",
    ]
    if mock_health:
        args.append("--mock-health")
    log_path = Path(env["OPENVAULT_HOME"]) / "logs" / "console.up.log"
    print(f"Custody API log -> {log_path}")
    return _popen(args, OPENMW, env, log_path=log_path)


def _start_web(
    env: dict[str, str], *, prod: bool = False, force_dev: bool = False
) -> subprocess.Popen:
    _ensure_web_deps()
    build_id = WEB / ".next" / "BUILD_ID"
    # Turbopack (`next dev` default) panics on this exFAT volume and leaves
    # :3010 bound with no HTML. Prefer `next start` when a build exists.
    # `dev` in package.json is webpack-only. `--dev` forces that path.
    if force_dev:
        script = "dev"
    elif prod or build_id.is_file():
        script = "start"
    else:
        script = "dev"
    # Log to a file like the API child does. Without this the web server's
    # stdout and stderr went to DEVNULL, so `next start` failing with "Could
    # not find a production build" left no trace anywhere, and the user was
    # told to run `openvault doctor` - which did not check for a build either.
    log_path = Path(env["OPENVAULT_HOME"]) / "logs" / "web.up.log"
    print(f"Web app log -> {log_path} ({script})")
    return _popen(
        [_npm(), "run", script],
        WEB,
        {**env, "PORT": str(WEB_PORT)},
        log_path=log_path,
        detach=True,
    )


def _base_env() -> dict[str, str]:
    home = os.environ.get("OPENVAULT_HOME", str(ROOT / ".openvault"))
    return {
        "OPENVAULT_HOME": home,
        "OPENVAULT_APP_URL": f"http://127.0.0.1:{WEB_PORT}/",
        "CORTEX_URL": os.environ.get("CORTEX_URL", "http://127.0.0.1:8010"),
        "OPENIDE_URL": os.environ.get("OPENIDE_URL", "http://127.0.0.1:8765"),
        "PATH": os.environ.get("PATH")
        or next((v for k, v in os.environ.items() if k.upper() == "PATH"), ""),
    }


def cmd_add(args: argparse.Namespace) -> int:
    """Test a catalog provider key, then store it in the one existing vault.

    The key is not an argument. The child reads a hidden prompt or stdin.
    """
    provider = str(args.provider)
    if _SAFE_PROVIDER_ID.fullmatch(provider) is None:
        print(_ARGV_KEY_ERROR, file=sys.stderr)
        return 2
    uv = shutil.which("uv")
    if not uv:
        print("uv is required to run openvault add", file=sys.stderr)
        return 1
    cmd = [
        uv,
        "run",
        "--no-sync",
        "python",
        "-m",
        "openmw.openvault.vault.key_add",
        provider,
    ]
    return subprocess.call(cmd, cwd=str(OPENMW))


def cmd_doctor(_: argparse.Namespace) -> int:
    ok = True

    def line(label: str, value: str, good: bool = True) -> None:
        nonlocal ok
        if not good:
            ok = False
        print(f"  {'OK ' if good else 'FAIL'}  {label:<22} {value}")

    print("OpenVault doctor\n")
    print(" paths")
    line("repo root", str(ROOT), ROOT.is_dir())
    line("OpenMW", str(OPENMW), OPENMW.is_dir())
    line("apps/web", str(WEB), (WEB / "package.json").is_file())

    print(" toolchain")
    node = shutil.which("node")
    line("node", node or "not found", bool(node))
    npm = shutil.which("npm")
    line("npm", npm or "not found", bool(npm))
    line(
        "web node_modules",
        "present" if (WEB / "node_modules" / "next").is_dir() else "missing - run `openvault up`",
        (WEB / "node_modules" / "next").is_dir(),
    )

    print(" filesystem")
    if os.name == "nt":
        drive = str(ROOT.drive).rstrip(":") or "C"
        try:
            fs = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    f"(Get-Volume -DriveLetter {drive}).FileSystemType",
                ],
                capture_output=True,
                text=True,
                timeout=20,
            ).stdout.strip()
        except Exception:
            fs = "unknown"
        note = (
            "npm only - no hardlinks/symlinks, bun & pnpm cannot install here"
            if fs.upper() == "EXFAT"
            else ""
        )
        line("volume", f"{drive}: {fs} {note}".rstrip(), True)

    build_id = WEB / ".next" / "BUILD_ID"
    line(
        "web prod build",
        "present" if build_id.is_file() else "missing - `--prod` will fail, plain `up` is fine",
        True,
    )

    print(" ports")
    line(f"custody API :{API_PORT}", "listening" if _port_busy(API_PORT) else "free")
    web_busy = _port_busy(WEB_PORT)
    web_html = _html_ready(f"http://127.0.0.1:{WEB_PORT}/") if web_busy else False
    if web_busy and not web_html:
        line(
            f"web app :{WEB_PORT}",
            "LISTENING but not HTML (wedged Next) - stop the occupant",
            False,
        )
    else:
        line(f"web app :{WEB_PORT}", "HTML" if web_html else "free")

    print("\n" + ("All good." if ok else "Some checks failed - see FAIL lines above."))
    return 0 if ok else 1


def _run_stack(args: argparse.Namespace, *, mock_health: bool, open_browser: bool) -> int:
    procs: list[subprocess.Popen] = []
    env = _base_env()
    try:
        api = _start_api(env, mock_health=mock_health)
    except PortBlockedError as blocked:
        print(str(blocked))
        return 1
    if api is not None:
        procs.append(api)
    if not _wait(f"http://127.0.0.1:{API_PORT}/api/healthz", 90):
        print("Custody API did not come up. Run `openvault doctor`.")
        log_path = Path(env["OPENVAULT_HOME"]) / "logs" / "console.up.log"
        if log_path.is_file():
            print(f"--- last 40 lines of {log_path} ---")
            try:
                lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
                print("\n".join(lines[-40:]))
            except OSError as exc:
                print(f"(could not read log: {exc})")
        for p in procs:
            p.terminate()
        return 1

    web_url = f"http://127.0.0.1:{WEB_PORT}/"
    if _port_busy(WEB_PORT):
        if _html_ready(web_url):
            print(f"Web app already serving HTML on :{WEB_PORT} - reusing it.")
        else:
            print(
                f"Port :{WEB_PORT} is bound but not serving HTML "
                "(wedged Next / Compiling proxy). Stop that process, then retry."
            )
            for p in procs:
                p.terminate()
            return 1
    else:
        procs.append(
            _start_web(
                env,
                prod=getattr(args, "prod", False),
                force_dev=getattr(args, "dev", False),
            )
        )

    print(f"OpenVault API  http://127.0.0.1:{API_PORT}/")
    print(f"OpenVault App  http://127.0.0.1:{WEB_PORT}/   <- use this")
    if not _wait_html(web_url, 180):
        print("Web app did not serve HTML within 180s.")
        web_log = Path(env["OPENVAULT_HOME"]) / "logs" / "web.up.log"
        if web_log.is_file():
            print(f"--- last 40 lines of {web_log} ---")
            try:
                lines = web_log.read_text(encoding="utf-8", errors="replace").splitlines()
                print("\n".join(lines[-40:]))
            except OSError as exc:
                print(f"(could not read log: {exc})")
        if getattr(args, "prod", False) and not (WEB / ".next" / "BUILD_ID").is_file():
            print(
                "\n--prod runs `next start`, which needs a production build that does "
                "not exist here.\nRun:  npm --prefix apps/web run build   (or drop --prod)"
            )
        for p in procs:
            p.terminate()
        return 1
    print("Ready.")
    if open_browser:
        webbrowser.open(f"http://127.0.0.1:{WEB_PORT}/")

    try:
        while True:
            time.sleep(2)
            if any(p.poll() is not None for p in procs):
                break
    except KeyboardInterrupt:
        pass
    for p in procs:
        p.terminate()
    return 0


def cmd_up(args: argparse.Namespace) -> int:
    open_browser = not getattr(args, "no_open_browser", False)
    return _run_stack(args, mock_health=False, open_browser=open_browser)


def cmd_demo(args: argparse.Namespace) -> int:
    """Demo mode: mock device health so the UI always has numbers to show."""
    print("Demo mode - mock health devices, live vault/ship/gate APIs.")
    open_browser = not getattr(args, "no_open_browser", False)
    return _run_stack(args, mock_health=True, open_browser=open_browser)


def cmd_demo_path(args: argparse.Namespace) -> int:
    """Auto-safe one-seat path: vault -> FreeRoute refuse -> ship allow -> gate deny.

    In-process mocks/simulate only. Does not start the UI stack and does not
    claim HT1-HT5. See docs/ONE_SEAT_DEMO.md.
    """
    uv = shutil.which("uv") or str(Path.home() / ".local" / "bin" / "uv.exe")
    script = OPENMW / "scripts" / "one_seat_demo.py"
    cmd = [uv, "run", "--no-sync", "python", str(script)]
    if getattr(args, "out", None):
        cmd.extend(["--out", str(Path(args.out))])
    print("One-seat demo-path - mocks/simulate ONLY (no live hosts / paid keys).")
    return subprocess.call(cmd, cwd=str(OPENMW))


def cmd_home_pack(args: argparse.Namespace) -> int:
    """Zip the sealed home. Never decrypts. Passphrase-scrypt only."""
    cli_dir = str(Path(__file__).resolve().parent)
    if cli_dir not in sys.path:
        sys.path.insert(0, cli_dir)
    from vault_home_pack import PackError, pack_home

    home = _home_dir()
    dest = Path(args.out) if args.out else home.parent / "openvault-home.ovpack.zip"
    try:
        manifest = pack_home(home, dest)
    except PackError as exc:
        print(str(exc), file=sys.stderr)
        return int(exc.status)
    print(json.dumps(manifest, indent=2))
    return 0


def cmd_home_unpack(args: argparse.Namespace) -> int:
    cli_dir = str(Path(__file__).resolve().parent)
    if cli_dir not in sys.path:
        sys.path.insert(0, cli_dir)
    from vault_home_pack import PackError, unpack_home

    dest = Path(args.to)
    try:
        result = unpack_home(Path(args.zip), dest, force=bool(args.force))
    except PackError as exc:
        print(str(exc), file=sys.stderr)
        return int(exc.status)
    print(json.dumps(result, indent=2))
    print(
        "Set OPENVAULT_HOME to that folder, clone this repo, then openvault up. "
        "Unseal with the same passphrase. Passkey on the old laptop does not travel.",
        file=sys.stderr,
    )
    return 0


def cmd_secret_get(args: argparse.Namespace) -> int:
    """Thin HTTP retrieve. Never caches. Hard-denies payment_card / PAN."""
    cli_dir = str(Path(__file__).resolve().parent)
    if cli_dir not in sys.path:
        sys.path.insert(0, cli_dir)
    from secret_retrieve import RetrieveError, retrieve_secret

    # The retrieve client reads this path. It matches the home `openvault up` gives the API.
    if not (os.environ.get("OPENVAULT_ADMIN_TOKEN_PATH") or "").strip():
        os.environ["OPENVAULT_ADMIN_TOKEN_PATH"] = str(_admin_token_path())
    base = args.base_url or f"http://127.0.0.1:{API_PORT}"
    try:
        payload = retrieve_secret(base, args.target, kind_hint=args.kind)
    except RetrieveError as exc:
        print(str(exc), file=sys.stderr)
        return int(exc.status) if exc.status else 1
    # Agents parse stdout. Never write the secret to OPENVAULT_HOME.
    print(json.dumps(payload, indent=2))
    return 0


def cmd_secret_list(args: argparse.Namespace) -> int:
    """Masked password/TOTP chooser. Never cards. Never decrypts."""
    cli_dir = str(Path(__file__).resolve().parent)
    if cli_dir not in sys.path:
        sys.path.insert(0, cli_dir)
    from secret_retrieve import RetrieveError, list_secrets

    base = args.base_url or f"http://127.0.0.1:{API_PORT}"
    try:
        payload = list_secrets(base, kind_hint=args.kind, query=args.query)
    except RetrieveError as exc:
        print(str(exc), file=sys.stderr)
        return int(exc.status) if exc.status else 1
    print(json.dumps(payload, indent=2))
    return 0


def cmd_secret_migrate(args: argparse.Namespace) -> int:
    """Move SITE_/password hops into secrets. Lists first; moves only with --yes."""
    cli_dir = str(Path(__file__).resolve().parent)
    if cli_dir not in sys.path:
        sys.path.insert(0, cli_dir)
    from secret_retrieve import RetrieveError, migrate_site_passwords

    if not (os.environ.get("OPENVAULT_ADMIN_TOKEN_PATH") or "").strip():
        os.environ["OPENVAULT_ADMIN_TOKEN_PATH"] = str(_admin_token_path())
    base = args.base_url or f"http://127.0.0.1:{API_PORT}"
    try:
        payload = migrate_site_passwords(base, confirm=bool(args.yes))
    except RetrieveError as exc:
        print(str(exc), file=sys.stderr)
        return int(exc.status) if exc.status else 1
    print(json.dumps(payload, indent=2))
    if not args.yes and payload.get("count"):
        print("Dry run only. Re-run with --yes to move these.", file=sys.stderr)
    return 0


def cmd_app(_: argparse.Namespace) -> int:
    if not (SHELL / "node_modules").is_dir():
        subprocess.check_call([_npm(), "install", "--no-audit", "--no-fund"], cwd=str(SHELL))
    return subprocess.call([_npm(), "run", "dev"], cwd=str(SHELL))


def _admin_token_path() -> Path:
    override = (os.environ.get("OPENVAULT_ADMIN_TOKEN_PATH") or "").strip()
    if override:
        return Path(override).expanduser()
    return _home_dir() / "admin_token"


def _read_admin_token() -> str:
    """Admin credential from the 0600 file. Never from argv."""
    path = _admin_token_path()
    if not path.is_file():
        raise SystemExit(f"admin token file is missing: {path}")
    token = path.read_text(encoding="utf-8").strip()
    if not token:
        raise SystemExit(f"admin token file is empty: {path}")
    return token


def _url_needs_admin(url: str) -> bool:
    path = url.split("?", 1)[0]
    marker = path.find("://")
    if marker != -1:
        slash = path.find("/", marker + 3)
        path = path[slash:] if slash != -1 else "/"
    roots = (
        "/api/keys",
        "/api/keyvault",
        "/api/apikeys",
        "/api/secrets",
        "/api/vault",
        "/api/ship/github/pat",
        "/keys",
    )
    if any(path == root or path.startswith(root + "/") for root in roots):
        return True
    parts = [part for part in path.split("/") if part]
    return (
        len(parts) >= 4
        and parts[0] == "api"
        and parts[1] == "accounts"
        and parts[3] in {"keys", "cortex-key"}
    )


def _http_json(method: str, url: str, payload: dict | None = None) -> tuple[int, dict]:
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method)
    if payload is not None:
        req.add_header("Content-Type", "application/json")
    if _url_needs_admin(url):
        req.add_header("X-OpenVault-Admin", _read_admin_token())
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8") or "{}"
            return int(resp.status), json.loads(raw)
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8") if exc.fp else ""
        try:
            body = json.loads(raw) if raw else {"detail": str(exc)}
        except json.JSONDecodeError:
            body = {"detail": raw or str(exc)}
        return int(exc.code), body


def cmd_grant_request(args: argparse.Namespace) -> int:
    """Ask this laptop's OpenVault for an ov_ key, then wait for Grant."""
    base = args.base_url or f"http://127.0.0.1:{API_PORT}"
    code, started = _http_json(
        "POST",
        f"{base.rstrip('/')}/api/local/grants",
        {"client_name": args.client, "label": args.label or args.client},
    )
    if code != 200:
        print(json.dumps(started, indent=2), file=sys.stderr)
        return 1
    grant_id = started["grant_id"]
    print(f"Open OpenVault and Grant. Code {started['user_code']}")
    print(started.get("approve_url") or "")
    if not args.no_open:
        webbrowser.open(
            started.get("approve_url") or f"http://127.0.0.1:{WEB_PORT}/grant/{grant_id}"
        )
    deadline = time.time() + max(15, int(args.timeout))
    while time.time() < deadline:
        poll_code, body = _http_json("POST", f"{base.rstrip('/')}/api/local/grants/{grant_id}/poll")
        status = str(body.get("status") or "")
        if poll_code == 200 and body.get("token"):
            print(json.dumps(body, indent=2))
            return 0
        if status in ("denied", "expired", "missing"):
            print(json.dumps(body, indent=2), file=sys.stderr)
            return 1
        time.sleep(1)
    print("timed out waiting for Grant", file=sys.stderr)
    return 1


def main() -> int:
    ensure_utf8_stdio()
    refused = refuse_add_command_line(sys.argv[1:])
    if refused is not None:
        return refused
    parser = argparse.ArgumentParser(prog="openvault")
    sub = parser.add_subparsers(dest="cmd", required=True)

    up = sub.add_parser("up", help="Start custody API + OpenVault app + open browser")
    up.add_argument("--prod", action="store_true", help="serve the production build")
    up.add_argument(
        "--dev",
        action="store_true",
        help="force webpack next-dev even when a production build exists",
    )
    up.add_argument(
        "--no-open-browser",
        action="store_true",
        help="do not open http://127.0.0.1:3010/ after ready",
    )
    up.set_defaults(func=cmd_up)

    demo = sub.add_parser("demo", help="Full demo: mock health + API + app + browser")
    demo.add_argument("--prod", action="store_true", help="serve the production build")
    demo.add_argument(
        "--dev",
        action="store_true",
        help="force webpack next-dev even when a production build exists",
    )
    demo.add_argument(
        "--no-open-browser",
        action="store_true",
        help="do not open http://127.0.0.1:3010/ after ready",
    )
    demo.set_defaults(func=cmd_demo)

    demo_path = sub.add_parser(
        "demo-path",
        help="Scripted one-seat path (vault->FreeRoute refuse->ship allow->deny); mocks only",
    )
    demo_path.add_argument(
        "--out",
        help="JSON evidence path (default: OPENVAULT_HOME/one_seat_demo_evidence.json)",
    )
    demo_path.set_defaults(func=cmd_demo_path)

    sub.add_parser("app", help="Electron desktop shell").set_defaults(func=cmd_app)

    grant = sub.add_parser("grant", help="Ask the local OpenVault app to mint a key")
    grant_sub = grant.add_subparsers(dest="grant_cmd", required=True)
    grant_req = grant_sub.add_parser("request", help="Other app: wait until the human Grants")
    grant_req.add_argument("--client", required=True, help="Name shown on the Grant screen")
    grant_req.add_argument("--label", default="", help="Label stored on the issued key")
    grant_req.add_argument("--timeout", type=int, default=180)
    grant_req.add_argument("--no-open", action="store_true")
    grant_req.add_argument("--base-url", default=None)
    grant_req.set_defaults(func=cmd_grant_request)
    add = sub.add_parser(
        "add",
        help="Add a catalog provider key (hidden prompt or stdin; never argv or env)",
    )
    add.add_argument("provider", help="catalog provider id")
    add.set_defaults(func=cmd_add)
    sub.add_parser("doctor", help="Environment preflight").set_defaults(func=cmd_doctor)

    secret = sub.add_parser("secret", help="Agent retrieve: keys and site passwords (never cards)")
    secret_sub = secret.add_subparsers(dest="secret_cmd", required=True)
    secret_get = secret_sub.add_parser(
        "get", help="Reveal one API key or site password via loopback"
    )
    secret_get.add_argument(
        "target", help="secret/key id, exact label, or unique url/label substring"
    )
    secret_get.add_argument(
        "--kind",
        choices=("password", "key", "totp"),
        default=None,
        help="restrict lookup; payment_card is always denied",
    )
    secret_get.add_argument(
        "--base-url",
        default=None,
        help="custody API (default http://127.0.0.1:$OPENVAULT_API_PORT)",
    )
    secret_get.set_defaults(func=cmd_secret_get)

    secret_migrate = secret_sub.add_parser(
        "migrate",
        help="Move SITE_* / *_PASSWORD hops into secrets (lists first; --yes moves)",
    )
    secret_migrate.add_argument(
        "--yes", action="store_true", help="move them; without it this is a dry run"
    )
    secret_migrate.add_argument(
        "--base-url",
        default=None,
        help="custody API (default http://127.0.0.1:$OPENVAULT_API_PORT)",
    )
    secret_migrate.set_defaults(func=cmd_secret_migrate)

    secret_list = secret_sub.add_parser(
        "list", help="Masked site passwords and TOTP (never cards, never decrypts)"
    )
    secret_list.add_argument(
        "--kind",
        choices=("password", "totp"),
        default=None,
        help="restrict to one kind; payment_card is always omitted",
    )
    secret_list.add_argument(
        "--query",
        default=None,
        help="filter masked list by label, username, or url substring",
    )
    secret_list.add_argument(
        "--base-url",
        default=None,
        help="custody API (default http://127.0.0.1:$OPENVAULT_API_PORT)",
    )
    secret_list.set_defaults(func=cmd_secret_list)

    home_p = sub.add_parser("home", help="Carry a sealed vault home to another laptop you own")
    home_sub = home_p.add_subparsers(dest="home_cmd", required=True)
    home_pack = home_sub.add_parser(
        "pack",
        help="Zip OPENVAULT_HOME (passphrase-scrypt only; no CSV; no decrypt)",
    )
    home_pack.add_argument(
        "--out",
        default=None,
        help="zip path (default: sibling openvault-home.ovpack.zip)",
    )
    home_pack.set_defaults(func=cmd_home_pack)
    home_unpack = home_sub.add_parser("unpack", help="Restore a home pack zip")
    home_unpack.add_argument("zip", help="openvault-home.ovpack.zip")
    home_unpack.add_argument("--to", required=True, help="destination OPENVAULT_HOME")
    home_unpack.add_argument(
        "--force",
        action="store_true",
        help="overwrite an existing keys.db at --to",
    )
    home_unpack.set_defaults(func=cmd_home_unpack)

    args = parser.parse_args()
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
