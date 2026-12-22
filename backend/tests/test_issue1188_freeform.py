"""Proof for issue #1188 — a failed discovery run keeps why it failed.

A server on 127.0.0.1 answers with a service description, a 404 and a web
page. After each failure the newest run is failed and its reason is exactly
what the admin was answered; a requested entity set the source does not have
and a very long name are capped as specified, and an unexpected reader
error keeps only a fixed reason. A successful discovery keeps no reason,
earlier runs keep theirs, signed-in non-admins can read the runs, and the
migration drops and restores the reason column without losing the runs.
"""

import http.server
import threading
import urllib.parse

import pytest

from app.db.connection import get_cursor
from tests.test_issue435_freeform import (
    _create_config,
    _create_connection,
    _create_source,
)
from tests.test_issue885_freeform import _alembic

_SERVER_TEXT = "qxz1188"
_RUNTIME_SECRET = "qxz1188-runtime-secret"
_UNEXPECTED_DETAIL = "an unexpected error; the server log has the details"

_INNER = (
    '<EntityType Name="Customer">'
    '<Key><PropertyRef Name="Id"/></Key>'
    '<Property Name="Id" Type="Edm.Int32" Nullable="false"/>'
    '<Property Name="Name" Type="Edm.String"/>'
    "</EntityType>"
    '<EntityContainer Name="Issue1188Container">'
    '<EntitySet Name="Customers" EntityType="Issue1188Model.Customer"/>'
    "</EntityContainer>"
)
_EDMX_BODY = (
    '<edmx:Edmx Version="1.0" '
    'xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx">'
    "<edmx:DataServices>"
    '<Schema Namespace="Issue1188Model" '
    'xmlns="http://schemas.microsoft.com/ado/2006/04/edm">'
    + _INNER
    + "</Schema></edmx:DataServices></edmx:Edmx>"
).encode()
_HTML_PAGE = (
    f"<html><head><title>page</title></head><body>"
    f"<p>{_SERVER_TEXT} web page, not xml</p></body></html>"
).encode()

_ANSWERS = {
    "/desc": (200, "OK", _EDMX_BODY, "application/xml"),
    "/missing": (
        404,
        f"{_SERVER_TEXT}-not-found",
        f"{_SERVER_TEXT} 404 page".encode(),
        "text/plain",
    ),
    "/page": (200, "OK", _HTML_PAGE, "text/html"),
}


class _ExplodingReader:
    def read(self, metadata):
        raise RuntimeError(_RUNTIME_SECRET)


def _start_server():
    """Start the answer server on 127.0.0.1; return its base URL."""

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            path = urllib.parse.urlsplit(self.path).path
            if path not in _ANSWERS:
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            status, reason, body, content_type = _ANSWERS[path]
            self.send_response(status, reason)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if body:
                self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return f"http://127.0.0.1:{server.server_address[1]}"


def _make_source(client, admin_headers, endpoint, metadata_path):
    source_id = _create_source(client, admin_headers)
    _create_connection(client, admin_headers, source_id, endpoint)
    _create_config(client, admin_headers, source_id, metadata_path)
    return source_id


def _newest_run(client, headers, source_id):
    runs = [
        run
        for run in client.get("/api/discovery-runs", headers=headers).json()
        if run["source_id"] == source_id
    ]
    assert runs, f"no discovery runs for source {source_id}"
    return runs[0]


def _run_by_id(client, headers, run_id):
    resp = client.get(f"/api/discovery-runs/{run_id}", headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _assert_failed_with_detail(client, admin_headers, source_id, expected_detail):
    run = _newest_run(client, admin_headers, source_id)
    assert run["status"] == "failed", run
    assert run["error_detail"] == expected_detail, run
    assert _SERVER_TEXT not in run["error_detail"]
    assert _run_by_id(client, admin_headers, run["id"]) == run
    return run


def _error_detail_column():
    with get_cursor() as cur:
        cur.execute(
            "SELECT data_type, character_maximum_length, column_default, is_nullable "
            "FROM information_schema.columns "
            "WHERE table_name = 'discovery_runs' AND column_name = 'error_detail'"
        )
        row = cur.fetchone()
    return dict(row) if row else None


def _run_ids():
    with get_cursor() as cur:
        cur.execute("SELECT id FROM discovery_runs ORDER BY id")
        return [row["id"] for row in cur.fetchall()]


def test_issue1188_freeform(client, admin_headers, user_headers, monkeypatch):
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    endpoint = _start_server()

    failed_runs = {}

    def remember(run):
        failed_runs[run["id"]] = run["error_detail"]

    # --- A 404: the run keeps exactly what the admin was answered ----------
    source_id = _make_source(client, admin_headers, endpoint, "missing")
    resp = client.post(f"/api/sources/{source_id}/discover", headers=admin_headers)
    assert resp.status_code == 422, resp.text
    expected = "the source answered HTTP 404 for its $metadata document; check the endpoint URL"
    assert resp.json()["detail"] == expected, resp.text
    remember(_assert_failed_with_detail(client, admin_headers, source_id, expected))

    # --- A web page: not a service description ------------------------------
    source_id = _make_source(client, admin_headers, endpoint, "page")
    resp = client.post(f"/api/sources/{source_id}/discover", headers=admin_headers)
    assert resp.status_code == 422, resp.text
    expected = (
        "the address did not answer with an OData service description; "
        "check the endpoint URL"
    )
    assert resp.json()["detail"] == expected, resp.text
    remember(_assert_failed_with_detail(client, admin_headers, source_id, expected))

    # --- An entity set the source does not have -----------------------------
    source_id = _make_source(client, admin_headers, endpoint, "desc")
    resp = client.post(
        f"/api/sources/{source_id}/discover",
        json={"entity_sets": ["MissingSet"]},
        headers=admin_headers,
    )
    assert resp.status_code == 422, resp.text
    expected = "entity sets not found in source $metadata: MissingSet"
    assert resp.json()["detail"] == expected, resp.text
    remember(_assert_failed_with_detail(client, admin_headers, source_id, expected))

    # --- A name of 2,000 letters: the reason is capped at 1,024 -------------
    long_name = "X" * 2000
    source_id = _make_source(client, admin_headers, endpoint, "desc")
    resp = client.post(
        f"/api/sources/{source_id}/discover",
        json={"entity_sets": [long_name]},
        headers=admin_headers,
    )
    assert resp.status_code == 422, resp.text
    full_detail = "entity sets not found in source $metadata: " + long_name
    assert resp.json()["detail"] == full_detail, resp.text
    run = _newest_run(client, admin_headers, source_id)
    assert run["status"] == "failed", run
    assert len(run["error_detail"]) == 1024, run
    assert run["error_detail"] == full_detail[:1023] + "…", run
    remember(run)

    # --- An unexpected reader error: fixed reason, no word of the error -----
    source_id = _make_source(client, admin_headers, endpoint, "desc")
    with monkeypatch.context() as patched:
        patched.setattr(
            "app.discovery.service.get_reader",
            lambda _connector_type: _ExplodingReader(),
        )
        with pytest.raises(RuntimeError) as raised:
            client.post(f"/api/sources/{source_id}/discover", headers=admin_headers)
    assert _RUNTIME_SECRET in str(raised.value)
    remember(
        _assert_failed_with_detail(client, admin_headers, source_id, _UNEXPECTED_DETAIL)
    )
    assert (
        _RUNTIME_SECRET
        not in _newest_run(client, admin_headers, source_id)["error_detail"]
    )

    # --- A discovery that works keeps no reason ------------------------------
    source_id = _make_source(client, admin_headers, endpoint, "desc")
    resp = client.post(f"/api/sources/{source_id}/discover", headers=admin_headers)
    assert resp.status_code == 200, resp.text
    run = _run_by_id(client, admin_headers, resp.json()["discovery_run_id"])
    assert run["status"] == "succeeded", run
    assert run["error_detail"] is None, run

    # The earlier runs keep theirs.
    for run_id, detail in failed_runs.items():
        kept = _run_by_id(client, admin_headers, run_id)
        assert kept["status"] == "failed", kept
        assert kept["error_detail"] == detail, kept

    # --- Signed-in readers: a non-admin reads the runs, by list and by id ---
    first_failed_id = next(iter(failed_runs))
    listing = client.get("/api/discovery-runs", headers=user_headers)
    assert listing.status_code == 200, listing.text
    listed = next(run for run in listing.json() if run["id"] == first_failed_id)
    assert listed["status"] == "failed", listed
    assert listed["error_detail"] == failed_runs[first_failed_id], listed
    by_id = client.get(f"/api/discovery-runs/{first_failed_id}", headers=user_headers)
    assert by_id.status_code == 200, by_id.text
    assert by_id.json()["error_detail"] == failed_runs[first_failed_id], by_id.text

    # --- The admin-only discovery route refuses a non-admin and an
    # unauthenticated caller, and the reads refuse the latter ----------------
    assert (
        client.post(
            f"/api/sources/{source_id}/discover", headers=user_headers
        ).status_code
        == 403
    )
    assert client.post(f"/api/sources/{source_id}/discover").status_code == 401
    assert client.get("/api/discovery-runs").status_code == 401
    assert client.get(f"/api/discovery-runs/{first_failed_id}").status_code == 401

    # --- The migration: back to its parent, the runs stay and have no reason
    column = _error_detail_column()
    assert column is not None, "error_detail column missing at head"
    assert column["data_type"] == "character varying"
    assert column["character_maximum_length"] == 1024
    assert column["column_default"] is None
    assert column["is_nullable"] == "YES"
    ids_before = _run_ids()
    assert ids_before, "expected runs before the migration round trip"
    _alembic("downgrade", "0117_conn_discovery_checks")
    try:
        assert _error_detail_column() is None
        assert _run_ids() == ids_before
        listing = client.get("/api/discovery-runs", headers=admin_headers)
        assert listing.status_code == 200, listing.text
        assert {run["id"] for run in listing.json()} >= set(ids_before)
        for run in listing.json():
            if run["id"] in ids_before:
                assert run["error_detail"] is None, run
        assert (
            _run_by_id(client, admin_headers, first_failed_id)["error_detail"] is None
        )
    finally:
        _alembic("upgrade", "head")
    assert _error_detail_column() is not None
    assert _run_ids() == ids_before
    assert _run_by_id(client, admin_headers, first_failed_id)["id"] == first_failed_id
