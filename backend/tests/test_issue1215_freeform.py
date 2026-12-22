"""Issue #1215 freeform proof — a page the database cannot hold as written.

One test against the test database: a source page of 13 rows, written as
JSON text, lands whole and replays idempotently even though names and
values carry NUL bytes, lone surrogates and non-finite numbers, and the
key itself carries a NUL.  The pipeline has no cursor field, so every
run is a full load.
"""

import json

from app.db.connection import get_cursor

ENDPOINT = "https://svc1215.example/odata"

_EDMX = b"""<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="NW" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Item">
        <Key><PropertyRef Name="code"/></Key>
        <Property Name="code" Type="Edm.String" Nullable="false"/>
        <Property Name="name" Type="Edm.String"/>
        <Property Name="note" Type="Edm.String"/>
        <Property Name="amount" Type="Edm.Decimal"/>
        <Property Name="tags" Type="Edm.String"/>
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="Items" EntityType="NW.Item"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>"""

# The page, as the rows are written before they become JSON text: the
# emoji in A1 is a surrogate pair in that text, and 1e999 in C3 is a
# non-finite float.  ``json.dumps`` writes the non-finite amounts as
# NaN, -Infinity and Infinity, and a lone surrogate as a ``\\uXXXX``
# escape; ``json.loads`` then holds the emoji as one character.
_ROWS = [
    {"code": "A1", "name": "Plain", "note": "caf\u00e9 \ud83d\ude00"},
    {"code": "A2", "name": None, "note": "plain"},
    {"code": "A3", "name": "x" * 300, "note": "plain"},
    {"code": "A4", "name": 7, "note": "plain"},
    {"code": "A5", "name": {"en": "Tools"}, "note": "plain"},
    {"code": "A6", "name": ["a", "b"], "note": "plain"},
    {"code": "B1", "name": "x\x00y", "note": "a\x00b"},
    {"code": "B\u00002", "note": "half\ud800 of it"},
    {"code": "B3", "tags": ["a\x00", {"ke\ud800y": "v\x00"}]},
    {"code": "C1", "amount": float("nan")},
    {"code": "C2", "amount": float("-inf")},
    {"code": "C3", "amount": 1e999},
    {"code": "D1", "name": "Ordinary", "note": None},
]


def _landed(dataset_id):
    """The landed payloads of *dataset_id*, by business key."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT business_key, name, payload FROM ingested_payloads "
            "WHERE dataset_id = %s",
            (dataset_id,),
        )
        return {row["business_key"]: row for row in cur.fetchall()}


def test_issue1215_freeform(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.discovery.service._fetch_metadata", lambda url, timeout=30: _EDMX
    )
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.profiling.service._fetch_rows", lambda url: b'{"value": []}'
    )

    page = json.dumps({"value": _ROWS}, ensure_ascii=True).encode()
    monkeypatch.setattr("app.ingest.service._fetch_page", lambda url, **_: page)

    r = client.post(
        "/api/sources",
        json={"name": "svc1215", "type": "odata"},
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    source_id = r.json()["id"]
    r = client.post(
        "/api/source-connections",
        json={
            "name": "conn1215",
            "endpoint": ENDPOINT,
            "protocol_version": "V4",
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
        json={"name": "pipe1215", "dataset_id": dataset_id},
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    pipeline_id = r.json()["id"]

    def run():
        r = client.post(f"/api/pipelines/{pipeline_id}/runs", headers=admin_headers)
        assert r.status_code == 201, r.text
        return r.json()

    body = run()
    assert body["status"] == "succeeded", body
    assert body["rows_read"] == 13
    assert body["inserts"] == 13
    assert body["updates"] == 0
    assert body["skipped_no_key"] == 0

    # The rows as the page's JSON text parses them: the emoji is one
    # character, and the clean rows land exactly as sent.
    parsed = json.loads(page)["value"]
    stored = _landed(dataset_id)
    assert set(stored) == {
        "A1",
        "A2",
        "A3",
        "A4",
        "A5",
        "A6",
        "B1",
        "B2",
        "B3",
        "C1",
        "C2",
        "C3",
        "D1",
    }
    for key in ("A1", "A2", "A3", "A4", "A5", "A6", "D1"):
        assert stored[key]["payload"] == next(
            row for row in parsed if row["code"] == key
        )

    assert stored["A1"]["name"] == "Plain"
    assert stored["A2"]["name"] == ""
    assert stored["A3"]["name"] == "x" * 255
    assert stored["A4"]["name"] == "7"
    assert "Tools" in stored["A5"]["name"]
    assert "b" in stored["A6"]["name"]
    assert stored["B3"]["name"] == ""

    assert stored["B1"]["name"] == "xy"
    assert stored["B1"]["payload"]["name"] == "xy"
    assert stored["B1"]["payload"]["note"] == "ab"
    assert stored["B2"]["payload"]["code"] == "B2"
    assert stored["B2"]["payload"]["note"] == "half of it"
    assert stored["B3"]["payload"]["tags"] == ["a", {"key": "v"}]

    assert stored["C1"]["payload"]["amount"] == "NaN"
    assert stored["C2"]["payload"]["amount"] == "-Infinity"
    assert stored["C3"]["payload"]["amount"] == "Infinity"

    body = run()
    assert body["status"] == "succeeded", body
    assert body["rows_read"] == 13
    assert body["inserts"] == 0
    assert body["updates"] == 13
    assert body["skipped_no_key"] == 0
