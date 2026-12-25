"""Read-only PCIe link health probe via lspci (width, speed, AER)."""

from __future__ import annotations

import re
import shutil
import subprocess

import structlog
from pydantic import BaseModel, ConfigDict, Field

log = structlog.get_logger()

_LSPci_TIMEOUT_S = 30.0
_DEVICE_HEADER = re.compile(
    r"^([\da-f]{4}:[\da-f]{2}:[\da-f]{2}\.[\da-f]|[\da-f]{2}:[\da-f]{2}\.[\da-f])\s+(.+)$",
    re.IGNORECASE,
)
_LNKSTA_SPEED = re.compile(r"LnkSta:.*?\bSpeed\s+(\S+)", re.IGNORECASE)
_LNKSTA_WIDTH = re.compile(r"LnkSta:.*?\bWidth\s+(\S+)", re.IGNORECASE)
_AER_LINE = re.compile(r"\bAER", re.IGNORECASE)


class PcieDeviceLinkHealth(BaseModel):
    """Negotiated link and AER lines for one PCIe function from lspci -vv."""

    model_config = ConfigDict(frozen=True)

    bdf: str
    description: str = ""
    link_speed: str | None = None
    link_width: str | None = None
    aer_lines: list[str] = Field(default_factory=list)


class PcieLinkHealthReport(BaseModel):
    """Result of a PCIe link health probe (read-only observability)."""

    model_config = ConfigDict(frozen=True)

    available: bool
    devices: list[PcieDeviceLinkHealth] = Field(default_factory=list)


def parse_lspci_verbose(text: str) -> list[PcieDeviceLinkHealth]:
    """Parse ``lspci -D -vv`` (or similar) text into per-device link health records."""
    if not text.strip():
        return []

    devices: list[PcieDeviceLinkHealth] = []
    current_bdf: str | None = None
    current_desc = ""
    block_lines: list[str] = []

    def flush_block() -> None:
        nonlocal current_bdf, current_desc, block_lines
        if current_bdf is None:
            block_lines = []
            return
        link_speed: str | None = None
        link_width: str | None = None
        aer_lines: list[str] = []
        for line in block_lines:
            stripped = line.strip()
            if _AER_LINE.search(stripped):
                aer_lines.append(stripped)
            if link_speed is None:
                speed_match = _LNKSTA_SPEED.search(stripped)
                if speed_match is not None:
                    link_speed = speed_match.group(1)
            if link_width is None:
                width_match = _LNKSTA_WIDTH.search(stripped)
                if width_match is not None:
                    link_width = width_match.group(1)
        devices.append(
            PcieDeviceLinkHealth(
                bdf=current_bdf,
                description=current_desc,
                link_speed=link_speed,
                link_width=link_width,
                aer_lines=aer_lines,
            )
        )
        current_bdf = None
        current_desc = ""
        block_lines = []

    for line in text.splitlines():
        header = _DEVICE_HEADER.match(line)
        if header is not None:
            flush_block()
            current_bdf = header.group(1)
            current_desc = header.group(2).strip()
            block_lines = []
            continue
        if current_bdf is not None:
            block_lines.append(line)

    flush_block()
    return devices


def probe_pcie_link_health() -> PcieLinkHealthReport:
    """Probe PCIe link width, speed, and AER via lspci when available on PATH."""
    lspci = shutil.which("lspci")
    if lspci is None:
        log.debug("pcie_link_health_unavailable", reason="lspci_not_on_path")
        return PcieLinkHealthReport(available=False, devices=[])

    try:
        proc = subprocess.run(
            [lspci, "-D", "-vv"],
            capture_output=True,
            timeout=_LSPci_TIMEOUT_S,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        log.warning("pcie_link_health_probe_failed", error=str(exc))
        return PcieLinkHealthReport(available=False, devices=[])

    raw = (proc.stdout or b"") + (proc.stderr or b"")
    text = raw.decode(errors="replace").strip()
    if not text:
        log.debug("pcie_link_health_unavailable", reason="lspci_empty_output")
        return PcieLinkHealthReport(available=False, devices=[])

    devices = parse_lspci_verbose(text)
    log.info(
        "pcie_link_health_probe_complete",
        device_count=len(devices),
    )
    return PcieLinkHealthReport(available=True, devices=devices)
