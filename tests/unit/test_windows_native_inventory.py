"""Native Win32 disk enumeration, exercised with a fake cfgmgr32/kernel32 seam."""

from __future__ import annotations

import ctypes
import json
import struct
import sys

import pytest

from nvme_sentinel.inventory.windows import list_windows_devices
from nvme_sentinel.inventory.windows_native import (
    FILE_DEVICE_DISK,
    IOCTL_DISK_GET_LENGTH_INFO,
    IOCTL_STORAGE_GET_DEVICE_NUMBER,
    IOCTL_STORAGE_QUERY_PROPERTY,
    STORAGE_DEVICE_PROPERTY,
    STORAGE_DEVICE_SEEK_PENALTY_PROPERTY,
    _disk_interface_guid,
    _handle_invalid,
    _wide_strings,
    _Win32DiskApi,
    _win_dll,
    list_windows_devices_native,
)

_DISK = r"\\?\scsi#disk&ven_test#0#{53f56307-b6bf-11d0-94f2-00a0c91efb8b}"
_OTHER = r"\\?\scsi#disk&ven_test#1#{53f56307-b6bf-11d0-94f2-00a0c91efb8b}"


def _descriptor(vendor: str, product: str, serial: str, bus: int) -> bytes:
    """STORAGE_DEVICE_DESCRIPTOR with ASCII strings after the 36-byte prefix."""
    parts = bytearray()
    offsets: list[int] = []
    for text in (vendor, product, serial):
        if text == "":
            offsets.append(0)
            continue
        offsets.append(36 + len(parts))
        parts.extend(text.encode("ascii") + b"\x00")
    total = 36 + len(parts)
    header = struct.pack(
        "<IIBBBBIIIIII",
        36,
        total,
        0,
        0,
        0,
        0,
        offsets[0],
        offsets[1],
        0,
        offsets[2],
        bus,
        len(parts),
    )
    return bytes(header) + bytes(parts)


def _device_number(number: int, device_type: int = FILE_DEVICE_DISK) -> bytes:
    # winioctl.h STORAGE_DEVICE_NUMBER. PartitionNumber -1 is the whole disk.
    return struct.pack("<III", device_type, number, 0xFFFFFFFF)


def _seek(flag: int) -> bytes:
    # winioctl.h DEVICE_SEEK_PENALTY_DESCRIPTOR: Version, Size, BOOLEAN, pad to 12.
    return struct.pack("<IIB", 12, 12, flag) + bytes(3)


class _FakeDiskApi:
    def __init__(self) -> None:
        self.paths: list[str] = []
        self.props: dict[tuple[str, int], bytes] = {}
        self.numbers: dict[str, bytes] = {}
        self.lengths: dict[str, bytes | None] = {}
        self.roots: list[str] = []
        self.queried: list[int] = []
        self.output_sizes: list[int] = []

    def disk_interface_paths(self) -> list[str]:
        return list(self.paths)

    def logical_drive_roots(self) -> list[str]:
        return list(self.roots)

    def device_io_control(
        self,
        path: str,
        code: int,
        input_buffer: bytes,
        output_size: int,
    ) -> bytes | None:
        self.output_sizes.append(output_size)
        if code == IOCTL_STORAGE_GET_DEVICE_NUMBER:
            blob = self.numbers.get(path)
        elif code == IOCTL_DISK_GET_LENGTH_INFO:
            blob = self.lengths.get(path)
        elif code == IOCTL_STORAGE_QUERY_PROPERTY:
            if len(input_buffer) < 4:
                return None
            prop = struct.unpack_from("<I", input_buffer)[0]
            self.queried.append(prop)
            blob = self.props.get((path, prop))
        else:
            return None
        if blob is None:
            return None
        if output_size < len(blob):
            return blob[:output_size]
        return blob


def _use(monkeypatch: pytest.MonkeyPatch, api: _FakeDiskApi) -> None:
    monkeypatch.setattr("nvme_sentinel.inventory.windows_native._enum_api", api)


def _add_disk(
    api: _FakeDiskApi,
    path: str,
    number: int,
    *,
    vendor: str,
    product: str,
    serial: str,
    bus: int,
    size: int | None,
    penalty: int | None,
    device_type: int = FILE_DEVICE_DISK,
) -> None:
    api.paths.append(path)
    api.numbers[path] = _device_number(number, device_type)
    api.props[(path, STORAGE_DEVICE_PROPERTY)] = _descriptor(vendor, product, serial, bus)
    if penalty is None:
        api.props[(path, STORAGE_DEVICE_SEEK_PENALTY_PROPERTY)] = b""
    else:
        api.props[(path, STORAGE_DEVICE_SEEK_PENALTY_PROPERTY)] = _seek(penalty)
    api.lengths[path] = None if size is None else struct.pack("<q", size)


def test_native_nvme_disk_fields(monkeypatch: pytest.MonkeyPatch) -> None:
    api = _FakeDiskApi()
    _add_disk(
        api,
        _DISK,
        0,
        vendor="  NVMe  ",
        product="  Samsung SSD 980  ",
        serial="  SN123  ",
        bus=17,
        size=1_000_000_000,
        penalty=0,
    )
    _add_disk(
        api,
        _OTHER,
        2,
        vendor="",
        product="USB Bridge",
        serial="",
        bus=7,
        size=None,
        penalty=0,
    )
    api.roots = ["C:\\", "D:\\", "E:\\", "1:\\", "nope"]
    api.numbers[r"\\.\C:"] = _device_number(0)
    api.numbers[r"\\.\D:"] = _device_number(0)
    api.numbers[r"\\.\E:"] = _device_number(2)
    _use(monkeypatch, api)

    devices = list_windows_devices_native()

    assert [item.device_path for item in devices] == [
        r"\\.\PhysicalDrive0",
        r"\\.\PhysicalDrive2",
    ]
    boot = devices[0]
    assert boot.friendly_name == "Samsung SSD 980"
    assert boot.model == "Samsung SSD 980"
    assert boot.serial == "SN123"
    assert boot.size_bytes == 1_000_000_000
    assert boot.media_type == "SSD"
    assert boot.bus_type == "NVMe"
    assert boot.is_nvme is True
    assert boot.drive_letters == ["C:", "D:"]
    assert boot.suggested_telemetry == ["native-nvme", "device-io-control", "wmi"]
    usb = devices[1]
    assert usb.bus_type == "USB"
    assert usb.media_type == "SSD"
    assert usb.size_bytes is None
    assert usb.serial == ""
    assert usb.is_nvme is False
    assert usb.drive_letters == ["E:"]
    assert usb.suggested_telemetry == ["wmi", "usb-bridge-degraded"]
    assert STORAGE_DEVICE_PROPERTY in api.queried
    assert STORAGE_DEVICE_SEEK_PENALTY_PROPERTY in api.queried
    assert 8 in api.output_sizes
    assert IOCTL_STORAGE_QUERY_PROPERTY == 0x002D1400
    assert IOCTL_STORAGE_GET_DEVICE_NUMBER == 0x002D1080
    assert IOCTL_DISK_GET_LENGTH_INFO == 0x0007405C


def test_native_bus_media_and_skips(monkeypatch: pytest.MonkeyPatch) -> None:
    api = _FakeDiskApi()
    _add_disk(
        api,
        _DISK,
        1,
        vendor="ATA",
        product="Spinning",
        serial="HDD1",
        bus=11,
        size=100,
        penalty=1,
    )
    _add_disk(
        api,
        _OTHER,
        3,
        vendor="",
        product="Optane",
        serial="SCM1",
        bus=18,
        size=50,
        penalty=0,
    )
    raid = r"\\?\raid"
    _add_disk(
        api,
        raid,
        4,
        vendor="",
        product="NVMe cache",
        serial="",
        bus=8,
        size=10,
        penalty=None,
    )
    api.paths.append("")
    api.paths.append(_DISK)  # duplicate device number is ignored
    cd = r"\\?\cdrom"
    api.paths.append(cd)
    api.numbers[cd] = _device_number(9, device_type=0x00000002)  # winioctl.h FILE_DEVICE_CD_ROM
    api.roots = ["F:\\"]
    api.numbers[r"\\.\F:"] = _device_number(9, device_type=0x00000002)
    _use(monkeypatch, api)

    devices = list_windows_devices_native()
    by_path = {item.device_path: item for item in devices}
    assert set(by_path) == {
        r"\\.\PhysicalDrive1",
        r"\\.\PhysicalDrive3",
        r"\\.\PhysicalDrive4",
    }
    assert by_path[r"\\.\PhysicalDrive1"].media_type == "HDD"
    assert by_path[r"\\.\PhysicalDrive1"].bus_type == "SATA"
    assert by_path[r"\\.\PhysicalDrive1"].is_nvme is False
    assert by_path[r"\\.\PhysicalDrive1"].suggested_telemetry == ["device-io-control", "wmi"]
    assert by_path[r"\\.\PhysicalDrive3"].media_type == "SCM"
    assert by_path[r"\\.\PhysicalDrive3"].bus_type == "SCM"
    assert by_path[r"\\.\PhysicalDrive4"].media_type == ""
    assert by_path[r"\\.\PhysicalDrive4"].is_nvme is True
    assert by_path[r"\\.\PhysicalDrive4"].bus_type == "RAID"
    assert by_path[r"\\.\PhysicalDrive4"].suggested_telemetry == [
        "native-nvme",
        "device-io-control",
        "wmi",
    ]
    assert all(item.drive_letters == [] for item in devices)


def test_native_vendor_only_negative_size_and_huge_descriptor(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    api = _FakeDiskApi()
    api.paths = [_DISK]
    api.numbers[_DISK] = _device_number(0)
    api.lengths[_DISK] = struct.pack("<q", -1)
    api.props[(_DISK, STORAGE_DEVICE_PROPERTY)] = struct.pack("<II", 0, 999_999)
    api.props[(_DISK, STORAGE_DEVICE_SEEK_PENALTY_PROPERTY)] = struct.pack("<II", 0, 4)
    api.roots = []
    _use(monkeypatch, api)

    devices = list_windows_devices_native()
    assert len(devices) == 1
    assert devices[0].model == ""
    assert devices[0].friendly_name == ""
    assert devices[0].size_bytes is None
    assert devices[0].media_type == ""
    assert devices[0].bus_type == ""
    assert 999_999 not in api.output_sizes


def test_native_empty_and_unknown_bus(monkeypatch: pytest.MonkeyPatch) -> None:
    api = _FakeDiskApi()
    _add_disk(
        api,
        _DISK,
        0,
        vendor="X",
        product="",
        serial="S",
        bus=99,
        size=8,
        penalty=0,
    )
    _use(monkeypatch, api)
    devices = list_windows_devices_native()
    assert devices[0].model == "X"
    assert devices[0].bus_type == ""
    assert devices[0].media_type == "SSD"

    empty = _FakeDiskApi()
    _use(monkeypatch, empty)
    assert list_windows_devices_native() == []


def _wide_buffer(text: str) -> ctypes.Array[ctypes.c_wchar]:
    buf = ctypes.create_unicode_buffer(len(text))
    for index, char in enumerate(text):
        buf[index] = char
    return buf


def test_guid_and_multistring() -> None:
    raw = bytes(_disk_interface_guid())
    assert raw == bytes.fromhex("0763f553bfb6d01194f200a0c91efb8b")
    buf = _wide_buffer("C:\\\x00D:\\\x00\x00")
    assert _wide_strings(buf, len(buf)) == ["C:\\", "D:\\"]
    assert _handle_invalid(None) is True
    assert _handle_invalid(-1) is True
    assert _handle_invalid(0xFFFFFFFF) is True
    assert _handle_invalid(0xFFFFFFFFFFFFFFFF) is True
    assert _handle_invalid(4) is False


def test_win32_loader_is_unavailable_off_windows() -> None:
    if sys.platform == "win32":
        assert _Win32DiskApi() is not None
        return
    with pytest.raises(OSError, match="win32"):
        _Win32DiskApi()
    with pytest.raises(OSError, match="WinDLL"):
        _win_dll("kernel32")


def _powershell_payload() -> str:
    return json.dumps(
        [
            {
                "DeviceId": 0,
                "FriendlyName": "Boot",
                "Model": "NVMe Drive",
                "SerialNumber": "ABC",
                "Size": 1000000000,
                "MediaType": "SSD",
                "BusType": "NVMe",
                "DriveLetters": "C:",
            }
        ]
    )


class _PsResult:
    returncode = 0
    stdout = _powershell_payload()


def test_win32_native_failure_and_empty_fall_back(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(
        "nvme_sentinel.inventory.windows.subprocess.run",
        lambda *args, **kwargs: _PsResult(),
    )

    class _Boom:
        def disk_interface_paths(self) -> list[str]:
            raise OSError("cfgmgr32 unavailable")

    monkeypatch.setattr("nvme_sentinel.inventory.windows_native._enum_api", _Boom())
    failed = list_windows_devices()
    assert failed[0].device_path == r"\\.\PhysicalDrive0"
    assert failed[0].is_nvme is True

    empty = _FakeDiskApi()
    monkeypatch.setattr("nvme_sentinel.inventory.windows_native._enum_api", empty)
    assert list_windows_devices()[0].suggested_telemetry[0] == "native-nvme"


def test_win32_native_result_skips_powershell(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "platform", "win32")
    api = _FakeDiskApi()
    _add_disk(
        api,
        _DISK,
        5,
        vendor="",
        product="Disk",
        serial="",
        bus=10,
        size=4,
        penalty=1,
    )
    api.roots = []
    monkeypatch.setattr("nvme_sentinel.inventory.windows_native._enum_api", api)

    def _forbid_powershell(*args: object, **kwargs: object) -> None:
        raise AssertionError("powershell fallback ran")

    monkeypatch.setattr("nvme_sentinel.inventory.windows.subprocess.run", _forbid_powershell)
    devices = list_windows_devices()
    assert devices[0].device_path == r"\\.\PhysicalDrive5"
    assert devices[0].bus_type == "SAS"
    assert devices[0].media_type == "HDD"


def test_non_win32_keeps_powershell_path(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sys, "platform", "linux")
    api = _FakeDiskApi()
    _add_disk(
        api,
        _DISK,
        0,
        vendor="",
        product="Ignored",
        serial="",
        bus=17,
        size=1,
        penalty=0,
    )
    monkeypatch.setattr("nvme_sentinel.inventory.windows_native._enum_api", api)

    class _EmptyPs:
        returncode = 0
        stdout = "[]"

    monkeypatch.setattr(
        "nvme_sentinel.inventory.windows.subprocess.run",
        lambda *args, **kwargs: _EmptyPs(),
    )
    assert list_windows_devices() == []
