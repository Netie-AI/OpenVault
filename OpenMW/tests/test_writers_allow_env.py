"""Env overrides for the writers URL and the default services allowlist.

Unset env keeps today's values. A malformed override is rejected and does not
widen access. OPENVAULT_ALLOW_PUBLIC_BIND stays untouched.
"""

from __future__ import annotations

import pytest

from openmw.openvault.app import (
    _DEFAULT_SERVICES_ALLOW,
    ServicesAllowError,
    _host_in_services_allow,
    _resolved_default_services_allow,
)
from openmw.openvault.vault.system_plane import (
    INTERNAL_WRITERS_URL,
    SystemPlaneError,
    bind_policy,
    internal_writers_url,
    require_private_bind,
)

_DEFAULT_URL = "http://35.253.229.206:8080"


def test_writers_url_default_is_unchanged(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("INTERNAL_WRITERS_URL", raising=False)
    assert INTERNAL_WRITERS_URL == _DEFAULT_URL
    assert internal_writers_url() == _DEFAULT_URL
    assert bind_policy()["internal_writers_url"] == _DEFAULT_URL
    assert bind_policy()["jwks_url"] == f"{_DEFAULT_URL}/.well-known/jwks.json"
    assert require_private_bind("127.0.0.1") == "127.0.0.1"


def test_writers_url_override_is_applied(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("INTERNAL_WRITERS_URL", "http://10.9.0.8:8080")
    assert internal_writers_url() == "http://10.9.0.8:8080"
    policy = bind_policy()
    assert policy["internal_writers_url"] == "http://10.9.0.8:8080"
    assert policy["jwks_url"] == "http://10.9.0.8:8080/.well-known/jwks.json"
    assert require_private_bind("127.0.0.1") == "127.0.0.1"
    with pytest.raises(SystemPlaneError, match="public :5000"):
        require_private_bind("0.0.0.0")


@pytest.mark.parametrize(
    "value",
    [
        "not-a-url",
        "ftp://10.9.0.8:8080",
        "http://",
        "http://user:pass@10.9.0.8:8080",
        "http://10.9.0.8:8080/extra",
        "http://10.9.0.8:99999",
    ],
)
def test_writers_url_malformed_is_rejected(monkeypatch: pytest.MonkeyPatch, value: str) -> None:
    monkeypatch.setenv("INTERNAL_WRITERS_URL", value)
    with pytest.raises(SystemPlaneError, match="malformed"):
        internal_writers_url()
    with pytest.raises(SystemPlaneError, match="malformed"):
        require_private_bind("127.0.0.1")
    with pytest.raises(SystemPlaneError, match="malformed"):
        bind_policy()


def test_default_services_allow_is_unchanged(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OPENVAULT_DEFAULT_SERVICES_ALLOW", raising=False)
    monkeypatch.delenv("OPENVAULT_SERVICES_ALLOW", raising=False)
    assert _DEFAULT_SERVICES_ALLOW == ("10.128.0.3",)
    assert _resolved_default_services_allow() == ("10.128.0.3",)
    assert _host_in_services_allow("127.0.0.1") is True
    assert _host_in_services_allow("10.128.0.3") is True
    assert _host_in_services_allow("34.30.222.22") is False
    assert _host_in_services_allow("10.9.0.8") is False


def test_default_services_allow_override_is_applied(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("OPENVAULT_DEFAULT_SERVICES_ALLOW", "10.9.0.0/24")
    monkeypatch.setenv("OPENVAULT_SERVICES_ALLOW", "10.20.0.8")
    assert _resolved_default_services_allow() == ("10.9.0.0/24",)
    assert _host_in_services_allow("10.9.0.8") is True
    assert _host_in_services_allow("10.20.0.8") is True
    assert _host_in_services_allow("10.128.0.3") is False
    assert _host_in_services_allow("127.0.0.1") is True


@pytest.mark.parametrize("value", ["not-a-cidr", "10.128.0.3/99", "10.128.0.3,not-a-cidr", ","])
def test_default_services_allow_malformed_is_rejected(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("OPENVAULT_DEFAULT_SERVICES_ALLOW", value)
    monkeypatch.setenv("OPENVAULT_SERVICES_ALLOW", "10.20.0.8")
    with pytest.raises(ServicesAllowError, match="malformed"):
        _resolved_default_services_allow()
    # Fail closed: the built-in peer stays, and the extras are not applied.
    assert _host_in_services_allow("10.128.0.3") is True
    assert _host_in_services_allow("10.20.0.8") is False
    assert _host_in_services_allow("8.8.8.8") is False
    assert _host_in_services_allow("127.0.0.1") is True


@pytest.mark.parametrize("value", ["0.0.0.0/0", "::/0", "10.128.0.3/0"])
def test_default_services_allow_prefixlen_zero_is_rejected(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.setenv("OPENVAULT_DEFAULT_SERVICES_ALLOW", value)
    monkeypatch.setenv("OPENVAULT_SERVICES_ALLOW", "10.20.0.8")
    with pytest.raises(ServicesAllowError, match="malformed"):
        _resolved_default_services_allow()
    assert _host_in_services_allow("10.128.0.3") is True
    assert _host_in_services_allow("10.20.0.8") is False
    assert _host_in_services_allow("8.8.8.8") is False
    assert _host_in_services_allow("2001:db8::1") is False


@pytest.mark.parametrize("value", ["0.0.0.0/0", "::/0", "10.128.0.3/0"])
def test_services_allow_extra_prefixlen_zero_is_not_applied(
    monkeypatch: pytest.MonkeyPatch, value: str
) -> None:
    monkeypatch.delenv("OPENVAULT_DEFAULT_SERVICES_ALLOW", raising=False)
    monkeypatch.setenv("OPENVAULT_SERVICES_ALLOW", f"{value},10.20.0.8")
    assert _resolved_default_services_allow() == ("10.128.0.3",)
    assert _host_in_services_allow("10.128.0.3") is True
    assert _host_in_services_allow("10.20.0.8") is True
    assert _host_in_services_allow("8.8.8.8") is False
    assert _host_in_services_allow("2001:db8::1") is False
