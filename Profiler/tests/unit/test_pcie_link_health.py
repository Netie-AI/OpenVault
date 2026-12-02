"""PCIe link health probe unit tests."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

from nvme_profiler.pcie_link_health import (
    PcieLinkHealthReport,
    parse_lspci_verbose,
    probe_pcie_link_health,
)

_FIXTURE = Path(__file__).resolve().parent.parent / "fixtures" / "lspci_vv_sample.txt"


def test_parse_lspci_fixture_extracts_lnksta_and_aer() -> None:
    text = _FIXTURE.read_text(encoding="utf-8")
    devices = parse_lspci_verbose(text)
    assert len(devices) == 2

    bridge = devices[0]
    assert bridge.bdf == "0000:00:06.0"
    assert bridge.link_speed == "16GT/s"
    assert bridge.link_width == "x4"
    assert any("AERCap" in line for line in bridge.aer_lines)

    nvme = devices[1]
    assert nvme.bdf == "0000:01:00.0"
    assert "NVMe" in nvme.description
    assert nvme.link_speed == "8GT/s"
    assert nvme.link_width == "x2"
    assert any("AERCorrectable" in line for line in nvme.aer_lines)


def test_parse_empty_lspci_returns_no_devices() -> None:
    assert parse_lspci_verbose("") == []
    assert parse_lspci_verbose("   \n") == []


def test_probe_when_lspci_missing_does_not_claim_link() -> None:
    with patch("nvme_profiler.pcie_link_health.shutil.which", return_value=None):
        report = probe_pcie_link_health()
    assert report == PcieLinkHealthReport(available=False, devices=[])
    assert all(d.link_speed is None and d.link_width is None for d in report.devices)
