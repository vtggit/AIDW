"""Proving test for issue #900 — profiling is per-dataset, and an ingest run profiles its own
dataset.

Proves every acceptance criterion against the test database:

* a source whose OData ``$metadata`` carries two entity sets (``Orders`` with 3 properties,
  ``Customers`` with 2) profiled through ``POST /api/sources/{id}/profile``: 200 with
  ``datasets_profiled`` 2; the stubbed ``app.profiling.service._fetch_rows`` returns a sample
  per entity set and, before returning, records how many ``field_profiles`` rows each dataset
  already has, read through a connection of its own (``get_cursor``) — recorded, not asserted,
  because ``profile_source`` skips a fetch that raises — and the fetches are Customers then
  Orders (name order), both Customers fields already profiled by the time Orders is fetched
  (each dataset's writes commit in a transaction of its own); afterwards Orders has 3 profiled
  fields;
* a second such source with a cursor pipeline on its ``Orders`` dataset: the run succeeds, the
  post-run profiling pass's ``profile.datasets_profiled`` is 1 and the profiling stub fetched
  only ``Orders``; Orders has 3 profiled fields and Customers none.
"""

import json
import urllib.parse

from app.db.connection import get_cursor

_EDMX = b"""<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="NW" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Customer">
        <Key><PropertyRef Name="CustomerID"/></Key>
        <Property Name="CustomerID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="CompanyName" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Order">
        <Key><PropertyRef Name="OrderID"/></Key>
        <Property Name="OrderID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="OrderDate" Type="Edm.DateTimeOffset"/>
        <Property Name="Freight" Type="Edm.Decimal"/>
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="Customers" EntityType="NW.Customer"/>
        <EntitySet Name="Orders" EntityType="NW.Order"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>"""

_SAMPLES = {
    "Orders": json.dumps(
        {
            "value": [
                {
                    "OrderID": i,
                    "OrderDate": f"1998-05-{i + 1:02d}T00:00:00Z",
                    "Freight": 10.0 + i,
                }
                for i in range(1, 4)
            ]
        }
    ).encode(),
    "Customers": json.dumps(
        {
            "value": [
                {"CustomerID": 100 + i, "CompanyName": ["Alfa", "Beta"][i % 2]}
                for i in range(2)
            ]
        }
    ).encode(),
}

_PAGE_1 = json.dumps(
    {"value": [{"OrderID": 7, "OrderDate": "1998-06-01T00:00:00Z", "Freight": 42.0}]}
).encode()


def _discovered_source(client, admin_headers, name: str) -> str:
    """A source with a connection, discovered into the two entity sets of _EDMX."""
    sid = client.post(
        "/api/sources", json={"name": name, "type": "odata"}, headers=admin_headers
    ).json()["id"]
    client.post(
        "/api/source-connections",
        json={
            "name": "conn",
            "endpoint": "https://svc.example/odata",
            "protocol_version": "V4",
            "source_id": sid,
        },
        headers=admin_headers,
    )
    client.post(f"/api/sources/{sid}/discover", headers=admin_headers)
    return sid


def _datasets_by_name(client, admin_headers, source_id: str) -> dict:
    return {
        d["name"]: d
        for d in client.get("/api/datasets", headers=admin_headers).json()
        if d["source_id"] == source_id
    }


def _profiled_field_count(dataset_id: str) -> int:
    """The dataset's field_profiles rows, read on a connection of the test's own."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT COUNT(fp.id) AS n FROM field_profiles fp "
            "JOIN discovered_fields df ON df.id = fp.discovered_field_id "
            "WHERE df.dataset_id = %s",
            (dataset_id,),
        )
        return int(cur.fetchone()["n"])


def test_issue900_freeform(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.api.profiling.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.discovery.service._fetch_metadata", lambda url: _EDMX)

    # ------------------------------------------------------------------
    # 1. The Profile action: both datasets, in name order, each profiled
    #    in transactions of its own.
    # ------------------------------------------------------------------
    sid = _discovered_source(client, admin_headers, "nw")
    by_name = _datasets_by_name(client, admin_headers, sid)
    assert set(by_name) == {"Customers", "Orders"}
    customers_id = by_name["Customers"]["id"]
    orders_id = by_name["Orders"]["id"]

    scope = {"source_id": sid}
    fetches = []

    def _fetch_rows(url):
        # the entity set name is the last path segment of the sample URL
        name = urllib.parse.unquote(urllib.parse.urlparse(url).path.rsplit("/", 1)[-1])
        # how many field_profiles rows each dataset of the scoped source already has,
        # read through a connection of the stub's own — recorded, not asserted,
        # because profile_source skips a fetch that raises
        with get_cursor() as cur:
            cur.execute(
                "SELECT d.id AS dataset_id, COUNT(fp.id) AS n "
                "FROM datasets d "
                "LEFT JOIN discovered_fields df ON df.dataset_id = d.id "
                "LEFT JOIN field_profiles fp ON fp.discovered_field_id = df.id "
                "WHERE d.source_id = %s "
                "GROUP BY d.id",
                (scope["source_id"],),
            )
            counts = {r["dataset_id"]: int(r["n"]) for r in cur.fetchall()}
        fetches.append((name, counts))
        return _SAMPLES[name]

    monkeypatch.setattr("app.profiling.service._fetch_rows", _fetch_rows)

    r = client.post(f"/api/sources/{sid}/profile", headers=admin_headers)
    assert r.status_code == 200
    body = r.json()
    assert body["datasets_profiled"] == 2
    assert body["fields_profiled"] == 5

    # name order: Customers before Orders
    assert [name for name, _ in fetches] == ["Customers", "Orders"]
    # Customers' writes committed in their own transaction: by the time Orders was
    # fetched, both Customers fields were already profiled
    assert fetches[1][1][customers_id] == 2
    # afterwards, Orders has its 3 fields profiled
    assert _profiled_field_count(orders_id) == 3

    # ------------------------------------------------------------------
    # 2. An ingest run profiles its own dataset only.
    # ------------------------------------------------------------------
    sid2 = _discovered_source(client, admin_headers, "nw2")
    by_name2 = _datasets_by_name(client, admin_headers, sid2)
    pid = client.post(
        "/api/pipelines",
        json={
            "name": "orders-pipe",
            "dataset_id": by_name2["Orders"]["id"],
            "cdc_pattern": "cursor",
        },
        headers=admin_headers,
    ).json()["id"]

    monkeypatch.setattr(
        "app.ingest.service._fetch_page", lambda url, timeout=None: _PAGE_1
    )
    scope["source_id"] = sid2
    seen = len(fetches)
    r = client.post(f"/api/pipelines/{pid}/runs", headers=admin_headers)
    assert r.status_code == 201
    body = r.json()
    assert body["status"] == "succeeded"
    assert body["profile"]["datasets_profiled"] == 1
    # the post-run profiling pass fetched only the run's own dataset
    assert [name for name, _ in fetches[seen:]] == ["Orders"]
    assert _profiled_field_count(by_name2["Orders"]["id"]) == 3
    assert _profiled_field_count(by_name2["Customers"]["id"]) == 0
