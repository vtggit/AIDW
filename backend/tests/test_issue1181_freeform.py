"""Issue #1181 — freeform proof: only an https first value of the client's
X-Forwarded-Proto is believed, and it can only upgrade the feed's links.

Two parts.  First, ``app/nginx.conf`` (comments stripped, blocks located by
matching braces): the ``map`` above the ``server`` block derives
``$client_scheme`` from ``$http_x_forwarded_proto`` — ``https`` for an
https first value, in any case and also with more values after a comma, and
the connection's own ``$scheme`` for everything else and without the header
— and ``location /api/`` sends exactly one X-Forwarded-Proto header, with
``$client_scheme``.  Second, the consequence in the feed: with the proof
rows and a page size of 1, the service document and a two-row set read
answer every ``@odata.context`` and ``@odata.nextLink`` with the scheme,
host and port that belong to the request — https only for an https first
value, the request's own host and port kept, once for a host that names a
port and once for one that does not — and with ``FEED_EXTERNAL_BASE_URL``
set the links carry that address as it is written, ahead of the header.
"""

import re

from fastapi import Depends, FastAPI, Request
from fastapi.testclient import TestClient
from test_issue465_freeform import FEED_KEY, PRINCIPAL, _basic, _seed
from test_issue811_freeform import (
    _NGINX_CONF,
    _directives_of_block,
    _location_blocks,
    _strip_nginx_comments,
)

import app.api.feed_odata as feed_odata
from app.api.feed_odata import router as feed_odata_router

# X-Forwarded-Proto value -> the scheme the feed answers with.  The first
# row is the request without the header at all.
PROTO_CASES = [
    (None, "http"),
    ("https", "https"),
    ("HTTPS, http", "https"),
    ("http", "http"),
    ("ftp", "http"),
    ("httpsx", "http"),
]

HOSTS = ("aidw.example:8010", "aidw.example")


def _map_block(code: str) -> tuple[str, str, list[tuple[str, str]]]:
    """Return ``(source, target, entries)`` of the conf's map block.

    ``entries`` is the list of ``(key, value)`` directives; nginx semantics
    apply when they are evaluated: a ``~*``/``~`` prefix marks a (case-
    insensitive / case-sensitive) regular expression, ``default`` the
    fallback, anything else an exact string.
    """
    match = re.search(r"\bmap\s+(\S+)\s+(\S+)\s*\{", code)
    assert match is not None, "app/nginx.conf has no map block"
    directives, closed = _directives_of_block(code, match.end())
    assert closed, "map block in app/nginx.conf is never closed"
    entries: list[tuple[str, str]] = []
    for directive in directives:
        parts = directive.rstrip(";").split(None, 1)
        assert len(parts) == 2, f"unreadable map entry: {directive!r}"
        entries.append((parts[0], parts[1]))
    assert entries, "the map block has no entries"
    return match.group(1), match.group(2), entries


def _map_value(entries: list[tuple[str, str]], value: str) -> str:
    """Evaluate the map's entries for one source value, nginx's rules."""
    fallback: str | None = None
    for key, entry_value in entries:
        if key == "default":
            fallback = entry_value
        elif key.startswith("~*"):
            if re.search(key[2:], value, re.IGNORECASE):
                return entry_value
        elif key.startswith("~"):
            if re.search(key[1:], value):
                return entry_value
        elif key == value:
            return entry_value
    assert fallback is not None, "the map has no default entry"
    return fallback


def test_issue1181_freeform(monkeypatch):
    # --- nginx: the map, and /api/ forwarding the mapped scheme -----------
    with open(_NGINX_CONF, encoding="utf-8") as fh:
        code = _strip_nginx_comments(fh.read())

    source, target, entries = _map_block(code)
    assert source == "$http_x_forwarded_proto"
    assert target == "$client_scheme"
    # The map sits above the server block it serves.
    assert (
        re.search(r"\bmap\b", code).start() < re.search(r"\bserver\s*\{", code).start()
    )

    # An https first value — any case, also with more values after a comma —
    # is believed; everything else, and no header (the empty value), keeps
    # the connection's own scheme.
    for proto, expected in [
        ("", "$scheme"),
        ("https", "https"),
        ("HTTPS, http", "https"),
        ("http", "$scheme"),
        ("ftp", "$scheme"),
        ("httpsx", "$scheme"),
    ]:
        assert _map_value(entries, proto) == expected, proto

    # location /api/ sends the proto header exactly once, with the mapped
    # scheme; the /assistant/ proxy is untouched and keeps $scheme.
    api_directives = _location_blocks(code)["/api/"]
    assert [
        directive
        for directive in api_directives
        if directive.startswith("proxy_set_header X-Forwarded-Proto ")
    ] == ["proxy_set_header X-Forwarded-Proto $client_scheme;"]
    assert (
        "proxy_set_header X-Forwarded-Proto $scheme;"
        in _location_blocks(code)["/assistant/"]
    )

    # --- the feed: the scheme upgrade, host and port kept ------------------
    _seed()
    app = FastAPI()
    seen_base_urls: list[str] = []

    def record_base_url(request: Request) -> None:
        seen_base_urls.append(str(request.base_url))

    app.include_router(feed_odata_router, dependencies=[Depends(record_base_url)])
    # One shared client for every feed request below. The host the request
    # is addressed to — with or without a port — is what the request's own
    # base_url carries; a Host header alone does not reach base_url, so the
    # host rides on the request URL, the Host header following it.
    client = TestClient(app)

    auth = {"Authorization": _basic(PRINCIPAL, FEED_KEY)}
    set_path = "/api/feed/v4/Feed_Proof_Orders"

    # Page size 1: the $top=2 read answers one row plus a nextLink.
    monkeypatch.setenv("FEED_PAGE_SIZE", "1")
    for proto, expected_scheme in PROTO_CASES:
        for host in HOSTS:
            base = f"{expected_scheme}://{host}"
            request_headers = {**auth, "Host": host}
            if proto is not None:
                request_headers["X-Forwarded-Proto"] = proto

            response = client.get(
                f"http://{host}/api/feed/v4/", headers=request_headers
            )
            assert response.status_code == 200
            # The host the request was addressed to — with or without a
            # port — is what its base_url carries, and the links anchor to it.
            assert seen_base_urls[-1] == f"http://{host}/"
            assert response.json()["@odata.context"] == (
                f"{base}/api/feed/v4/$metadata"
            )

            response = client.get(
                f"http://{host}{set_path}?$top=2", headers=request_headers
            )
            assert response.status_code == 200
            body = response.json()
            assert body["@odata.context"] == (
                f"{base}/api/feed/v4/$metadata#Feed_Proof_Orders"
            )
            # The link of this answer leads to the second row: one row is
            # served, so $skip=1 with the remaining $top=1 budget — under
            # the answer's own scheme, host and port.
            next_link = body["@odata.nextLink"]
            assert next_link.startswith(f"{base}/api/feed/v4/Feed_Proof_Orders?")
            assert "$skip=1" in next_link
            assert "$top=1" in next_link

    # --- FEED_EXTERNAL_BASE_URL: the setting wins, as it is written --------
    external = "http://feed.example.com"
    monkeypatch.setattr(feed_odata, "FEED_EXTERNAL_BASE_URL", external)
    for host in HOSTS:
        # The https header rides along: the setting still comes first and is
        # not upgraded.
        request_headers = {
            **auth,
            "Host": host,
            "X-Forwarded-Proto": "https",
        }
        response = client.get(f"http://{host}/api/feed/v4/", headers=request_headers)
        assert response.status_code == 200
        assert response.json()["@odata.context"] == (
            f"{external}/api/feed/v4/$metadata"
        )

        response = client.get(
            f"http://{host}{set_path}?$top=2", headers=request_headers
        )
        assert response.status_code == 200
        body = response.json()
        assert body["@odata.context"] == (
            f"{external}/api/feed/v4/$metadata#Feed_Proof_Orders"
        )
        assert body["@odata.nextLink"].startswith(
            f"{external}/api/feed/v4/Feed_Proof_Orders?"
        )
