"""Proving test for issue #870 — the in-API egress gate on the connection test run.

With ENABLE_INAPI_EGRESS off, POST /api/connection-tests/{id}/run answers 503
naming the flag before any outbound fetch and leaves the test row untouched
(tested_at and latency_ms still null). With the flag on, the same request runs
the fetch and answers 200 with status 'ok'.
"""

from tests.test_issue435_freeform import (
    _create_config,
    _create_connection,
    _create_source,
    _create_test,
)

_ENDPOINT = "https://svc.example/odata"


def _fetch_forbidden(url, timeout=30):
    raise AssertionError("outbound fetch attempted while the in-API egress path is off")


def test_issue870_freeform(client, admin_headers, monkeypatch):
    source_id = _create_source(client, admin_headers)
    _create_connection(client, admin_headers, source_id, _ENDPOINT)
    _create_config(client, admin_headers, source_id, "$metadata")
    test_id = _create_test(client, admin_headers, source_id)

    # Flag off: the gate refuses before any egress; the patched fetch raises if
    # it is ever reached, so the 503 proves no outbound attempt was made.
    monkeypatch.setattr("app.api.connection_tests.ENABLE_INAPI_EGRESS", False)
    monkeypatch.setattr("app.egress.http.fetch_bytes", _fetch_forbidden)

    r = client.post(f"/api/connection-tests/{test_id}/run", headers=admin_headers)
    assert r.status_code == 503, r.text
    assert "ENABLE_INAPI_EGRESS" in r.json()["detail"]

    # The refused run leaves the record untouched: no timestamp, no latency.
    row = client.get(f"/api/connection-tests/{test_id}", headers=admin_headers).json()
    assert row["tested_at"] is None
    assert row["latency_ms"] is None

    # Flag on: the same request runs the fetch and records a success.
    monkeypatch.setattr("app.api.connection_tests.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.egress.http.fetch_bytes", lambda url, timeout=30: b"<edmx/>"
    )

    r = client.post(f"/api/connection-tests/{test_id}/run", headers=admin_headers)
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "ok"
