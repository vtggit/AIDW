"""Issue #925 — freeform proof: the API proxy forwards the client's port.

Two parts.  First, ``app/nginx.conf`` (its location blocks located by
matching braces, comments stripped) must proxy ``/api/`` with
``proxy_set_header Host $http_host;`` — the request's Host header
verbatim — and not with ``$host``, which drops the port the client used.
Second, the consequence the proxy setting protects: the feed builds
``@odata.nextLink`` URLs from the Host header it receives, so a paged read
issued with ``Host: aidw.example:8010`` must answer with a nextLink that
keeps the ``aidw.example:8010`` authority.
"""

from fastapi import FastAPI
from fastapi.testclient import TestClient
from test_issue465_freeform import FEED_KEY, PRINCIPAL, _basic, _seed
from test_issue811_freeform import (
    _NGINX_CONF,
    _location_blocks,
    _strip_nginx_comments,
)

from app.api.feed_odata import router as feed_odata_router


def test_issue925_freeform(monkeypatch):
    # nginx: /api/ forwards the client's Host header verbatim, port and
    # all. $host would strip the port and the feed's nextLink URLs would
    # lose it with it.
    with open(_NGINX_CONF, encoding="utf-8") as fh:
        code = _strip_nginx_comments(fh.read())
    api_directives = _location_blocks(code)["/api/"]
    assert "proxy_set_header Host $http_host;" in api_directives
    assert "proxy_set_header Host $host;" not in api_directives

    # The link: a one-row page means $top=2 pages, and the nextLink must
    # carry the authority the client put in Host.
    _seed()
    app = FastAPI()
    app.include_router(feed_odata_router)
    client = TestClient(app)

    monkeypatch.setenv("FEED_PAGE_SIZE", "1")
    response = client.get(
        "/api/feed/v4/Feed_Proof_Orders?$top=2",
        headers={
            "Authorization": _basic(PRINCIPAL, FEED_KEY),
            "Host": "aidw.example:8010",
        },
    )
    assert response.status_code == 200
    next_link = response.json()["@odata.nextLink"]
    assert next_link.startswith(
        "http://aidw.example:8010/api/feed/v4/Feed_Proof_Orders?"
    )
