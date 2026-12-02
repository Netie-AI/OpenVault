"""Windows storage inventory.

On win32 the native cfgmgr32 enumerator runs first. Any failure, an empty
native result, or a non-win32 host falls back to Get-PhysicalDisk.
"""

from __future__ import annotations

import json
import subprocess
import sys

import structlog

from nvme_sentinel.inventory.models import InventoryDevice
from nvme_sentinel.inventory.windows_native import (
    list_windows_devices_native,
    windows_inventory_device,
)

_LOG = structlog.get_logger()
_DEFAULT_LIST_TIMEOUT_S = 5.0


def list_windows_devices(*, timeout_s: float = _DEFAULT_LIST_TIMEOUT_S) -> list[InventoryDevice]:
    """Enumerate physical disks, preferring the native Win32 enumerator."""
    if sys.platform == "win32":
        try:
            native = list_windows_devices_native()
        except Exception as exc:
            _LOG.debug("win32_native_inventory_failed", error=str(exc))
            native = []
        if native:
            return native
    return _list_windows_devices_powershell(timeout_s=timeout_s)


def _list_windows_devices_powershell(*, timeout_s: float) -> list[InventoryDevice]:
    """Enumerate physical disks via Get-PhysicalDisk + partition drive letters."""
    ps = (
        "Get-PhysicalDisk | ForEach-Object { "
        "$d = $_; "
        "$letters = @(Get-Partition -DiskNumber $d.DeviceId -ErrorAction SilentlyContinue | "
        "Where-Object { $_.DriveLetter } | ForEach-Object { $_.DriveLetter + ':' }); "
        "[PSCustomObject]@{ "
        "DeviceId=$d.DeviceId; "
        "FriendlyName=$d.FriendlyName; "
        "Model=$d.Model; "
        "SerialNumber=$d.SerialNumber; "
        "Size=$d.Size; "
        "MediaType=$d.MediaType; "
        "BusType=$d.BusType; "
        "DriveLetters=($letters -join ',') "
        "} "
        "} | ConvertTo-Json -Compress"
    )
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-Command", ps],
            capture_output=True,
            text=True,
            timeout=timeout_s,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return []
    if result.returncode != 0 or not result.stdout.strip():
        return []

    raw = json.loads(result.stdout)
    if isinstance(raw, dict):
        raw = [raw]

    devices: list[InventoryDevice] = []
    for row in raw:
        if not isinstance(row, dict):
            continue
        disk_id = row.get("DeviceId")
        if disk_id is None:
            continue
        letters_raw = str(row.get("DriveLetters") or "")
        letters = [part.strip() for part in letters_raw.split(",") if part.strip()]
        bus = str(row.get("BusType") or "")
        media = str(row.get("MediaType") or "")
        model = str(row.get("Model") or row.get("FriendlyName") or "")
        size_val = row.get("Size")
        size_bytes: int | None = None
        if size_val is not None:
            try:
                size_bytes = int(size_val)
            except (TypeError, ValueError):
                size_bytes = None
        devices.append(
            windows_inventory_device(
                device_path=rf"\\.\PhysicalDrive{disk_id}",
                friendly_name=str(row.get("FriendlyName") or ""),
                model=model,
                serial=str(row.get("SerialNumber") or ""),
                size_bytes=size_bytes,
                media_type=media,
                bus_type=bus,
                drive_letters=letters,
            )
        )
    return devices
