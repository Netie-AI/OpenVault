"""OV-CAP-STAMP-01: a reply cut by OpenVault's own output cap says so.

A paid hop with no ``max_tokens`` is sent upstream with the spend hold's
default (1024). Cut there, it ends ``finish_reason=length`` exactly like a
model limit. The client now sees ``X-OpenVault-Output-Cap`` and
``openvault.output_cap`` -- only when OpenVault wrote the cap. Every
assertion reads the HTTP response the client receives.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from test_route_role_budget import (  # noqa: F401 (fixtures)
    _CAP_ID,
    _PAID,
    _STREAM,
    _capped_paid,
    _clean,
    _client,
    _key,
    _ok,
    _policy,
    _post,
    _Recorder,
    _stream_post,
    load_route_policy,
    vault,
)

from openmw.openvault.vault.ratelimit import DEFAULT_MAX_OUTPUT_TOKENS
from openmw.openvault.vault.store import KeyVault

_HEADER = "X-OpenVault-Output-Cap"
_ASK = {"role": "sql", "service_id": _CAP_ID}


def _cut(model: str) -> Any:
    """An upstream reply that stopped at the cap."""
    resp = _ok(model, completion=DEFAULT_MAX_OUTPUT_TOKENS)
    body = resp.json.return_value
    body["choices"][0]["finish_reason"] = "length"
    return resp


def _sse_objects(text: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for line in text.splitlines():
        if line.startswith("data: ") and line != "data: [DONE]":
            out.append(json.loads(line[len("data: ") :]))
    return out


def test_non_stream_reply_cut_by_the_default_names_it(
    vault: KeyVault,  # noqa: F811
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _key(vault, "openai")
    _capped_paid(tmp_path, monkeypatch, 100.0)
    rec = _Recorder(_cut(_PAID))
    resp = _post(_client(vault), rec, _ASK)
    assert resp.status_code == 200, resp.text
    assert rec.bodies[0]["max_tokens"] == DEFAULT_MAX_OUTPUT_TOKENS  # the 1024 stays
    body = resp.json()
    assert body["choices"][0]["finish_reason"] == "length"
    assert resp.headers[_HEADER] == f"{DEFAULT_MAX_OUTPUT_TOKENS}; source=default"
    assert body["openvault"]["output_cap"] == {
        "tokens": DEFAULT_MAX_OUTPUT_TOKENS,
        "source": "default",
    }


@pytest.mark.parametrize("field", ["max_tokens", "max_completion_tokens"])
def test_non_stream_caller_cap_carries_no_stamp(
    vault: KeyVault,  # noqa: F811
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    field: str,
) -> None:
    _key(vault, "openai")
    _capped_paid(tmp_path, monkeypatch, 100.0)
    rec = _Recorder(_cut(_PAID))
    resp = _post(_client(vault), rec, {**_ASK, field: 300})
    assert resp.status_code == 200, resp.text
    assert rec.bodies[0][field] == 300
    assert _HEADER not in resp.headers
    assert "openvault" not in resp.json()


def test_stream_cut_by_the_default_names_it_on_the_usage_frame(
    vault: KeyVault,  # noqa: F811
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _key(vault, "openai")
    _capped_paid(tmp_path, monkeypatch, 100.0)
    sent: list[dict[str, Any]] = []
    resp = _stream_post(_client(vault), sent, _STREAM, _ASK)
    assert resp.status_code == 200, resp.text
    assert sent[0]["max_tokens"] == DEFAULT_MAX_OUTPUT_TOKENS
    # Headers go out before the first byte: the cap is decided by then.
    assert resp.headers[_HEADER] == f"{DEFAULT_MAX_OUTPUT_TOKENS}; source=default"
    frames = _sse_objects(resp.text)
    usage = [f for f in frames if isinstance(f.get("usage"), dict)]
    assert len(usage) == 1
    assert usage[0]["openvault"]["output_cap"] == {
        "tokens": DEFAULT_MAX_OUTPUT_TOKENS,
        "source": "default",
    }
    assert all("openvault" not in f for f in frames if f not in usage)


def test_stream_caller_cap_carries_no_stamp(
    vault: KeyVault,  # noqa: F811
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _key(vault, "openai")
    _capped_paid(tmp_path, monkeypatch, 100.0)
    sent: list[dict[str, Any]] = []
    resp = _stream_post(_client(vault), sent, _STREAM, {**_ASK, "max_tokens": 300})
    assert resp.status_code == 200, resp.text
    assert sent[0]["max_tokens"] == 300
    assert _HEADER not in resp.headers
    assert all("openvault" not in f for f in _sse_objects(resp.text))


def test_free_hop_with_no_cap_carries_no_stamp(vault: KeyVault) -> None:  # noqa: F811
    _key(vault, "groq")
    first = load_route_policy().hops_for("sql")[0]
    rec = _Recorder(_ok(first.model))
    resp = _post(_client(vault), rec, {"role": "sql"})
    assert resp.status_code == 200, resp.text
    assert "max_tokens" not in rec.bodies[0]
    assert _HEADER not in resp.headers
    assert "openvault" not in resp.json()


def test_operator_cap_written_for_the_caller_is_named(
    vault: KeyVault,  # noqa: F811
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _key(vault, "groq")
    _policy(tmp_path, monkeypatch, {"caps": {"max_tokens_per_request": 300}})
    first = load_route_policy().hops_for("sql")[0]
    rec = _Recorder(_ok(first.model))
    resp = _post(_client(vault), rec, {"role": "sql"})
    assert resp.status_code == 200, resp.text
    assert rec.bodies[0]["max_tokens"] == 300
    assert resp.headers[_HEADER] == "300; source=operator"
    assert resp.json()["openvault"]["output_cap"] == {"tokens": 300, "source": "operator"}
