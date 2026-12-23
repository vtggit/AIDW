"""Issue #1218 freeform proof — V2 timestamp literals follow the cursor field's type.

One test against the test database. The forms are read from the ``$filter`` of the
address ``build_page_url`` answers, for V2 and V4 and for ``Edm.DateTimeOffset``,
``Edm.DateTime`` and no type. Then, for each of the two V2 types, a fresh source and
pipeline load three orders a day apart, three more arrive, and the second load —
through a V2 source that answers HTTP 400 to the other literal form — stores the new
orders and re-reads the last one.
"""

import io
import json
import re
import urllib.error
import urllib.parse
from datetime import datetime, timezone

from app.ingest.filters import build_page_url

ENDPOINT = "https://svc1218.example/odata"
BASE = "https://svc.example/odata"

_EDMX_TEMPLATE = b"""<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="NW" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Order">
        <Key><PropertyRef Name="OrderID"/></Key>
        <Property Name="OrderID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="OrderDate" Type="{data_type}"/>
        <Property Name="Freight" Type="Edm.Decimal"/>
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="Orders" EntityType="NW.Order"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>"""


def _edmx(data_type):
    return _EDMX_TEMPLATE.replace(b"{data_type}", data_type.encode())


def _filter_of(url):
    query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query))
    assert "$filter" in query, url
    return query["$filter"]


def _filter_for(version, watermark, cursor_type=None):
    url = build_page_url(
        BASE,
        "Orders",
        500,
        version,
        "OrderDate",
        watermark,
        "timestamp",
        cursor_type=cursor_type,
    )
    return _filter_of(url)


def _expected(literal):
    return f"OrderDate gt {literal} or OrderDate eq {literal}"


def _skip_of(url):
    return dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query)).get("$skip")


def _day_ms(day):
    return int(datetime(2022, 11, day, tzinfo=timezone.utc).timestamp() * 1000)


def _row(order_id, day):
    return {
        "OrderID": order_id,
        "OrderDate": f"/Date({_day_ms(day)})/",
        "Freight": 10.0 + order_id,
    }


def _row_ms(row):
    match = re.search(r"/Date\((-?\d+)\)/", row["OrderDate"])
    assert match, row
    return int(match.group(1))


def _literal_to_ms(literal):
    parsed = datetime.fromisoformat(literal.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return int(parsed.timestamp() * 1000)


class _V2Source:
    """A V2 source over rows one day apart, written as ``d.results``. It honours
    ``$top``/``$skip`` and the at-or-after ``$filter``, and answers HTTP 400 to a
    ``$filter`` written in the other literal form for its field's type."""

    def __init__(self, rows, data_type):
        self.rows = list(rows)
        self.data_type = data_type
        self.calls = []

    @property
    def _own_prefix(self):
        if self.data_type.rsplit(".", 1)[-1].lower() == "datetimeoffset":
            return "datetimeoffset'"
        return "datetime'"

    def fetch(self, url, timeout=None):
        self.calls.append(url)
        query = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(url).query))
        rows = sorted(self.rows, key=lambda r: (_row_ms(r), r["OrderID"]))
        if "$filter" in query:
            filter_text = query["$filter"]
            other = (
                "datetime'"
                if self._own_prefix == "datetimeoffset'"
                else "datetimeoffset'"
            )
            if other in filter_text or self._own_prefix not in filter_text:
                raise urllib.error.HTTPError(
                    url, 400, "Bad Request", {}, io.BytesIO(b"")
                )
            match = re.search(
                r"OrderDate gt (?:datetimeoffset|datetime)'([^']*)' or "
                r"OrderDate eq (?:datetimeoffset|datetime)'\1'",
                filter_text,
            )
            if match is None:
                raise urllib.error.HTTPError(
                    url, 400, "Bad Request", {}, io.BytesIO(b"")
                )
            threshold = _literal_to_ms(match.group(1))
            rows = [r for r in rows if _row_ms(r) >= threshold]
        skip = int(query.get("$skip", "0") or 0)
        top = int(query.get("$top", "500") or 500)
        return json.dumps({"d": {"results": rows[skip : skip + top]}}).encode()


def _make_pipeline(client, admin_headers, monkeypatch, tag, data_type):
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.discovery.service._fetch_metadata",
        lambda url, timeout=30: _edmx(data_type),
    )
    r = client.post(
        "/api/sources",
        json={"name": f"svc1218-{tag}", "type": "odata"},
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    source_id = r.json()["id"]
    r = client.post(
        "/api/source-connections",
        json={
            "name": f"conn1218-{tag}",
            "endpoint": ENDPOINT,
            "protocol_version": "V2",
            "source_id": source_id,
        },
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    r = client.post(
        "/api/odata-service-configs",
        json={
            "name": f"cfg1218-{tag}",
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
        json={
            "name": f"pipe1218-{tag}",
            "dataset_id": dataset_id,
            "cdc_pattern": "cursor",
        },
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    return r.json()["id"], dataset_id


def _run(client, admin_headers, pipeline_id):
    r = client.post(f"/api/pipelines/{pipeline_id}/runs", headers=admin_headers)
    assert r.status_code == 201, r.text
    return r.json()


def _stored_keys(client, admin_headers, dataset_id):
    return {
        r["business_key"]
        for r in client.get("/api/ingested-records", headers=admin_headers).json()
        if r["dataset_id"] == dataset_id
    }


def test_issue1218_freeform(client, admin_headers, monkeypatch):
    monkeypatch.delenv("INGEST_MAX_ROWS_PER_RUN", raising=False)
    monkeypatch.setattr("app.ingest.service._PAGE_SIZE", 2)
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.profiling.service._fetch_rows", lambda url: b'{"value": []}'
    )

    # V2, DateTimeOffset: a millisecond count is its UTC time with a Z, a text
    # ending in an offset is kept, and a text without one gains a Z.
    assert _filter_for("V2", "1668160271000", "Edm.DateTimeOffset") == _expected(
        "datetimeoffset'2022-11-11T09:51:11Z'"
    )
    assert _filter_for("V2", "1668160271000", "edm.datetimeoffset") == _expected(
        "datetimeoffset'2022-11-11T09:51:11Z'"
    )
    for kept in (
        "2022-11-11T09:51:11Z",
        "2022-11-11T09:51:11+02:00",
        "2022-11-11T09:51:11.25-0500",
    ):
        assert _filter_for("V2", kept, "Edm.DateTimeOffset") == _expected(
            f"datetimeoffset'{kept}'"
        )
    assert _filter_for("V2", "2022-11-11T09:51:11", "Edm.DateTimeOffset") == _expected(
        "datetimeoffset'2022-11-11T09:51:11Z'"
    )

    # V2, DateTime: the count and the Z text both give the bare datetime form,
    # and so does the count with no type.
    for watermark, cursor_type in (
        ("1668160271000", "Edm.DateTime"),
        ("2022-11-11T09:51:11Z", "Edm.DateTime"),
        ("1668160271000", None),
    ):
        assert _filter_for("V2", watermark, cursor_type) == _expected(
            "datetime'2022-11-11T09:51:11'"
        )

    # V4: the Z text stays bare for both types and for none.
    for cursor_type in ("Edm.DateTimeOffset", "Edm.DateTime", None):
        assert _filter_for("V4", "2022-11-11T09:51:11Z", cursor_type) == _expected(
            "2022-11-11T09:51:11Z"
        )

    # Two loads per type, each with a new source and pipeline.
    for data_type, own_prefix, other_prefix in (
        ("Edm.DateTimeOffset", "datetimeoffset'", "datetime'"),
        ("Edm.DateTime", "datetime'", "datetimeoffset'"),
    ):
        tag = "offset" if data_type == "Edm.DateTimeOffset" else "datetime"
        pipeline_id, dataset_id = _make_pipeline(
            client, admin_headers, monkeypatch, tag, data_type
        )
        stub = _V2Source([_row(1, 9), _row(2, 10), _row(3, 11)], data_type)
        monkeypatch.setattr("app.ingest.service._fetch_page", stub.fetch)

        first = _run(client, admin_headers, pipeline_id)
        assert first["status"] == "succeeded", first
        assert first["rows_read"] == 3
        assert first["inserts"] == 3 and first["updates"] == 0
        assert _stored_keys(client, admin_headers, dataset_id) == {"1", "2", "3"}

        stub.rows.extend([_row(4, 12), _row(5, 13), _row(6, 14)])
        stub.calls.clear()
        second = _run(client, admin_headers, pipeline_id)
        assert second["status"] == "succeeded", second
        assert second["inserts"] == 3 and second["updates"] == 1
        assert second["rows_read"] == 4
        assert len(stub.calls) == 3
        assert _skip_of(stub.calls[1]) == "2"
        for call in stub.calls:
            filter_text = _filter_of(call)
            assert own_prefix in filter_text, (data_type, call)
            assert other_prefix not in filter_text, (data_type, call)
