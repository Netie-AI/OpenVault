"""Native Win32 disk inventory via cfgmgr32 and winioctl.

``_windows_native.py`` packs the NVMe protocol buffer from ntddstor.h. These
winioctl structs use the header's default alignment, so ``_pack_`` is not set.
A packed ``DEVICE_SEEK_PENALTY_DESCRIPTOR`` would be 9 bytes; MSVC's sizeof is
12, and a short output buffer is rejected by the driver.

CreateFileW flags are not defined in setupapi.h, cfgmgr32.h, or winioctl.h.
They are cited from the headers that define them (winnt.h, fileapi.h,
handleapi.h) because the IOCTLs below have to be sent to an open handle.
"""

from __future__ import annotations

import ctypes
import struct
import sys
from typing import NamedTuple, Protocol, cast

from nvme_sentinel.inventory.models import InventoryDevice

# winioctl.h
FILE_DEVICE_DISK = 0x00000007
FILE_DEVICE_MASS_STORAGE = 0x0000002D
METHOD_BUFFERED = 0
FILE_ANY_ACCESS = 0
FILE_READ_ACCESS = 0x0001
IOCTL_STORAGE_BASE = FILE_DEVICE_MASS_STORAGE  # #define IOCTL_STORAGE_BASE FILE_DEVICE_MASS_STORAGE
IOCTL_DISK_BASE = FILE_DEVICE_DISK  # #define IOCTL_DISK_BASE FILE_DEVICE_DISK

# winnt.h
GENERIC_READ = 0x80000000
FILE_SHARE_READ = 0x00000001
FILE_SHARE_WRITE = 0x00000002
FILE_ATTRIBUTE_NORMAL = 0x00000080

# fileapi.h: #define OPEN_EXISTING 3
OPEN_EXISTING = 3

# cfgmgr32.h
CM_GET_DEVICE_INTERFACE_LIST_PRESENT = 0x00000000
CR_SUCCESS = 0x00000000
CR_BUFFER_SMALL = 0x0000001A

# winioctl.h STORAGE_QUERY_TYPE: PropertyStandardQuery = 0
PROPERTY_STANDARD_QUERY = 0

# winioctl.h STORAGE_PROPERTY_ID, enumerator order from StorageDeviceProperty = 0.
# StorageDeviceIoCapabilityProperty = 48 is the first explicit value and is not used here.
_STORAGE_PROPERTY_ORDER: tuple[str, ...] = (
    "StorageDeviceProperty",
    "StorageAdapterProperty",
    "StorageDeviceIdProperty",
    "StorageDeviceUniqueIdProperty",
    "StorageDeviceWriteCacheProperty",
    "StorageMiniportProperty",
    "StorageAccessAlignmentProperty",
    "StorageDeviceSeekPenaltyProperty",
)
STORAGE_DEVICE_PROPERTY = _STORAGE_PROPERTY_ORDER.index("StorageDeviceProperty")
STORAGE_DEVICE_SEEK_PENALTY_PROPERTY = _STORAGE_PROPERTY_ORDER.index(
    "StorageDeviceSeekPenaltyProperty"
)

# winioctl.h STORAGE_BUS_TYPE, enumerator order from BusTypeUnknown = 0x00.
# Display strings are those enumerator names. "NVMe", "USB", and "RAID" match
# the bus checks the PowerShell inventory already uses.
_BUS_TYPE_NAMES: tuple[str, ...] = (
    "Unknown",  # BusTypeUnknown
    "SCSI",  # BusTypeScsi
    "ATAPI",  # BusTypeAtapi
    "ATA",  # BusTypeAta
    "1394",  # BusType1394
    "SSA",  # BusTypeSsa
    "Fibre",  # BusTypeFibre
    "USB",  # BusTypeUsb
    "RAID",  # BusTypeRAID
    "iSCSI",  # BusTypeiScsi
    "SAS",  # BusTypeSas
    "SATA",  # BusTypeSata
    "SD",  # BusTypeSd
    "MMC",  # BusTypeMmc
    "Virtual",  # BusTypeVirtual
    "File Backed Virtual",  # BusTypeFileBackedVirtual
    "Storage Spaces",  # BusTypeSpaces
    "NVMe",  # BusTypeNvme
    "SCM",  # BusTypeSCM
    "UFS",  # BusTypeUfs
)

# winioctl.h STORAGE_DESCRIPTOR_HEADER is DWORD Version + DWORD Size.
_DESCRIPTOR_HEADER_BYTES = struct.calcsize("<II")

# Local allocation guard for a corrupt Size field. Not a winioctl.h constant.
_MAX_DESCRIPTOR_BYTES = 65536

# winioctl.h DEFINE_GUID(GUID_DEVINTERFACE_DISK, 0x53f56307, 0xb6bf, 0x11d0,
# 0x94, 0xf2, 0x00, 0xa0, 0xc9, 0x1e, 0xfb, 0x8b)
_GUID_DEVINTERFACE_DISK = (
    0x53F56307,
    0xB6BF,
    0x11D0,
    0x94,
    0xF2,
    0x00,
    0xA0,
    0xC9,
    0x1E,
    0xFB,
    0x8B,
)


def _ctl_code(device_type: int, function: int, method: int, access: int) -> int:
    """winioctl.h CTL_CODE(DeviceType, Function, Method, Access)."""
    return ((device_type << 16) | (access << 14) | (function << 2) | method) & 0xFFFFFFFF


# winioctl.h: CTL_CODE(IOCTL_STORAGE_BASE, 0x0500, METHOD_BUFFERED, FILE_ANY_ACCESS)
IOCTL_STORAGE_QUERY_PROPERTY = _ctl_code(
    IOCTL_STORAGE_BASE, 0x0500, METHOD_BUFFERED, FILE_ANY_ACCESS
)
# winioctl.h: CTL_CODE(IOCTL_STORAGE_BASE, 0x0420, METHOD_BUFFERED, FILE_ANY_ACCESS)
IOCTL_STORAGE_GET_DEVICE_NUMBER = _ctl_code(
    IOCTL_STORAGE_BASE, 0x0420, METHOD_BUFFERED, FILE_ANY_ACCESS
)
# winioctl.h: CTL_CODE(IOCTL_DISK_BASE, 0x0017, METHOD_BUFFERED, FILE_READ_ACCESS)
IOCTL_DISK_GET_LENGTH_INFO = _ctl_code(IOCTL_DISK_BASE, 0x0017, METHOD_BUFFERED, FILE_READ_ACCESS)

# Expansions of the three CTL_CODE lines above. Locked so a macro edit cannot drift.
assert IOCTL_STORAGE_QUERY_PROPERTY == 0x002D1400
assert IOCTL_STORAGE_GET_DEVICE_NUMBER == 0x002D1080
assert IOCTL_DISK_GET_LENGTH_INFO == 0x0007405C
assert _BUS_TYPE_NAMES[17] == "NVMe"
assert _BUS_TYPE_NAMES[7] == "USB"
assert _BUS_TYPE_NAMES[8] == "RAID"
assert STORAGE_DEVICE_PROPERTY == 0
assert STORAGE_DEVICE_SEEK_PENALTY_PROPERTY == 7
assert _DESCRIPTOR_HEADER_BYTES == 8


class _Guid(ctypes.Structure):
    """Memory image of DEFINE_GUID: ULONG, USHORT, USHORT, 8 bytes (winioctl.h)."""

    _fields_ = [
        ("Data1", ctypes.c_uint32),
        ("Data2", ctypes.c_uint16),
        ("Data3", ctypes.c_uint16),
        ("Data4", ctypes.c_ubyte * 8),
    ]


assert ctypes.sizeof(_Guid) == 16


class StoragePropertyQuery(ctypes.Structure):
    """winioctl.h STORAGE_PROPERTY_QUERY. Default alignment."""

    _fields_ = [
        ("PropertyId", ctypes.c_uint32),
        ("QueryType", ctypes.c_uint32),
        ("AdditionalParameters", ctypes.c_ubyte * 1),
    ]


assert ctypes.sizeof(StoragePropertyQuery) == 12


class StorageDeviceNumber(ctypes.Structure):
    """winioctl.h STORAGE_DEVICE_NUMBER: DeviceType, DeviceNumber, PartitionNumber."""

    _fields_ = [
        ("DeviceType", ctypes.c_uint32),
        ("DeviceNumber", ctypes.c_uint32),
        ("PartitionNumber", ctypes.c_uint32),
    ]


assert ctypes.sizeof(StorageDeviceNumber) == 12


class GetLengthInformation(ctypes.Structure):
    """winioctl.h GET_LENGTH_INFORMATION: LARGE_INTEGER Length."""

    _fields_ = [("Length", ctypes.c_int64)]


assert ctypes.sizeof(GetLengthInformation) == 8


class DeviceSeekPenaltyDescriptor(ctypes.Structure):
    """winioctl.h DEVICE_SEEK_PENALTY_DESCRIPTOR. IncursSeekPenalty is a BOOLEAN at byte 8."""

    _fields_ = [
        ("Version", ctypes.c_uint32),
        ("Size", ctypes.c_uint32),
        ("IncursSeekPenalty", ctypes.c_ubyte),
    ]


assert ctypes.sizeof(DeviceSeekPenaltyDescriptor) == 12
assert DeviceSeekPenaltyDescriptor.IncursSeekPenalty.offset == 8

# winioctl.h STORAGE_DEVICE_DESCRIPTOR fixed fields through RawPropertiesLength.
# UCHAR fields land on a 4-byte boundary, so natural alignment adds no padding.
_DEVICE_DESCRIPTOR_PREFIX = struct.Struct("<IIBBBBIIIIII")
assert _DEVICE_DESCRIPTOR_PREFIX.size == 36


class _DiskFacts(NamedTuple):
    number: int
    name: str
    serial: str
    bus_type: str
    media_type: str
    size_bytes: int | None


class _DiskApi(Protocol):
    """Seam replaced in unit tests. The Win32 implementation calls cfgmgr32 and kernel32."""

    def disk_interface_paths(self) -> list[str]:
        """Return present GUID_DEVINTERFACE_DISK paths."""
        ...

    def logical_drive_roots(self) -> list[str]:
        """Return roots such as ``C:\\\\``."""
        ...

    def device_io_control(
        self,
        path: str,
        code: int,
        input_buffer: bytes,
        output_size: int,
    ) -> bytes | None:
        """Issue one IOCTL. Return the bytes the driver wrote, or None."""
        ...


def _win_dll(name: str) -> ctypes.CDLL:
    """Load a Win32 DLL. ``WinDLL`` is absent from the Linux typeshed stubs."""
    loader = getattr(ctypes, "WinDLL", None)
    if not callable(loader):
        raise OSError("WinDLL is unavailable")
    loaded = loader(name, use_last_error=True)
    return cast(ctypes.CDLL, loaded)


def _handle_invalid(handle: int | None) -> bool:
    """handleapi.h INVALID_HANDLE_VALUE is ((HANDLE)(LONG_PTR)-1)."""
    if handle is None:
        return True
    return handle in (-1, 0xFFFFFFFF, 0xFFFFFFFFFFFFFFFF)


def _disk_interface_guid() -> _Guid:
    """Build winioctl.h GUID_DEVINTERFACE_DISK."""
    data1, data2, data3, *data4 = _GUID_DEVINTERFACE_DISK
    guid = _Guid()
    guid.Data1 = data1
    guid.Data2 = data2
    guid.Data3 = data3
    guid.Data4[:] = data4
    return guid


def _wide_strings(buf: ctypes.Array[ctypes.c_wchar], count: int) -> list[str]:
    """Split a Windows multi-sz (NUL-separated, extra NUL terminated)."""
    parts: list[str] = []
    current: list[str] = []
    limit = min(count, len(buf))
    for index in range(limit):
        char = buf[index]
        if char == "\x00":
            if not current:
                break
            parts.append("".join(current))
            current = []
        else:
            current.append(char)
    if current:
        parts.append("".join(current))
    return parts


def _bus_name(bus_type: int) -> str:
    """Map a winioctl.h STORAGE_BUS_TYPE value to its enumerator name."""
    if 0 <= bus_type < len(_BUS_TYPE_NAMES):
        return _BUS_TYPE_NAMES[bus_type]
    return ""


def _ascii_at(buf: bytes, offset: int) -> str:
    """Read a zero-terminated ASCII field. Offset 0 means the descriptor has none."""
    if offset <= 0 or offset >= len(buf):
        return ""
    end = buf.find(b"\x00", offset)
    raw = buf[offset:] if end < 0 else buf[offset:end]
    return raw.decode("ascii", errors="ignore").strip()


def _property_query_bytes(property_id: int) -> bytes:
    """STORAGE_PROPERTY_QUERY for PropertyStandardQuery (winioctl.h)."""
    query = StoragePropertyQuery()
    query.PropertyId = property_id
    query.QueryType = PROPERTY_STANDARD_QUERY
    return bytes(query)


def _parse_device_number(buf: bytes | None) -> tuple[int, int] | None:
    """Return (DeviceType, DeviceNumber) from STORAGE_DEVICE_NUMBER."""
    if buf is None or len(buf) < ctypes.sizeof(StorageDeviceNumber):
        return None
    device_type, number, _partition = struct.unpack_from("<III", buf)
    return int(device_type), int(number)


def _parse_length(buf: bytes | None) -> int | None:
    """Return GET_LENGTH_INFORMATION.Length in bytes."""
    if buf is None or len(buf) < ctypes.sizeof(GetLengthInformation):
        return None
    size = int(struct.unpack_from("<q", buf)[0])
    if size < 0:
        return None
    return size


def _parse_seek_penalty(buf: bytes | None) -> bool | None:
    """Return DEVICE_SEEK_PENALTY_DESCRIPTOR.IncursSeekPenalty, if the byte is present."""
    offset = DeviceSeekPenaltyDescriptor.IncursSeekPenalty.offset
    if buf is None or len(buf) <= offset:
        return None
    return buf[offset] != 0


def _parse_descriptor(buf: bytes | None) -> tuple[str, str, str, str]:
    """Return vendor, product, serial, and bus name from STORAGE_DEVICE_DESCRIPTOR."""
    if buf is None or len(buf) < _DEVICE_DESCRIPTOR_PREFIX.size:
        return "", "", "", ""
    (
        _version,
        _size,
        _device_type,
        _modifier,
        _removable,
        _queue,
        vendor_off,
        product_off,
        _revision_off,
        serial_off,
        bus_type,
        _raw_len,
    ) = _DEVICE_DESCRIPTOR_PREFIX.unpack_from(buf)
    return (
        _ascii_at(buf, vendor_off),
        _ascii_at(buf, product_off),
        _ascii_at(buf, serial_off),
        _bus_name(bus_type),
    )


def _media_type(bus_type: str, incurs_seek_penalty: bool | None) -> str:
    """Map IncursSeekPenalty onto the MediaType strings Get-PhysicalDisk already returns.

    TRUE is rotational media. FALSE is non-rotational. BusTypeSCM stays SCM
    rather than SSD. A missing descriptor stays blank.
    """
    if incurs_seek_penalty is None:
        return ""
    if incurs_seek_penalty:
        return "HDD"
    if bus_type == "SCM":
        return "SCM"
    return "SSD"


def _read_property(api: _DiskApi, path: str, property_id: int) -> bytes | None:
    """IOCTL_STORAGE_QUERY_PROPERTY: header first, then the Size the header reports.

    winioctl.h says the IOCTL can be called once with a small buffer and again
    with a buffer as large as STORAGE_DESCRIPTOR_HEADER.Size.
    """
    query = _property_query_bytes(property_id)
    first = api.device_io_control(
        path, IOCTL_STORAGE_QUERY_PROPERTY, query, _DESCRIPTOR_HEADER_BYTES
    )
    if first is None or len(first) < _DESCRIPTOR_HEADER_BYTES:
        return None
    total = struct.unpack_from("<I", first, 4)[0]
    if total <= len(first) or total > _MAX_DESCRIPTOR_BYTES:
        return first
    second = api.device_io_control(path, IOCTL_STORAGE_QUERY_PROPERTY, query, total)
    if second is None or len(second) < _DESCRIPTOR_HEADER_BYTES:
        return first
    return second


def _volume_device_path(root: str) -> str | None:
    """Map a logical-drive root ``C:\\\\`` to the volume handle path ``\\\\.\\C:``."""
    if len(root) < 2 or root[1] != ":":
        return None
    letter = root[0]
    if not letter.isalpha():
        return None
    return f"\\\\.\\{letter.upper()}:"


def _letters_for(api: _DiskApi, disk_numbers: set[int]) -> dict[int, list[str]]:
    """Match drive letters to disks with IOCTL_STORAGE_GET_DEVICE_NUMBER on ``\\\\.\\C:``."""
    found: dict[int, list[str]] = {number: [] for number in disk_numbers}
    for root in api.logical_drive_roots():
        volume = _volume_device_path(root)
        if volume is None:
            continue
        parsed = _parse_device_number(
            api.device_io_control(
                volume,
                IOCTL_STORAGE_GET_DEVICE_NUMBER,
                b"",
                ctypes.sizeof(StorageDeviceNumber),
            )
        )
        if parsed is None:
            continue
        device_type, number = parsed
        if device_type != FILE_DEVICE_DISK or number not in found:
            continue
        label = f"{root[0].upper()}:"
        if label not in found[number]:
            found[number].append(label)
    return found


def windows_inventory_device(
    *,
    device_path: str,
    friendly_name: str,
    model: str,
    serial: str,
    size_bytes: int | None,
    media_type: str,
    bus_type: str,
    drive_letters: list[str],
) -> InventoryDevice:
    """Build one inventory row, including the telemetry order the PowerShell path uses."""
    is_nvme = bus_type.upper() == "NVME" or "NVMe" in model
    if is_nvme:
        suggested = ["native-nvme", "device-io-control", "wmi"]
    elif bus_type.upper() in ("USB", "RAID"):
        suggested = ["wmi", "usb-bridge-degraded"]
    else:
        suggested = ["device-io-control", "wmi"]
    return InventoryDevice(
        device_path=device_path,
        friendly_name=friendly_name,
        model=model,
        serial=serial,
        size_bytes=size_bytes,
        media_type=media_type,
        bus_type=bus_type,
        is_nvme=is_nvme,
        drive_letters=drive_letters,
        suggested_telemetry=suggested,
    )


def _collect(api: _DiskApi) -> list[InventoryDevice]:
    """Read each present disk interface into an InventoryDevice."""
    facts: list[_DiskFacts] = []
    seen: set[int] = set()
    for path in api.disk_interface_paths():
        if not path:
            continue
        parsed = _parse_device_number(
            api.device_io_control(
                path,
                IOCTL_STORAGE_GET_DEVICE_NUMBER,
                b"",
                ctypes.sizeof(StorageDeviceNumber),
            )
        )
        if parsed is None:
            continue
        device_type, number = parsed
        if device_type != FILE_DEVICE_DISK or number in seen:
            continue
        seen.add(number)
        vendor, product, serial, bus = _parse_descriptor(
            _read_property(api, path, STORAGE_DEVICE_PROPERTY)
        )
        penalty = _parse_seek_penalty(
            _read_property(api, path, STORAGE_DEVICE_SEEK_PENALTY_PROPERTY)
        )
        size_bytes = _parse_length(
            api.device_io_control(
                path,
                IOCTL_DISK_GET_LENGTH_INFO,
                b"",
                ctypes.sizeof(GetLengthInformation),
            )
        )
        name = product or vendor
        facts.append(_DiskFacts(number, name, serial, bus, _media_type(bus, penalty), size_bytes))
    letters = _letters_for(api, seen) if seen else {}
    return [
        windows_inventory_device(
            device_path=rf"\\.\PhysicalDrive{item.number}",
            friendly_name=item.name,
            model=item.name,
            serial=item.serial,
            size_bytes=item.size_bytes,
            media_type=item.media_type,
            bus_type=item.bus_type,
            drive_letters=letters.get(item.number, []),
        )
        for item in facts
    ]


class _Win32DiskApi:
    """cfgmgr32 enumeration plus kernel32 CreateFileW / DeviceIoControl."""

    _kernel32: ctypes.CDLL
    _cfgmgr32: ctypes.CDLL

    def __init__(self) -> None:
        if sys.platform != "win32":
            raise OSError("native Win32 disk enumeration requires win32")
        self._kernel32 = _win_dll("kernel32")
        self._cfgmgr32 = _win_dll("cfgmgr32")
        self._bind()

    def _bind(self) -> None:
        self._kernel32.CreateFileW.argtypes = [
            ctypes.c_wchar_p,
            ctypes.c_uint32,
            ctypes.c_uint32,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.c_uint32,
            ctypes.c_void_p,
        ]
        self._kernel32.CreateFileW.restype = ctypes.c_void_p
        self._kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        self._kernel32.CloseHandle.restype = ctypes.c_bool
        self._kernel32.DeviceIoControl.argtypes = [
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.c_void_p,
            ctypes.c_uint32,
            ctypes.POINTER(ctypes.c_uint32),
            ctypes.c_void_p,
        ]
        self._kernel32.DeviceIoControl.restype = ctypes.c_bool
        # POINTER(c_wchar), not c_wchar_p: c_wchar_p copies into a temporary and
        # drops bytes written into a caller buffer.
        wchar_buf = ctypes.POINTER(ctypes.c_wchar)
        self._kernel32.GetLogicalDriveStringsW.argtypes = [ctypes.c_uint32, wchar_buf]
        self._kernel32.GetLogicalDriveStringsW.restype = ctypes.c_uint32
        self._cfgmgr32.CM_Get_Device_Interface_List_SizeW.argtypes = [
            ctypes.POINTER(ctypes.c_uint32),
            ctypes.POINTER(_Guid),
            ctypes.c_wchar_p,
            ctypes.c_uint32,
        ]
        self._cfgmgr32.CM_Get_Device_Interface_List_SizeW.restype = ctypes.c_uint32
        self._cfgmgr32.CM_Get_Device_Interface_ListW.argtypes = [
            ctypes.POINTER(_Guid),
            ctypes.c_wchar_p,
            wchar_buf,
            ctypes.c_uint32,
            ctypes.c_uint32,
        ]
        self._cfgmgr32.CM_Get_Device_Interface_ListW.restype = ctypes.c_uint32

    def disk_interface_paths(self) -> list[str]:
        """CM_Get_Device_Interface_ListW(GUID_DEVINTERFACE_DISK, PRESENT)."""
        guid = _disk_interface_guid()
        for _attempt in range(2):
            length = ctypes.c_uint32(0)
            sized = int(
                self._cfgmgr32.CM_Get_Device_Interface_List_SizeW(
                    ctypes.byref(length),
                    ctypes.byref(guid),
                    None,
                    CM_GET_DEVICE_INTERFACE_LIST_PRESENT,
                )
            )
            if sized != CR_SUCCESS:
                raise OSError(f"CM_Get_Device_Interface_List_SizeW failed: {sized}")
            if length.value <= 1:
                return []
            buf = ctypes.create_unicode_buffer(length.value)
            listed = int(
                self._cfgmgr32.CM_Get_Device_Interface_ListW(
                    ctypes.byref(guid),
                    None,
                    buf,
                    length.value,
                    CM_GET_DEVICE_INTERFACE_LIST_PRESENT,
                )
            )
            if listed == CR_SUCCESS:
                return _wide_strings(buf, int(length.value))
            if listed != CR_BUFFER_SMALL:
                raise OSError(f"CM_Get_Device_Interface_ListW failed: {listed}")
        raise OSError("CM_Get_Device_Interface_ListW buffer stayed small")

    def logical_drive_roots(self) -> list[str]:
        """GetLogicalDriveStringsW. The API returns the character count to allocate."""
        needed = int(self._kernel32.GetLogicalDriveStringsW(0, None))
        if needed <= 1:
            return []
        buf = ctypes.create_unicode_buffer(needed)
        written = int(self._kernel32.GetLogicalDriveStringsW(needed, buf))
        if written <= 0:
            return []
        return _wide_strings(buf, written + 1)

    def device_io_control(
        self,
        path: str,
        code: int,
        input_buffer: bytes,
        output_size: int,
    ) -> bytes | None:
        """CreateFileW, DeviceIoControl, CloseHandle. A failed open returns None."""
        if output_size <= 0:
            return None
        handle = self._kernel32.CreateFileW(
            path,
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            None,
        )
        handle_int = -1 if handle is None else int(handle)
        if _handle_invalid(handle_int):
            return None
        try:
            return self._ioctl(handle_int, code, input_buffer, output_size)
        finally:
            self._kernel32.CloseHandle(ctypes.c_void_p(handle_int))

    def _ioctl(self, handle: int, code: int, input_buffer: bytes, output_size: int) -> bytes | None:
        in_len = len(input_buffer)
        in_block = (ctypes.c_ubyte * in_len).from_buffer_copy(input_buffer) if in_len else None
        out_block = (ctypes.c_ubyte * output_size)()
        returned = ctypes.c_uint32(0)
        ok = bool(
            self._kernel32.DeviceIoControl(
                ctypes.c_void_p(handle),
                code,
                ctypes.cast(in_block, ctypes.c_void_p) if in_block is not None else None,
                in_len,
                ctypes.cast(out_block, ctypes.c_void_p),
                output_size,
                ctypes.byref(returned),
                None,
            )
        )
        count = int(returned.value)
        # A short buffer can fail the call after the driver writes STORAGE_DESCRIPTOR_HEADER.
        if count <= 0 or (not ok and count < _DESCRIPTOR_HEADER_BYTES):
            return None
        if count > output_size:
            count = output_size
        return bytes(out_block[:count])


_enum_api: _DiskApi | None = None


def list_windows_devices_native() -> list[InventoryDevice]:
    """Enumerate physical disks with cfgmgr32 and winioctl.

    Raises if the Win32 APIs cannot be loaded or the interface list call fails.
    An empty list means the APIs succeeded and reported no disk interfaces, or
    none of those interfaces returned a disk device number.
    """
    api = _enum_api if _enum_api is not None else _Win32DiskApi()
    return _collect(api)
