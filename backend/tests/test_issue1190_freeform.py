"""Issue #1190 freeform proof — the page's continuation link and per-request paging, one
test.

Real Postgres; the page fetch is replaced by a stub source that serves two rows a page and
links a page to the next while its request has rows left under $top — the full next address
in ``d.__next`` as a V2 source, a relative link in ``@odata.nextLink`` as a V4 source, which
resolves against the URL of the fetched page that returned it, not the original source
endpoint. Every step runs for both protocol versions, each with a new source and pipeline:

* 12 rows — one run stores all 12 in 7 requests; the ones the run builds itself have no
  ``$skip``, ``$skip=5`` and ``$skip=10``; the run is not capped and the watermark is the
  last row's date;
* 3 rows — one run stores all 3 in 2 requests;
* links that go on past ``$top`` — one run stores all 12 in 6 requests, none of them with
  ``$skip``;
* a link to another host — ``https://other.example/...`` and ``//other.example/...`` each
  fail the run before that host is asked; the error names the host, one request made;
* a source that ignores ``$skip`` — asked with no ``$skip`` and with ``$skip=5``, it
  replays the first page: the run fails with "served the same page again" before that page
  is stored, and the 5 rows read before stay stored;
* a link that is the number 7 — the run fails with "is not a string", naming the field.
"""

import json
import urllib.parse

ENDPOINT = "https://svc1190.example/odata"
OTHER_HOST_ABS = "https://other.example/odata/Orders?$top=5"
OTHER_HOST_REL = "//other.example/odata/Orders?$top=5"
PAGE_ROWS = 2
# the stub's own links carry this marker; the requests the run builds itself do not
_MARK = "__p1190"

_EDMX = b"""<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="NW" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Order">
        <Key><PropertyRef Name="OrderID"/></Key>
        <Property Name="OrderID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="OrderDate" Type="Edm.DateTimeOffset"/>
        <Property Name="Freight" Type="Edm.Decimal"/>
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="Orders" EntityType="NW.Order"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>"""


def _row(order_id, order_date):
    return {"OrderID": order_id, "OrderDate": order_date, "Freight": 10.0 + order_id}


def _rows(n, month):
    return [_row(i, f"2026-{month}-{i:02d}T00:00:00Z") for i in range(1, n + 1)]


class _StubSource:
    """A source that serves two rows a page of *rows*, linking a page to the next while its
    request has rows left under $top — ``past_top`` links while the SET has rows left (the
    link goes on past $top); ``ignore_skip`` makes the requests the run itself builds ignore
    $skip and replay the set from its first row (its own links still advance). A V2 source
    writes the full next address in ``d.__next``, a V4 source a relative link in
    ``@odata.nextLink``. ``broken_link`` (a link to another host, or a non-string) replaces
    the first page's link. The stub's own links carry a marker parameter, so the requests
    the run builds itself are told apart from the pages its links add."""

    def __init__(
        self,
        rows,
        version,
        past_top=False,
        ignore_skip=False,
        broken_link=None,
    ):
        self.rows = rows
        self.version = version
        self.past_top = past_top
        self.ignore_skip = ignore_skip
        self.broken_link = broken_link
        self.calls: list[str] = []

    def fetch(self, url, timeout=None):
        self.calls.append(url)
        query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query))
        top = int(query.get("$top", "500") or 500)
        skip = int(query.get("$skip", "0") or 0)
        if self.ignore_skip and _MARK not in query:
            # a request the run built itself: the source does not honour its $skip
            skip = 0
        # the request a linked page belongs to started at its marker offset; a request
        # the run built itself starts at its own $skip
        req_start = int(query[_MARK]) if _MARK in query else skip
        end = len(self.rows) if self.past_top else min(len(self.rows), req_start + top)
        page = self.rows[skip : min(skip + PAGE_ROWS, end)]
        if self.broken_link is not None and skip == 0:
            link = self.broken_link
        elif skip + PAGE_ROWS < end:
            relative = f"Orders?$top={top}&$skip={skip + PAGE_ROWS}&{_MARK}={req_start}"
            # a V2 source writes the full address in d.__next; a V4 one, a relative link
            link = relative if self.version == "V4" else ENDPOINT + "/" + relative
        else:
            link = None
        if self.version == "V2":
            d = {"results": page}
            if link is not None:
                d["__next"] = link
            return json.dumps({"d": d}).encode()
        body = {"value": page}
        if link is not None:
            body["@odata.nextLink"] = link
        return json.dumps(body).encode()


def _make_source_and_pipeline(client, admin_headers, monkeypatch, tag, version):
    """A fresh OData source (protocol *version*) + connection + discovered dataset + cursor
    pipeline, namespaced by tag so the steps never see each other's rows."""
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.discovery.service._fetch_metadata", lambda url, timeout=30: _EDMX
    )
    r = client.post(
        "/api/sources",
        json={"name": f"r1190-{tag}", "type": "odata"},
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    source_id = r.json()["id"]
    r = client.post(
        "/api/source-connections",
        json={
            "name": f"conn-{tag}",
            "endpoint": ENDPOINT,
            "protocol_version": version,
            "source_id": source_id,
        },
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    r = client.post(
        "/api/odata-service-configs",
        json={
            "name": f"cfg-{tag}",
            "metadata_path": "$metadata",
            "default_entity_set": "Orders",
            "source_id": source_id,
        },
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    r = client.post(f"/api/sources/{source_id}/discover", headers=admin_headers)
    assert r.status_code == 200, r.text
    dataset_id = next(
        d["id"]
        for d in client.get("/api/datasets", headers=admin_headers).json()
        if d["source_id"] == source_id
    )
    r = client.post(
        "/api/pipelines",
        json={"name": f"pipe-{tag}", "dataset_id": dataset_id, "cdc_pattern": "cursor"},
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    return r.json()["id"], dataset_id


def _run(client, admin_headers, pipeline_id):
    r = client.post(f"/api/pipelines/{pipeline_id}/runs", headers=admin_headers)
    assert r.status_code == 201, r.text
    return r.json()


def _watermark(client, admin_headers, pipeline_id):
    rows = [
        c
        for c in client.get("/api/delta-cursors", headers=admin_headers).json()
        if c["pipeline_id"] == pipeline_id
    ]
    assert len(rows) == 1
    return rows[0]["cursor_value"]


def _stored_keys(client, admin_headers, dataset_id):
    return {
        r["business_key"]
        for r in client.get("/api/ingested-records", headers=admin_headers).json()
        if r["dataset_id"] == dataset_id
    }


def _skip_of(url):
    return dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query)).get("$skip")


def _run_requests(calls):
    """The requests the run built itself: its page URLs carry $orderby, the stub's own
    links do not."""
    return [c for c in calls if "$orderby" in urllib.parse.unquote(c)]


def _linked_paths(calls):
    """The URL paths of the pages the run's links added — the stub's links carry its
    marker parameter, the requests the run builds itself do not."""
    return [
        urllib.parse.urlsplit(c).path for c in calls if _MARK in urllib.parse.unquote(c)
    ]


def _step_twelve_rows(client, admin_headers, monkeypatch, version):
    """12 rows, two a page, a link to the next page while the request has rows left
    under $top — one run stores them all; the facts are the run body, the requests
    the run built itself and their $skip, the paths of the pages its links added,
    the watermark and the stored business keys."""
    tag = f"{version.lower()}-12"
    pid, did = _make_source_and_pipeline(
        client, admin_headers, monkeypatch, tag, version
    )
    stub = _StubSource(_rows(12, "01"), version)
    monkeypatch.setattr("app.ingest.service._fetch_page", stub.fetch)
    body = _run(client, admin_headers, pid)
    return {
        "status": body["status"],
        "rows_read": body["rows_read"],
        "inserts": body["inserts"],
        "capped": body["capped"],
        "requests": len(stub.calls),
        "own_skips": [_skip_of(u) for u in _run_requests(stub.calls)],
        "linked_paths": _linked_paths(stub.calls),
        "watermark": _watermark(client, admin_headers, pid),
        "stored": _stored_keys(client, admin_headers, did),
    }


def _step_three_rows(client, admin_headers, monkeypatch, version):
    tag = f"{version.lower()}-3"
    pid, did = _make_source_and_pipeline(
        client, admin_headers, monkeypatch, tag, version
    )
    stub = _StubSource(_rows(3, "02"), version)
    monkeypatch.setattr("app.ingest.service._fetch_page", stub.fetch)
    body = _run(client, admin_headers, pid)
    return {
        "status": body["status"],
        "rows_read": body["rows_read"],
        "inserts": body["inserts"],
        "requests": len(stub.calls),
        "own_skips": [_skip_of(u) for u in _run_requests(stub.calls)],
        "linked_paths": _linked_paths(stub.calls),
        "watermark": _watermark(client, admin_headers, pid),
        "stored": _stored_keys(client, admin_headers, did),
    }


def _step_links_past_top(client, admin_headers, monkeypatch, version):
    tag = f"{version.lower()}-pasttop"
    pid, did = _make_source_and_pipeline(
        client, admin_headers, monkeypatch, tag, version
    )
    stub = _StubSource(_rows(12, "01"), version, past_top=True)
    monkeypatch.setattr("app.ingest.service._fetch_page", stub.fetch)
    body = _run(client, admin_headers, pid)
    return {
        "status": body["status"],
        "rows_read": body["rows_read"],
        "inserts": body["inserts"],
        "capped": body["capped"],
        "requests": len(stub.calls),
        "own_skips": [_skip_of(u) for u in _run_requests(stub.calls)],
        "linked_paths": _linked_paths(stub.calls),
        "watermark": _watermark(client, admin_headers, pid),
        "stored": _stored_keys(client, admin_headers, did),
    }


def _step_other_host(client, admin_headers, monkeypatch, version, label):
    """One run whose first page links to another host — https://other.example/...
    for label "abs", //other.example/... for "rel"."""
    link = OTHER_HOST_ABS if label == "abs" else OTHER_HOST_REL
    tag = f"{version.lower()}-other-{label}"
    pid, _did = _make_source_and_pipeline(
        client, admin_headers, monkeypatch, tag, version
    )
    stub = _StubSource(_rows(2, "04"), version, broken_link=link)
    monkeypatch.setattr("app.ingest.service._fetch_page", stub.fetch)
    body = _run(client, admin_headers, pid)
    return {
        "status": body["status"],
        "error": body.get("error_detail"),
        "requests": len(stub.calls),
        "watermark": _watermark(client, admin_headers, pid),
    }


def _step_no_skip(client, admin_headers, monkeypatch, version):
    """A source that ignores $skip — the requests the run builds itself replay the
    first page; the stub's own links still advance."""
    tag = f"{version.lower()}-noskip"
    pid, did = _make_source_and_pipeline(
        client, admin_headers, monkeypatch, tag, version
    )
    stub = _StubSource(_rows(5, "03"), version, ignore_skip=True)
    monkeypatch.setattr("app.ingest.service._fetch_page", stub.fetch)
    body = _run(client, admin_headers, pid)
    return {
        "status": body["status"],
        "error": body.get("error_detail"),
        "first_skip": _skip_of(stub.calls[0]),
        "last_skip": _skip_of(stub.calls[-1]),
        "requests": len(stub.calls),
        "stored": _stored_keys(client, admin_headers, did),
        "watermark": _watermark(client, admin_headers, pid),
    }


def _step_link_not_string(client, admin_headers, monkeypatch, version):
    """One run whose first page's link is the number 7."""
    tag = f"{version.lower()}-notstring"
    pid, _did = _make_source_and_pipeline(
        client, admin_headers, monkeypatch, tag, version
    )
    stub = _StubSource(_rows(2, "05"), version, broken_link=7)
    monkeypatch.setattr("app.ingest.service._fetch_page", stub.fetch)
    body = _run(client, admin_headers, pid)
    return {
        "status": body["status"],
        "error": body.get("error_detail"),
        "requests": len(stub.calls),
        "watermark": _watermark(client, admin_headers, pid),
    }


def test_issue1190_freeform(client, admin_headers, monkeypatch):
    """Issue #1190 freeform proof: the page's continuation link and the per-request
    paging, through the run's public route. The setup and every step are the stub
    source and the fresh source + pipeline per step, per protocol version; the
    assertions below are the proof of each behaviour the issue names."""
    monkeypatch.delenv("INGEST_MAX_ROWS_PER_RUN", raising=False)
    monkeypatch.setattr("app.ingest.service._PAGE_SIZE", 5)
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.profiling.service._fetch_rows", lambda url: b'{"value": []}'
    )

    for version in ("V2", "V4"):
        # 12 rows: one run stores all 12, in 7 requests — the ones the run builds
        # itself have no $skip, $skip=5 and $skip=10; the run is not capped and the
        # watermark is the last row's date
        result = _step_twelve_rows(client, admin_headers, monkeypatch, version)
        assert result["status"] == "succeeded", (version, result)
        assert result["rows_read"] == 12
        assert result["inserts"] == 12
        assert result["capped"] is False
        assert result["requests"] == 7
        assert result["own_skips"] == [None, "5", "10"]
        # every page a link added landed on the fetched page's own address — a
        # relative continuation resolves against the URL of the page that
        # returned it, not the original source endpoint
        assert result["linked_paths"] == ["/odata/Orders"] * 4
        assert result["watermark"] == "2026-01-12T00:00:00Z"
        assert result["stored"] == {str(i) for i in range(1, 13)}

        # 3 rows: one run stores all 3, in 2 requests
        result = _step_three_rows(client, admin_headers, monkeypatch, version)
        assert result["status"] == "succeeded", (version, result)
        assert result["rows_read"] == 3
        assert result["inserts"] == 3
        assert result["requests"] == 2
        assert result["own_skips"] == [None]
        assert result["linked_paths"] == ["/odata/Orders"]
        assert result["watermark"] == "2026-02-03T00:00:00Z"
        assert result["stored"] == {"1", "2", "3"}

        # links that go on past $top: one run stores all 12, in 6 requests — the
        # run builds only its first page, with no $skip, and the links are
        # followed to the end of the set, with no further request after it
        result = _step_links_past_top(client, admin_headers, monkeypatch, version)
        assert result["status"] == "succeeded", (version, result)
        assert result["rows_read"] == 12
        assert result["inserts"] == 12
        assert result["capped"] is False
        assert result["requests"] == 6
        assert result["own_skips"] == [None]
        assert result["linked_paths"] == ["/odata/Orders"] * 5
        assert result["watermark"] == "2026-01-12T00:00:00Z"
        assert result["stored"] == {str(i) for i in range(1, 13)}

        # a link to another host — https://other.example/... and
        # //other.example/... — fails the run before that host is asked: the
        # error names the host, and only one request was made
        for label in ("abs", "rel"):
            result = _step_other_host(
                client, admin_headers, monkeypatch, version, label
            )
            assert result["status"] == "failed", (version, label, result)
            assert "other.example" in result["error"]
            assert result["requests"] == 1
            assert result["watermark"] is None

        # a source that ignores $skip: asked with no $skip and with $skip=5, it
        # replays the first page — the run fails with the repeated-page message
        # before that page is stored, and the 5 rows read before stay stored
        result = _step_no_skip(client, admin_headers, monkeypatch, version)
        assert result["status"] == "failed", (version, result)
        assert "served the same page again" in result["error"]
        assert result["first_skip"] is None
        assert result["last_skip"] == "5"
        assert result["requests"] == 4
        assert result["stored"] == {str(i) for i in range(1, 6)}
        assert result["watermark"] is None

        # a link that is the number 7 fails the run, naming the field
        result = _step_link_not_string(client, admin_headers, monkeypatch, version)
        assert result["status"] == "failed", (version, result)
        assert result["error"] == (
            "__next is not a string"
            if version == "V2"
            else "@odata.nextLink is not a string"
        )
        assert result["requests"] == 1
        assert result["watermark"] is None
