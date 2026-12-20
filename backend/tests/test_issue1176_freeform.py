"""Proof for issue #1176 — the status an address answers with, and what a
service description is.

A server on 127.0.0.1 gives twelve answers, each at an address of its own:
a service description with one set, the same in UTF-16, the same without
its outer Edmx and DataServices, three error statuses whose reason phrases
and bodies hold the server's own text, an HTML page that is no XML, one
that is, an XML schema file, JSON, an empty body, and a redirect to itself.
For each address the discovery's status and detail, its run's status, the
datasets found, and the connection test's result are exactly what the issue
asks for — and no message holds the server's own text.
"""

import http.server
import threading
import urllib.parse
import xml.etree.ElementTree as ET

from app.discovery.schema_reader import holds_description
from app.egress.http import EgressError, EgressStatusError, fetch_bytes
from tests.test_issue435_freeform import (
    _create_config,
    _create_connection,
    _create_source,
    _create_test,
)

# The server's own text: it rides on every reason phrase and page body, and
# no stored message may hold it.
_SERVER_TEXT = "qxz1176"

_INNER = (
    '<EntityType Name="Customer">'
    '<Key><PropertyRef Name="Id"/></Key>'
    '<Property Name="Id" Type="Edm.Int32" Nullable="false"/>'
    '<Property Name="Name" Type="Edm.String"/>'
    "</EntityType>"
    '<EntityContainer Name="Issue1176Container">'
    '<EntitySet Name="Customers" EntityType="Issue1176Model.Customer"/>'
    "</EntityContainer>"
)
_EDMX_BODY = (
    '<edmx:Edmx Version="1.0" '
    'xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx">'
    "<edmx:DataServices>"
    '<Schema Namespace="Issue1176Model" '
    'xmlns="http://schemas.microsoft.com/ado/2006/04/edm">'
    + _INNER
    + "</Schema></edmx:DataServices></edmx:Edmx>"
)
_BARE_BODY = (
    '<Schema Namespace="Issue1176Model" '
    'xmlns="http://schemas.microsoft.com/ado/2006/04/edm">' + _INNER + "</Schema>"
)
_HTML_PAGE = (
    f"<html><head><title>page</title></head><body>"
    f"<p>{_SERVER_TEXT} html page, not xml: 1 < 2</p></body></html>".encode()
)
_XHTML_PAGE = (
    f'<html xmlns="http://www.w3.org/1999/xhtml"><head><title>page</title></head>'
    f"<body><p>{_SERVER_TEXT} xhtml page</p></body></html>".encode()
)
_XSD_BODY = (
    '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema" '
    'elementFormDefault="qualified">'
    f'<xs:element name="{_SERVER_TEXT}-root" type="xs:string"/>'
    "</xs:schema>".encode()
)
_JSON_BODY = f'{{"note": "{_SERVER_TEXT} json answer", "datasets": []}}'.encode()

_NOT_A_DESCRIPTION_422 = (
    422,
    "the address did not answer with an OData service description; "
    "check the endpoint URL",
)
_NOT_A_DESCRIPTION_UNREACHABLE = (
    "unreachable",
    "The address did not answer with an OData service description.",
)

# (metadata path, discovery status, discovery detail, run status,
#  datasets found, connection test status, connection test message)
_EXPECTED = [
    ("/desc", 200, None, "succeeded", 1, "ok", "Connection test succeeded."),
    ("/desc-utf16", 200, None, "succeeded", 1, "ok", "Connection test succeeded."),
    ("/desc-bare", 200, None, "succeeded", 1, "ok", "Connection test succeeded."),
    (
        "/missing",
        422,
        "the source answered HTTP 404 for its $metadata document; "
        "check the endpoint URL",
        "failed",
        0,
        "unreachable",
        "The source answered HTTP 404 for its $metadata document.",
    ),
    (
        "/gone",
        422,
        "the source answered HTTP 410 for its $metadata document; "
        "check the endpoint URL",
        "failed",
        0,
        "unreachable",
        "The source answered HTTP 410 for its $metadata document.",
    ),
    (
        "/boom",
        422,
        "the source answered HTTP 500 for its $metadata document",
        "failed",
        0,
        "unreachable",
        "The source answered HTTP 500 for its $metadata document.",
    ),
    ("/html", *_NOT_A_DESCRIPTION_422, "failed", 0, *_NOT_A_DESCRIPTION_UNREACHABLE),
    ("/xhtml", *_NOT_A_DESCRIPTION_422, "failed", 0, *_NOT_A_DESCRIPTION_UNREACHABLE),
    ("/xsd", *_NOT_A_DESCRIPTION_422, "failed", 0, *_NOT_A_DESCRIPTION_UNREACHABLE),
    ("/json", *_NOT_A_DESCRIPTION_422, "failed", 0, *_NOT_A_DESCRIPTION_UNREACHABLE),
    ("/empty", *_NOT_A_DESCRIPTION_422, "failed", 0, *_NOT_A_DESCRIPTION_UNREACHABLE),
    (
        "/loop",
        422,
        "source endpoint unreachable",
        "failed",
        0,
        "unreachable",
        "The source gave no usable answer.",
    ),
]

_ANSWERS = {
    "/desc": (200, "OK", _EDMX_BODY.encode(), "application/xml"),
    "/desc-utf16": (200, "OK", _EDMX_BODY.encode("utf-16"), "application/xml"),
    "/desc-bare": (200, "OK", _BARE_BODY.encode(), "application/xml"),
    "/missing": (
        404,
        f"{_SERVER_TEXT}-not-found",
        f"{_SERVER_TEXT} 404 page".encode(),
        "text/plain",
    ),
    "/gone": (
        410,
        f"{_SERVER_TEXT}-gone",
        f"{_SERVER_TEXT} 410 page".encode(),
        "text/plain",
    ),
    "/boom": (
        500,
        f"{_SERVER_TEXT}-boom",
        f"{_SERVER_TEXT} 500 page".encode(),
        "text/plain",
    ),
    "/html": (200, "OK", _HTML_PAGE, "text/html"),
    "/xhtml": (200, "OK", _XHTML_PAGE, "application/xhtml+xml"),
    "/xsd": (200, "OK", _XSD_BODY, "application/xml"),
    "/json": (200, "OK", _JSON_BODY, "application/json"),
    "/empty": (200, "OK", b"", "text/plain"),
}


def _start_server():
    """Start the in-process answer server on 127.0.0.1; return its base URL."""

    class Handler(http.server.BaseHTTPRequestHandler):
        base_url = ""

        def do_GET(self):
            path = urllib.parse.urlsplit(self.path).path
            if path == "/loop":
                # A redirect to itself: the fetch follows until it gives up.
                self.send_response(302)
                self.send_header("Location", f"{type(self).base_url}/loop")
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
    base_url = f"http://127.0.0.1:{server.server_address[1]}"
    Handler.base_url = base_url
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return base_url


def test_issue1176_freeform(client, admin_headers, user_headers, monkeypatch):
    monkeypatch.setattr("app.api.connection_tests.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    endpoint = _start_server()

    first = None
    for (
        path,
        disc_status,
        disc_detail,
        run_status,
        n_datasets,
        test_status,
        test_message,
    ) in _EXPECTED:
        source_id = _create_source(client, admin_headers)
        _create_connection(client, admin_headers, source_id, endpoint)
        _create_config(client, admin_headers, source_id, path.lstrip("/"))
        test_id = _create_test(client, admin_headers, source_id)

        # --- discovery: status and detail, run status, datasets found -------
        resp = client.post(f"/api/sources/{source_id}/discover", headers=admin_headers)
        assert resp.status_code == disc_status, resp.text
        if disc_status == 200:
            assert resp.json()["datasets_discovered"] == n_datasets
            run_id = resp.json()["discovery_run_id"]
        else:
            assert resp.json()["detail"] == disc_detail, resp.text
            runs = [
                r
                for r in client.get("/api/discovery-runs", headers=admin_headers).json()
                if r["source_id"] == source_id
            ]
            assert len(runs) == 1, runs
            run_id = runs[0]["id"]

        run = client.get(f"/api/discovery-runs/{run_id}", headers=admin_headers).json()
        assert run["status"] == run_status, run

        datasets = [
            d
            for d in client.get("/api/datasets", headers=admin_headers).json()
            if d["source_id"] == source_id
        ]
        assert len(datasets) == n_datasets, datasets
        if n_datasets:
            assert datasets[0]["name"] == "Customers", datasets

        # --- the connection test: 200, result stored, row agrees ------------
        resp = client.post(
            f"/api/connection-tests/{test_id}/run", headers=admin_headers
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["status"] == test_status, body
        assert body["message"] == test_message, body
        assert body["latency_ms"] is not None
        assert body["tested_at"] is not None

        row = client.get(
            f"/api/connection-tests/{test_id}", headers=admin_headers
        ).json()
        assert row["status"] == body["status"], row
        assert row["message"] == body["message"], row
        assert row["latency_ms"] == body["latency_ms"], row
        assert row["tested_at"] is not None

        # --- no message holds the server's own text --------------------------
        for message in filter(None, (disc_detail, body["message"], row["message"])):
            assert _SERVER_TEXT not in message, message

        if first is None:
            first = (source_id, test_id, run_id)

    # --- the error status it has: EgressStatusError carries the code --------
    try:
        fetch_bytes(f"{endpoint}/boom")
    except EgressStatusError as exc:
        # The message text is unchanged and holds the server's reason phrase,
        # so a person is shown the status (exc.status) and not the message.
        assert exc.status == 500
        assert str(exc) == f"HTTP 500 \u2014 {_SERVER_TEXT}-boom"
    else:
        raise AssertionError("fetch_bytes did not raise for the 500 answer")

    # --- a redirect loop stays a plain EgressError without a status ---------
    try:
        fetch_bytes(f"{endpoint}/loop")
    except EgressStatusError:
        raise AssertionError("a redirect loop is an answered HTTP error")
    except EgressError as exc:
        assert exc.status is None
    else:
        raise AssertionError("fetch_bytes did not raise for the redirect loop")

    # --- holds_description matches tag occurrences only ---------------------
    # The name in a namespace URI is not a tag occurrence.
    assert not holds_description(
        b'<foo xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx"/>'
    )
    assert not holds_description(b'<foo xmlns="http://www.w3.org/2001/XMLSchema"/>')
    # The name in text content is not a tag occurrence either.
    assert not holds_description(b"<p>See the Edmx and the Schema docs</p>")
    # A tag occurrence, with or without a prefix, still holds.
    assert holds_description(b'<edmx:Edmx xmlns:edmx="http://x"/>')
    assert holds_description(b'<Schema xmlns="http://x"/>')
    # The no-XML html answer really is no XML.
    try:
        ET.fromstring(_HTML_PAGE)
    except ET.ParseError:
        pass
    else:
        raise AssertionError("the html answer must not be well-formed XML")

    # --- Identity: the admin-only routes refuse a role 'user' ---------------
    first_source_id, first_test_id, first_run_id = first
    resp = client.post(f"/api/sources/{first_source_id}/discover", headers=user_headers)
    assert resp.status_code == 403, resp.text
    resp = client.post(
        f"/api/connection-tests/{first_test_id}/run", headers=user_headers
    )
    assert resp.status_code == 403, resp.text

    # The reads the user may make still answer.
    resp = client.get(f"/api/connection-tests/{first_test_id}", headers=user_headers)
    assert resp.status_code == 200, resp.text
    resp = client.get(f"/api/discovery-runs/{first_run_id}", headers=user_headers)
    assert resp.status_code == 200, resp.text

    # A request with no token is still refused as unauthenticated.
    resp = client.get(f"/api/connection-tests/{first_test_id}")
    assert resp.status_code == 401, resp.text
