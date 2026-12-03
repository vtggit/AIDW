"""Issue #899 freeform proof — a run reads past the row cap only when stopping would stall
its watermark. Real Postgres, one test, and a small page server over a list of rows that
honours the ``$filter`` the ingester renders (``OrderDate gt X or OrderDate eq X``), orders
by ``(OrderDate, OrderID)``, applies ``$skip``/``$top``, and never sends a nextLink
(``_PAGE_SIZE`` is 3, ``INGEST_MAX_ROWS_PER_RUN`` is 4):

* no watermark, a tie group larger than the cap: the run the cap cuts inside the tie keeps
  reading whole pages past the cap — resuming at the first row it did not read — until the
  watermark can advance; it records ``rows_read`` past the cap with ``capped`` true, every
  key stored once, and the watermark at the last fully exhausted value; a second run then
  reads the remainder to the end of the set with ``capped`` false and the watermark at the
  final value;
* a watermark below a tie group larger than the cap: the run reads the whole set with
  ``capped`` false, every key stored once, and the watermark at the final value;
* a cut the watermark can pass: the run stops at the cap with ``capped`` true and the
  watermark at the last fully exhausted value.
"""

import json
import re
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

_T0 = "1998-05-01T00:00:00Z"
_T1 = "1998-05-02T00:00:00Z"
_T2 = "1998-05-03T00:00:00Z"
_T3 = "1998-05-04T00:00:00Z"


def _row(order_id, order_date):
    return {"OrderID": order_id, "OrderDate": order_date}


class _PageServer:
    """A small page server over a list of rows: honours the at-or-after ``$filter`` the
    ingester renders, orders by ``(OrderDate, OrderID)``, applies ``$skip`` and ``$top``,
    and never sends a nextLink. ``rows`` may be replaced between runs."""

    def __init__(self, rows):
        self.rows = rows
        self.calls = []

    def fetch(self, url, timeout=None):
        self.calls.append(url)
        query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query))
        rows = self.rows
        match = re.search(
            r"OrderDate gt (\S+) or OrderDate eq (\S+)", query.get("$filter", "")
        )
        if match:
            floor = match.group(1)
            rows = [r for r in rows if r["OrderDate"] >= floor]
        rows = sorted(rows, key=lambda r: (r["OrderDate"], r["OrderID"]))
        skip = int(query.get("$skip", "0") or 0)
        top = int(query.get("$top", "500") or 500)
        return json.dumps({"value": rows[skip : skip + top]}).encode()


def _make_pipeline(client, admin_headers, monkeypatch, tag):
    """A fresh OData source + connection + discovered dataset + cursor pipeline, namespaced
    by tag so the scenarios never see each other's rows."""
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
    return rows[0]["cursor_value"] if rows else None


def _stored_keys(client, admin_headers, did):
    return [
        r
        for r in client.get("/api/ingested-records", headers=admin_headers).json()
        if r["dataset_id"] == did
    ]


def _skips(calls):
    """The ``$skip`` each request carries (0 when the parameter is absent)."""
    return [
        int(
            dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query)).get(
                "$skip", "0"
            )
            or 0
        )
        for url in calls
    ]


def test_issue899_freeform(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.ingest.service._PAGE_SIZE", 3)
    monkeypatch.setenv("INGEST_MAX_ROWS_PER_RUN", "4")
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.profiling.service._fetch_rows",
        lambda url: json.dumps({"value": []}).encode(),
    )

    # --- 1. no watermark, a tie group larger than the cap -------------------
    # the source holds rows 1-7 at T1, 8-9 at T2 and 10 at T3: the cap (4) cuts the T1
    # tie group on the run's second page, where stopping would record no watermark
    # advance — the run must keep reading past the cap
    pid, did = _make_pipeline(client, admin_headers, monkeypatch, "1")
    server = _PageServer(
        [_row(i, _T1) for i in range(1, 8)]
        + [_row(i, _T2) for i in range(8, 10)]
        + [_row(10, _T3)]
    )
    monkeypatch.setattr("app.ingest.service._fetch_page", server.fetch)
    body = _run(client, admin_headers, pid)
    assert body["status"] == "succeeded", body
    assert body["rows_read"] == 10
    assert body["capped"] is True
    # the cap cut the second page after one row, and the run resumed at the next row
    assert _skips(server.calls) == [0, 3, 4, 7]
    stored = _stored_keys(client, admin_headers, did)
    assert len(stored) == 10
    assert {r["business_key"] for r in stored} == {str(i) for i in range(1, 11)}
    assert _cursor_value(client, admin_headers, pid) == _T2
    # a second run reads the rows the cap left (the T2 tie + T3) to the end of the set
    body = _run(client, admin_headers, pid)
    assert body["status"] == "succeeded", body
    assert body["rows_read"] == 3
    assert body["capped"] is False
    assert _cursor_value(client, admin_headers, pid) == _T3

    # --- 2. a watermark below a tie group larger than the cap ---------------
    pid, did = _make_pipeline(client, admin_headers, monkeypatch, "2")
    server = _PageServer([_row(1, _T0)])
    monkeypatch.setattr("app.ingest.service._fetch_page", server.fetch)
    body = _run(client, admin_headers, pid)
    assert body["status"] == "succeeded", body
    assert _cursor_value(client, admin_headers, pid) == _T0
    # the source then holds row 1 at T0, rows 2-8 at T1 and row 9 at T2: the T1 tie
    # group (7 rows) is again larger than the cap
    server.rows = [_row(1, _T0)] + [_row(i, _T1) for i in range(2, 9)] + [_row(9, _T2)]
    body = _run(client, admin_headers, pid)
    assert body["status"] == "succeeded", body
    assert body["rows_read"] == 9
    assert body["capped"] is False
    stored = _stored_keys(client, admin_headers, did)
    assert len(stored) == 9
    assert {r["business_key"] for r in stored} == {str(i) for i in range(1, 10)}
    assert _cursor_value(client, admin_headers, pid) == _T2

    # --- 3. a cut the watermark can pass stops the run at the cap -----------
    pid, did = _make_pipeline(client, admin_headers, monkeypatch, "3")
    server = _PageServer(
        [
            _row(1, _T0),
            _row(2, _T1),
            _row(3, _T1),
            _row(4, _T2),
            _row(5, _T2),
            _row(6, _T3),
        ]
    )
    monkeypatch.setattr("app.ingest.service._fetch_page", server.fetch)
    body = _run(client, admin_headers, pid)
    assert body["status"] == "succeeded", body
    assert body["rows_read"] == 4
    assert body["capped"] is True
    stored = _stored_keys(client, admin_headers, did)
    assert len(stored) == 4
    assert {r["business_key"] for r in stored} == {str(i) for i in range(1, 5)}
    assert _cursor_value(client, admin_headers, pid) == _T1
