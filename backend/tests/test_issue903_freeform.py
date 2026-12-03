"""Proof for issue #903 — egress credentials are scoped to the bound source.

Two sources (a and b) hold connections on ONE endpoint of a local HTTP
server (an OData double serving ``$metadata`` and one JSON page of two
orders) with their own basic credentials.  The double records the
``Authorization`` header of every request it receives, so each egress
path is proven to send exactly its own source's credential and never the
other source's:

* AC-1: unbound, ``credential_for_url`` on the shared endpoint is ``None``
  (the longest match belongs to two sources) and a warning is logged that
  names only the number of sources — never the URL or a credential.
  Bound via ``for_source`` to a / b it returns a's / b's credential, and
  the previous binding is restored on exit.
* AC-2/AC-3/AC-4: discovery, an ingest run (page requests plus its
  post-run profiling pass) and the Profile action send only the bound
  source's header; a connection test sends exactly one request with its
  source's header.
* Identity: a second pass as a non-admin (role ``user``) asserts the
  admin-only egress controls are unavailable (403) while the page data
  still renders (the Sources screen's list is served to the non-admin).
"""

import base64
import http.server
import json
import logging
import threading
import urllib.parse

from app.egress.http import credential_for_url, for_source

_EDMX = (
    b'<?xml version="1.0" encoding="utf-8"?>\n'
    b'<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">\n'
    b"  <edmx:DataServices>\n"
    b'    <Schema Namespace="NW" xmlns="http://docs.oasis-open.org/odata/ns/edm">\n'
    b'      <EntityType Name="Order">\n'
    b'        <Key><PropertyRef Name="OrderID"/></Key>\n'
    b'        <Property Name="OrderID" Type="Edm.Int32" Nullable="false"/>\n'
    b'        <Property Name="CreatedDateTime" Type="Edm.DateTimeOffset"/>\n'
    b'        <Property Name="Amount" Type="Edm.Decimal"/>\n'
    b'        <Property Name="Customer" Type="Edm.String"/>\n'
    b"      </EntityType>\n"
    b'      <EntityContainer Name="C">\n'
    b'        <EntitySet Name="Orders" EntityType="NW.Order"/>\n'
    b"      </EntityContainer>\n"
    b"    </Schema>\n"
    b"  </edmx:DataServices>\n"
    b"</edmx:Edmx>\n"
)

_ORDERS_PAGE = json.dumps(
    {
        "value": [
            {
                "OrderID": 1,
                "CreatedDateTime": "2024-01-02T00:00:00Z",
                "Amount": 10.5,
                "Customer": "ALFKI",
            },
            {
                "OrderID": 2,
                "CreatedDateTime": "2024-01-03T00:00:00Z",
                "Amount": 20.25,
                "Customer": "ANATR",
            },
        ]
    }
).encode("utf-8")

PRINCIPAL_A = "principal-a"
PRINCIPAL_B = "principal-b"
SECRET_A = "issue903-secret-a"
SECRET_B = "issue903-secret-b"
SECRET_A_ENV = "SOURCE_SECRET_AIDW_ISSUE903_A"
SECRET_B_ENV = "SOURCE_SECRET_AIDW_ISSUE903_B"

AUTH_A = "Basic " + base64.b64encode(f"{PRINCIPAL_A}:{SECRET_A}".encode()).decode(
    "ascii"
)
AUTH_B = "Basic " + base64.b64encode(f"{PRINCIPAL_B}:{SECRET_B}".encode()).decode(
    "ascii"
)


def _make_handler(recorded: list):
    """Build a handler that records every request's Authorization header, serves
    $metadata with the one-Orders-set EDMX, and every other path with the
    two-order JSON page."""

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 - http.server API
            with _RECORD_LOCK:
                recorded.append(self.headers.get("Authorization"))
            path = urllib.parse.urlsplit(self.path).path
            if path == "/" or path.endswith("$metadata"):
                body, content_type = _EDMX, "application/xml"
            else:
                body, content_type = _ORDERS_PAGE, "application/json"
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):  # silence default stderr logging
            return

    return _Handler


_RECORD_LOCK = threading.Lock()


def _snapshot(recorded: list) -> list:
    with _RECORD_LOCK:
        return list(recorded)


def test_issue903_freeform(client, admin_headers, monkeypatch):
    monkeypatch.setenv(SECRET_A_ENV, SECRET_A)
    monkeypatch.setenv(SECRET_B_ENV, SECRET_B)
    # 127.0.0.1 must pass the egress destination policy no matter how the
    # ambient environment is configured.
    monkeypatch.delenv("EGRESS_POLICY", raising=False)
    monkeypatch.delenv("EGRESS_ALLOWED_HOSTS", raising=False)

    recorded: list = []
    server = http.server.HTTPServer(("127.0.0.1", 0), _make_handler(recorded))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        # --- Two sources, one shared endpoint, credentials of their own -----
        def _make_source(name: str, principal: str, secret_env: str) -> str:
            resp = client.post(
                "/api/sources",
                json={"name": name, "type": "odata"},
                headers=admin_headers,
            )
            assert resp.status_code == 201, resp.text
            source_id = resp.json()["id"]
            resp = client.post(
                "/api/source-connections",
                json={
                    "name": f"conn-{name}",
                    "endpoint": base,
                    "protocol_version": "V4",
                    "source_id": source_id,
                },
                headers=admin_headers,
            )
            assert resp.status_code == 201, resp.text
            resp = client.post(
                "/api/source-credentials",
                json={
                    "name": f"cred-{name}",
                    "auth_scheme": "basic",
                    "principal": principal,
                    "secret_ref": secret_env,
                    "source_id": source_id,
                },
                headers=admin_headers,
            )
            assert resp.status_code == 201, resp.text
            return source_id

        source_a = _make_source("issue903-source-a", PRINCIPAL_A, SECRET_A_ENV)
        source_b = _make_source("issue903-source-b", PRINCIPAL_B, SECRET_B_ENV)

        # --- The binding ------------------------------------------------------
        target = f"{base}/Orders"
        # No source bound: the endpoint is shared by two sources, so no
        # credential is sent — and the warning counts the sources without
        # naming the URL or a credential.
        records: list = []

        class _Capture(logging.Handler):
            def emit(self, record):
                records.append(record)

        egress_logger = logging.getLogger("app.egress.http")
        capture = _Capture()
        previous_level = egress_logger.level
        egress_logger.addHandler(capture)
        egress_logger.setLevel(logging.WARNING)
        try:
            assert credential_for_url(target) is None
        finally:
            egress_logger.removeHandler(capture)
            egress_logger.setLevel(previous_level)

        warnings = [r for r in records if r.levelno >= logging.WARNING]
        assert warnings, "expected a warning for the source-ambiguous endpoint"
        message = " | ".join(r.getMessage() for r in warnings)
        assert "2" in message
        assert base not in message
        assert "127.0.0.1" not in message
        for never in (
            PRINCIPAL_A,
            PRINCIPAL_B,
            SECRET_A,
            SECRET_B,
            SECRET_A_ENV,
            SECRET_B_ENV,
        ):
            assert never not in message

        # Bound to a / b, only that source's credential resolves; the previous
        # binding is restored on exit (nested binding included).
        with for_source(source_a):
            cred = credential_for_url(target)
            assert cred is not None and cred["principal"] == PRINCIPAL_A
            with for_source(source_b):
                inner = credential_for_url(target)
                assert inner is not None and inner["principal"] == PRINCIPAL_B
            restored = credential_for_url(target)
            assert restored is not None and restored["principal"] == PRINCIPAL_A
        # Out of every binding again: ambiguous -> None.
        assert credential_for_url(target) is None

        # --- Discovery sends only its own source's header ---------------------
        monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)

        with _RECORD_LOCK:
            recorded.clear()
        resp = client.post(f"/api/sources/{source_b}/discover", headers=admin_headers)
        assert resp.status_code == 200, resp.text
        assert resp.json()["datasets_discovered"] == 1, resp.text
        seen = _snapshot(recorded)
        assert seen and set(seen) == {AUTH_B}, seen

        with _RECORD_LOCK:
            recorded.clear()
        resp = client.post(f"/api/sources/{source_a}/discover", headers=admin_headers)
        assert resp.status_code == 200, resp.text
        assert resp.json()["datasets_discovered"] == 1, resp.text
        seen = _snapshot(recorded)
        assert seen and set(seen) == {AUTH_A}, seen

        def _dataset(source_id: str) -> str:
            listing = client.get("/api/datasets", headers=admin_headers).json()
            return next(d["id"] for d in listing if d["source_id"] == source_id)

        _dataset(source_a)
        dataset_b = _dataset(source_b)

        # --- An ingest run on b: page requests + profiling pass, only b -------
        monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
        resp = client.post(
            "/api/pipelines",
            json={
                "name": "issue903-pipeline-b",
                "dataset_id": dataset_b,
                "cdc_pattern": "cursor",
            },
            headers=admin_headers,
        )
        assert resp.status_code == 201, resp.text
        pipeline_id = resp.json()["id"]

        with _RECORD_LOCK:
            recorded.clear()
        resp = client.post(f"/api/pipelines/{pipeline_id}/runs", headers=admin_headers)
        assert resp.status_code == 201, resp.text
        body = resp.json()
        assert body["status"] == "succeeded", body
        assert body.get("profile") is not None, body
        seen = _snapshot(recorded)
        assert len(seen) >= 2, seen
        assert set(seen) == {AUTH_B}, seen

        # --- The Profile action sends only its own source's header ------------
        monkeypatch.setattr("app.api.profiling.ENABLE_INAPI_EGRESS", True)

        with _RECORD_LOCK:
            recorded.clear()
        resp = client.post(f"/api/sources/{source_a}/profile", headers=admin_headers)
        assert resp.status_code == 200, resp.text
        seen = _snapshot(recorded)
        assert seen and set(seen) == {AUTH_A}, seen

        # --- A connection test: exactly one request, with its header ----------
        monkeypatch.setattr("app.api.connection_tests.ENABLE_INAPI_EGRESS", True)
        resp = client.post(
            "/api/connection-tests",
            json={"name": "issue903-connection-test-a", "source_id": source_a},
            headers=admin_headers,
        )
        assert resp.status_code == 201, resp.text
        test_id = resp.json()["id"]

        with _RECORD_LOCK:
            recorded.clear()
        resp = client.post(
            f"/api/connection-tests/{test_id}/run", headers=admin_headers
        )
        assert resp.status_code == 200, resp.text
        assert resp.json()["status"] == "ok", resp.text
        assert _snapshot(recorded) == [AUTH_A]

        # --- Identity: the same controls, from a non-admin (role user) --------
        # The page's egress actions (Test, Discover) are admin-only; for a
        # non-admin they are unavailable (403), while the page data the
        # Sources screen renders (the source list) is still served.
        user_headers = {"Authorization": "Bearer dev-secret-token:user"}
        resp = client.post(f"/api/sources/{source_a}/discover", headers=user_headers)
        assert resp.status_code == 403, resp.text
        resp = client.post(f"/api/connection-tests/{test_id}/run", headers=user_headers)
        assert resp.status_code == 403, resp.text
        resp = client.get("/api/sources", headers=user_headers)
        assert resp.status_code == 200, resp.text
        names = {s["name"] for s in resp.json()}
        assert {"issue903-source-a", "issue903-source-b"} <= names
    finally:
        server.shutdown()
        server.server_close()
