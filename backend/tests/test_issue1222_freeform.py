"""Issue #1222 freeform proof — a source that renames its key and date columns.

One test, real Postgres, with a stub source that names its columns as it does that
day and refuses a request ordering by a column it does not have, with HTTP 400,
unless a step tells it not to check. A load of four whole rows and two rows without
a key succeeds; an outage fails with its text alone; after the key is renamed,
before any new discovery, a load fails first as the source refuses the request and
then as it does not check the names, keeping its position and its stored rows; a
discovery of the other dataset alone changes nothing here; a whole discovery moves
the key mark to the new name, drops the position, keeps a hand-added field's key
mark and the other dataset's position; the next load asks for all rows by the new
date and key and updates all four, and the one after asks only for changes. A tile
over the live sample leaves out an erased person, before the rename and after it.
"""

import json
import re
import urllib.parse
import uuid

from app.egress.http import EgressStatusError

ENDPOINT = "https://svc.example/odata"
PEPPER = "issue1222-pepper"


class _Source:
    """A stub source whose Customers columns follow the names in force that day.

    Logical customers are kept independent of the column names; each fetch
    translates them to the current names. ``down`` answers HTTP 503, and when
    ``check_orderby`` is set a request ordering by a column the current set
    does not have answers HTTP 400.
    """

    def __init__(self):
        self.key_name = "CustomerID"
        self.date_name = "ModifiedAt"
        self.down = False
        self.check_orderby = True
        self.calls = []
        self.customers = [
            {"id": 1, "name": "Ada", "region": "North", "date": "2026-01-01T00:00:00Z"},
            {"id": 2, "name": "Ben", "region": "North", "date": "2026-01-02T00:00:00Z"},
            {"id": 3, "name": "Cid", "region": "South", "date": "2026-01-03T00:00:00Z"},
            {"id": 4, "name": "Dee", "region": "South", "date": "2026-01-04T00:00:00Z"},
            {
                "id": None,
                "name": "Eve",
                "region": "North",
                "date": "2026-01-02T00:00:00Z",
            },
            {
                "id": None,
                "name": "Fay",
                "region": "South",
                "date": "2026-01-03T00:00:00Z",
            },
        ]
        self.products = [
            {
                "ProductID": 10,
                "Name": "Widget",
                "UpdatedAt": "2026-02-01T00:00:00Z",
                "Price": 3.0,
            },
            {
                "ProductID": 11,
                "Name": "Gadget",
                "UpdatedAt": "2026-02-02T00:00:00Z",
                "Price": 4.0,
            },
        ]

    def reset(self):
        self.calls = []

    def columns(self, entity_set):
        if entity_set == "Customers":
            return [self.key_name, "Name", "Region", self.date_name, "Balance"]
        return ["ProductID", "Name", "UpdatedAt", "Price"]

    def customer_rows(self):
        rows = []
        for logical in self.customers:
            row = {
                "Name": logical["name"],
                "Region": logical["region"],
                self.date_name: logical["date"],
                "Balance": 10.0,
            }
            if logical["id"] is not None:
                row[self.key_name] = logical["id"]
            rows.append(row)
        return rows

    def physical_rows(self, entity_set):
        if entity_set == "Customers":
            return self.customer_rows()
        return [dict(row) for row in self.products]

    def edmx(self):
        return f"""<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="Demo" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Customer">
        <Key><PropertyRef Name="{self.key_name}"/></Key>
        <Property Name="{self.key_name}" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Name" Type="Edm.String"/>
        <Property Name="Region" Type="Edm.String"/>
        <Property Name="{self.date_name}" Type="Edm.DateTimeOffset"/>
        <Property Name="Balance" Type="Edm.Decimal"/>
      </EntityType>
      <EntityType Name="Product">
        <Key><PropertyRef Name="ProductID"/></Key>
        <Property Name="ProductID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Name" Type="Edm.String"/>
        <Property Name="UpdatedAt" Type="Edm.DateTimeOffset"/>
        <Property Name="Price" Type="Edm.Decimal"/>
      </EntityType>
      <EntityContainer Name="Container">
        <EntitySet Name="Customers" EntityType="Demo.Customer"/>
        <EntitySet Name="Products" EntityType="Demo.Product"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>""".encode()

    def fetch(self, url, timeout=None):
        self.calls.append(url)
        if self.down:
            raise EgressStatusError(503, "Service Unavailable")
        entity_set = urllib.parse.unquote(
            urllib.parse.urlsplit(url).path.rstrip("/").rsplit("/", 1)[-1]
        )
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        if self.check_orderby and "$orderby" in query:
            known = set(self.columns(entity_set))
            for part in query["$orderby"][0].split(","):
                name = part.strip().partition(" ")[0]
                if name not in known:
                    raise EgressStatusError(400, "Bad Request")
        rows = self.physical_rows(entity_set)
        if "$filter" in query:
            match = re.search(r"(\w+) gt (\S+) or \1 eq \S+", query["$filter"][0])
            if match:
                field, floor = match.group(1), match.group(2)
                rows = [
                    row
                    for row in rows
                    if isinstance(row.get(field), str) and row[field] >= floor
                ]
        if "$orderby" in query:
            specs = []
            for part in query["$orderby"][0].split(","):
                name, _, direction = part.strip().partition(" ")
                specs.append((name, direction or "asc"))
            for field, direction in reversed(specs):
                rows = sorted(
                    rows,
                    key=lambda row, f=field: (
                        row.get(f) is None,
                        row.get(f) if row.get(f) is not None else 0,
                    ),
                    reverse=direction == "desc",
                )
        top = int(query.get("$top", ["500"])[0])
        skip = int(query.get("$skip", ["0"])[0])
        return json.dumps({"value": rows[skip : skip + top]}).encode()

    def dashboard_fetch(self, url, timeout=None):
        return json.dumps({"value": self.customer_rows()}).encode()


def _discover(client, admin_headers, source_id, entity_sets=None):
    kwargs = {"headers": admin_headers}
    if entity_sets is not None:
        kwargs["json"] = {"entity_sets": entity_sets}
    r = client.post(f"/api/sources/{source_id}/discover", **kwargs)
    assert r.status_code == 200, r.text
    return r.json()


def _dataset(client, admin_headers, source_id, name):
    return next(
        d
        for d in client.get("/api/datasets", headers=admin_headers).json()
        if d["source_id"] == source_id and d["name"] == name
    )


def _fields(client, admin_headers, dataset_id):
    return [
        f
        for f in client.get("/api/discovered-fields", headers=admin_headers).json()
        if f.get("dataset_id") == dataset_id
    ]


def _field(fields, name):
    return next(f for f in fields if f["name"] == name)


def _cursor_for(client, admin_headers, pipeline_id):
    rows = [
        c
        for c in client.get("/api/delta-cursors", headers=admin_headers).json()
        if c["pipeline_id"] == pipeline_id
    ]
    return rows[0] if rows else None


def _stored(client, admin_headers, dataset_id):
    return [
        r
        for r in client.get("/api/ingested-records", headers=admin_headers).json()
        if r["dataset_id"] == dataset_id
    ]


def _run(client, admin_headers, pipeline_id):
    r = client.post(f"/api/pipelines/{pipeline_id}/runs", headers=admin_headers)
    assert r.status_code == 201, r.text
    return r.json()


def _queries(calls):
    return [urllib.parse.parse_qs(urllib.parse.urlsplit(url).query) for url in calls]


def _suppress(dataset_id, key):
    from app.db.connection import get_cursor
    from app.governance.hashing import subject_key_hash

    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO suppression_entries (id, name, key_hash, dataset_id) "
            "VALUES (%s, 'suppr', %s, %s) ON CONFLICT (key_hash) DO NOTHING",
            (uuid.uuid4().hex, subject_key_hash(dataset_id, key), dataset_id),
        )


def _unsuppress(dataset_id, key):
    from app.db.connection import get_cursor
    from app.governance.hashing import subject_key_hash

    with get_cursor() as cur:
        cur.execute(
            "DELETE FROM suppression_entries WHERE dataset_id = %s AND key_hash = %s",
            (dataset_id, subject_key_hash(dataset_id, key)),
        )


def _clear_landed(dataset_id):
    from app.db.connection import get_cursor

    with get_cursor() as cur:
        cur.execute(
            "DELETE FROM ingested_payloads WHERE dataset_id = %s", (dataset_id,)
        )


def test_issue1222_freeform(client, admin_headers, monkeypatch):
    source = _Source()
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.api.dashboard_items.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.discovery.service._fetch_metadata", lambda url: source.edmx()
    )
    monkeypatch.setattr("app.ingest.service._fetch_page", source.fetch)
    monkeypatch.setattr(
        "app.dashboard.data_service._fetch_rows", source.dashboard_fetch
    )
    monkeypatch.setattr(
        "app.profiling.service._fetch_rows", lambda url: b'{"value": []}'
    )
    monkeypatch.setenv("AIDW_SUPPRESSION_PEPPER", PEPPER)

    sid = client.post(
        "/api/sources", json={"name": "iss1222", "type": "odata"}, headers=admin_headers
    ).json()["id"]
    r = client.post(
        "/api/source-connections",
        json={
            "name": "conn",
            "endpoint": ENDPOINT,
            "protocol_version": "V4",
            "source_id": sid,
        },
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    r = client.post(
        "/api/odata-service-configs",
        json={"name": "cfg", "metadata_path": "$metadata", "source_id": sid},
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text

    body = _discover(client, admin_headers, sid)
    assert body["datasets_discovered"] == 2
    customers = _dataset(client, admin_headers, sid, "Customers")
    products = _dataset(client, admin_headers, sid, "Products")
    customer_fields = _fields(client, admin_headers, customers["id"])
    assert _field(customer_fields, "CustomerID")["is_key"] is True

    # A tile by region, accepted from the discovery suggestions.
    suggestion = next(
        s
        for s in client.get("/api/suggestions", headers=admin_headers).json()
        if s.get("dataset_id") == customers["id"]
        and s.get("title") == "Customers by Region"
    )
    tile = client.post(
        f"/api/suggestions/{suggestion['id']}/accept", headers=admin_headers
    ).json()

    customer_pid = client.post(
        "/api/pipelines",
        json={"name": "customers-pipe", "dataset_id": customers["id"]},
        headers=admin_headers,
    ).json()["id"]
    product_pid = client.post(
        "/api/pipelines",
        json={"name": "products-pipe", "dataset_id": products["id"]},
        headers=admin_headers,
    ).json()["id"]

    # First load: four whole rows and two without a key, going by ModifiedAt.
    body = _run(client, admin_headers, customer_pid)
    assert body["status"] == "succeeded", body
    assert (
        body["rows_read"] == 6
        and body["inserts"] == 4
        and body["updates"] == 0
        and body["skipped_no_key"] == 2
    )
    assert _queries(source.calls)[0].get("$orderby") == [
        "ModifiedAt asc,CustomerID asc"
    ]
    assert "$filter" not in _queries(source.calls)[0]
    customer_cursor = _cursor_for(client, admin_headers, customer_pid)
    assert (
        customer_cursor is not None
        and customer_cursor["cursor_value"] == "2026-01-04T00:00:00Z"
    )
    assert {
        r["business_key"] for r in _stored(client, admin_headers, customers["id"])
    } == {"1", "2", "3", "4"}

    body = _run(client, admin_headers, product_pid)
    assert body["status"] == "succeeded", body
    assert body["inserts"] == 2
    product_cursor = _cursor_for(client, admin_headers, product_pid)
    assert (
        product_cursor is not None
        and product_cursor["cursor_value"] == "2026-02-02T00:00:00Z"
    )

    # A tile over the live sample leaves out the erased person, before the rename.
    _suppress(customers["id"], "1")
    _clear_landed(customers["id"])
    r = client.get(f"/api/dashboard-items/{tile['id']}/data", headers=admin_headers)
    assert r.status_code == 200, r.text
    tile_body = r.json()
    assert "total_rows" not in tile_body  # a landed answer would carry it
    assert tile_body["sample_size"] == 5
    assert {entry["label"]: entry["value"] for entry in tile_body["series"]} == {
        "South": 3,
        "North": 2,
    }
    # The erasure was only to prove the tile; lift it so later loads store all four again.
    _unsuppress(customers["id"], "1")

    # While the source is down, the load fails with that text alone.
    source.down = True
    source.reset()
    body = _run(client, admin_headers, customer_pid)
    assert body["status"] == "failed"
    assert body["error_detail"] == "HTTP 503 — Service Unavailable"
    source.down = False
    assert (
        _cursor_for(client, admin_headers, customer_pid)["cursor_value"]
        == "2026-01-04T00:00:00Z"
    )
    assert {
        r["business_key"] for r in _stored(client, admin_headers, customers["id"])
    } == {"1", "2", "3", "4"}

    # The key is renamed. Before a new discovery, a load fails first as the
    # source refuses the request, then as it does not check the names.
    source.key_name = "CustomerNumber"
    source.reset()
    body = _run(client, admin_headers, customer_pid)
    assert body["status"] == "failed"
    assert body["error_detail"] == (
        "HTTP 400 — Bad Request (the request named ModifiedAt, CustomerID: "
        "discover the source again if it renamed one)"
    )
    assert (
        _cursor_for(client, admin_headers, customer_pid)["cursor_value"]
        == "2026-01-04T00:00:00Z"
    )
    assert {
        r["business_key"] for r in _stored(client, admin_headers, customers["id"])
    } == {"1", "2", "3", "4"}

    source.check_orderby = False
    source.reset()
    body = _run(client, admin_headers, customer_pid)
    assert body["status"] == "failed"
    assert body["error_detail"] == (
        "no row has a value for every key field (CustomerID): "
        "discover the source again if it renamed one"
    )
    assert (
        _cursor_for(client, admin_headers, customer_pid)["cursor_value"]
        == "2026-01-04T00:00:00Z"
    )
    assert {
        r["business_key"] for r in _stored(client, admin_headers, customers["id"])
    } == {"1", "2", "3", "4"}
    source.check_orderby = True

    # The date is renamed too. A discovery of the other dataset alone changes nothing here.
    source.date_name = "ChangedAt"
    before_fields = _fields(client, admin_headers, customers["id"])
    before_dataset = _dataset(client, admin_headers, sid, "Customers")
    _discover(client, admin_headers, sid, entity_sets=["Products"])
    after_fields = _fields(client, admin_headers, customers["id"])
    assert _field(after_fields, "CustomerID")["is_key"] is True
    assert "CustomerNumber" not in {f["name"] for f in after_fields}
    assert (
        _dataset(client, admin_headers, sid, "Customers")["last_seen_run_id"]
        == before_dataset["last_seen_run_id"]
    )
    assert (
        _cursor_for(client, admin_headers, customer_pid)["cursor_value"]
        == "2026-01-04T00:00:00Z"
    )
    assert {f["name"] for f in after_fields} == {f["name"] for f in before_fields}

    # A field added by hand on the other dataset keeps its key mark.
    r = client.post(
        "/api/discovered-fields",
        json={
            "name": "HandRef",
            "data_type": "Edm.String",
            "is_key": True,
            "dataset_id": products["id"],
            "field_position": 99,
        },
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text
    assert r.json()["last_seen_run_id"] is None

    # A whole discovery moves the key mark, drops the position, and leaves the
    # hand-added field and the other dataset's position alone.
    _discover(client, admin_headers, sid)
    customer_fields = _fields(client, admin_headers, customers["id"])
    assert _field(customer_fields, "CustomerID")["is_key"] is False
    assert _field(customer_fields, "CustomerNumber")["is_key"] is True
    assert _field(customer_fields, "ChangedAt")["name"] == "ChangedAt"
    assert _cursor_for(client, admin_headers, customer_pid) is None
    product_fields = _fields(client, admin_headers, products["id"])
    assert _field(product_fields, "HandRef")["is_key"] is True
    assert _field(product_fields, "HandRef")["last_seen_run_id"] is None
    assert (
        _cursor_for(client, admin_headers, product_pid)["cursor_value"]
        == "2026-02-02T00:00:00Z"
    )

    # The tile over the live sample still leaves out the erased person, after the rename.
    _suppress(customers["id"], "1")
    _clear_landed(customers["id"])
    r = client.get(f"/api/dashboard-items/{tile['id']}/data", headers=admin_headers)
    assert r.status_code == 200, r.text
    tile_body = r.json()
    assert tile_body["sample_size"] == 5
    assert {entry["label"]: entry["value"] for entry in tile_body["series"]} == {
        "South": 3,
        "North": 2,
    }
    _unsuppress(customers["id"], "1")

    # The next load asks for all rows by the new date and key, and updates all four.
    source.reset()
    body = _run(client, admin_headers, customer_pid)
    assert body["status"] == "succeeded", body
    assert _queries(source.calls)[0].get("$orderby") == [
        "ChangedAt asc,CustomerNumber asc"
    ]
    assert "$filter" not in _queries(source.calls)[0]
    assert (
        body["rows_read"] == 6
        and body["updates"] == 4
        and body["inserts"] == 0
        and body["skipped_no_key"] == 2
    )
    assert (
        _cursor_for(client, admin_headers, customer_pid)["cursor_value"]
        == "2026-01-04T00:00:00Z"
    )

    # The one after it asks only for changes.
    source.reset()
    body = _run(client, admin_headers, customer_pid)
    assert body["status"] == "succeeded", body
    first_query = _queries(source.calls)[0]
    assert first_query.get("$orderby") == ["ChangedAt asc,CustomerNumber asc"]
    assert "ChangedAt gt 2026-01-04T00:00:00Z" in first_query.get("$filter", [""])[0]
    assert body["rows_read"] == 1 and body["updates"] == 1 and body["inserts"] == 0
