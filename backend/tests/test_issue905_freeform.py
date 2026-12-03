"""Issue #905 freeform proof — one test, stubbed fetch, real Postgres.

Proves, in a single test:
* a source that ignores ``$skip`` — every request answers the same full page — fails
  the run on the repeated page, before that page is stored: the rows of the first page
  stay and the watermark is left unset;
* a source whose ``@odata.nextLink`` leads back to the page just served fails the run
  the same way after the link is followed once;
* a source that serves distinct pages succeeds, with the watermark at the last row's
  timestamp.
"""

import json
import urllib.parse

ENDPOINT = "https://svc.example/odata"

_EDMX = b"""<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="NW" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Order">
        <Key><PropertyRef Name="OrderID"/></Key>
        <Property Name="OrderID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="OrderDate" Type="Edm.DateTimeOffset"/>
        <Property Name="Freight" Type="Edm.Decimal"/>
        <Property Name="ShipCountry" Type="Edm.String"/>
        <Property Name="CustomerID" Type="Edm.Int32"/>
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="Orders" EntityType="NW.Order"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>"""


def _row(order_id, order_date):
    return {
        "OrderID": order_id,
        "OrderDate": order_date,
        "Freight": 10.0 + order_id,
        "ShipCountry": "USA",
        "CustomerID": 100 + order_id,
    }


def _page(rows, next_link=None):
    body = {"value": rows}
    if next_link is not None:
        body["@odata.nextLink"] = next_link
    return json.dumps(body).encode()


def _make_pipeline(client, admin_headers, monkeypatch, tag):
    """A fresh OData source + connection + discovered dataset + cursor pipeline, namespaced by
    tag so the scenarios never see each other's rows."""
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.discovery.service._fetch_metadata", lambda url: _EDMX)
    sid = client.post(
        "/api/sources",
        json={"name": f"nw{tag}", "type": "odata"},
        headers=admin_headers,
    ).json()["id"]
    client.post(
        "/api/source-connections",
        json={
            "name": f"conn{tag}",
            "endpoint": ENDPOINT,
            "protocol_version": "V4",
            "source_id": sid,
        },
        headers=admin_headers,
    )
    client.post(
        "/api/odata-service-configs",
        json={
            "name": f"cfg{tag}",
            "metadata_path": "$metadata",
            "default_entity_set": "Orders",
            "source_id": sid,
        },
        headers=admin_headers,
    )
    client.post(f"/api/sources/{sid}/discover", headers=admin_headers)
    did = next(
        d["id"]
        for d in client.get("/api/datasets", headers=admin_headers).json()
        if d["source_id"] == sid
    )
    pid = client.post(
        "/api/pipelines",
        json={"name": f"pipe{tag}", "dataset_id": did, "cdc_pattern": "cursor"},
        headers=admin_headers,
    ).json()["id"]
    return pid, did


def _arm(client, admin_headers, monkeypatch, pages):
    """Enable in-API egress and replace the ingest fetch with a stub that answers the given
    pages in order and, for every request beyond the last one, serves the last page again —
    a repeating source — recording each requested URL; the 21st request raises, so a paging
    loop cannot hang the test. Also quiets the §6 profiler egress. Calling it again re-arms
    a fresh stub for the next run."""
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    calls = []

    def fake_fetch(url, *args, **kwargs):
        calls.append(url)
        if len(calls) > 20:
            raise AssertionError(
                f"paging loop — 20 requests answered, still fetching {url}"
            )
        return pages[min(len(calls), len(pages)) - 1]

    monkeypatch.setattr("app.ingest.service._fetch_page", fake_fetch)
    monkeypatch.setattr(
        "app.profiling.service._fetch_rows",
        lambda url: _page([_row(1, "1998-05-01T00:00:00Z")]),
    )
    return calls


def _run(client, admin_headers, pid):
    r = client.post(f"/api/pipelines/{pid}/runs", headers=admin_headers)
    assert r.status_code == 201, r.text
    return r.json()


def _cursor_value(client, admin_headers, pid):
    rows = [
        c
        for c in client.get("/api/delta-cursors", headers=admin_headers).json()
        if c["pipeline_id"] == pid
    ]
    assert len(rows) == 1
    return rows[0]["cursor_value"]


def _oplog(client, admin_headers, did):
    return [
        r
        for r in client.get("/api/ingested-records", headers=admin_headers).json()
        if r["dataset_id"] == did
    ]


def _unq(url):
    return urllib.parse.unquote(url)


def test_issue905_freeform(client, admin_headers, monkeypatch):
    # the shape of this proof: pages of three entries, runs capped at four rows
    monkeypatch.setattr("app.ingest.service._PAGE_SIZE", 3)
    monkeypatch.setenv("INGEST_MAX_ROWS_PER_RUN", "4")

    t1, t2 = "1998-05-01T00:00:00Z", "1998-05-02T00:00:00Z"

    # --- 1. a source that ignores $skip: the repeated page fails the run --------
    pid, did = _make_pipeline(client, admin_headers, monkeypatch, "905a")
    calls = _arm(
        client,
        admin_headers,
        monkeypatch,
        [_page([_row(1, t1), _row(2, t1), _row(3, t1)])],
    )
    body = _run(client, admin_headers, pid)
    assert body["status"] == "failed"
    assert "served the same page again" in body["error_detail"]
    # the first (full) page was requested, it carried no nextLink, the run asked for
    # the next page itself ($skip=3), and that repeated page failed the run
    assert len(calls) == 2
    assert "$skip=3" in _unq(calls[1])
    # the first page's rows stay stored; the repeated page stored nothing
    oplog = _oplog(client, admin_headers, did)
    assert {r["business_key"] for r in oplog} == {"1", "2", "3"}
    # a failed run leaves the watermark unset
    assert _cursor_value(client, admin_headers, pid) is None

    # --- 2. a nextLink that leads back to the page just served ------------------
    pid, did = _make_pipeline(client, admin_headers, monkeypatch, "905b")
    calls = _arm(
        client,
        admin_headers,
        monkeypatch,
        [_page([_row(1, t1), _row(2, t1)], ENDPOINT + "/Orders?$page=1")],
    )
    body = _run(client, admin_headers, pid)
    assert body["status"] == "failed"
    assert "served the same page again" in body["error_detail"]
    # the nextLink (same origin as the endpoint) was followed, and the page it leads
    # back to is identical to the one just served — the run fails after 2 requests
    assert len(calls) == 2
    assert _unq(calls[1]) == ENDPOINT + "/Orders?$page=1"
    assert _cursor_value(client, admin_headers, pid) is None

    # --- 3. distinct pages: the run succeeds and the watermark advances ---------
    pid, did = _make_pipeline(client, admin_headers, monkeypatch, "905c")
    calls = _arm(
        client,
        admin_headers,
        monkeypatch,
        [
            _page([_row(1, t1), _row(2, t1), _row(3, t1)]),
            _page([_row(4, t2)]),
        ],
    )
    body = _run(client, admin_headers, pid)
    assert body["status"] == "succeeded"
    assert body["rows_read"] == 4
    assert len(calls) == 2
    assert "$skip=3" in _unq(calls[1])
    # the set is exhausted (a not-full final page with no nextLink): the watermark
    # reaches row 4's timestamp
    assert _cursor_value(client, admin_headers, pid) == t2
    oplog = _oplog(client, admin_headers, did)
    assert {r["business_key"] for r in oplog} == {"1", "2", "3", "4"}
