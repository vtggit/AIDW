"""Proof test for issue #1175 — the retention sweep keeps the old rows of a change-loaded set.

One test drives the real stack: an OData source stubbed at the page fetch (honouring the
$filter the cursor load sends), a ``Customers`` set loaded by its changes, and the sweep
through POST /api/retention-policies/{id}/sweep — every step sweeping BOTH classes a load
writes (ingested_records, ingested_payloads) with a 30-day policy. A dataset a load brings
by its changes — a pipeline of its with a stored, non-empty cursor position — is never
purged of its old rows: the load asks the source for changed rows only, so an old row may
still be current. Null, empty and missing cursor positions, a dataset without a pipeline,
a cursor row whose pipeline is gone, and rows of no dataset stay purgeable by age; the
finished run names the kept rows per dataset, its status staying succeeded, and a run that
kept nothing carries no detail.
"""

import json
import re
import urllib.parse
import uuid
from datetime import datetime, timedelta, timezone

from psycopg2.extras import Json

from app.db.connection import get_cursor
from app.repositories.delta_cursors_postgres_repository import (
    DeltaCursorPostgresRepository,
)

ENDPOINT = "https://crm.example/odata"

NOW = datetime.now(timezone.utc)
OLD = NOW - timedelta(days=90)
FRESH = NOW - timedelta(days=1)

# The finished run's error_detail tail — the why of the kept rows.
REASON = "a load asks for changed rows only, so an old row may still be current."

# The Customers set: three rows, one ModifiedAt each; the third carries the latest.
C1 = "2026-10-01T00:00:00Z"
C2 = "2026-10-02T00:00:00Z"
C3 = "2026-10-03T00:00:00Z"
C3_NEW = "2026-12-01T00:00:00Z"

_EDMX = b"""<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="NW" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Customer">
        <Key><PropertyRef Name="CustomerID"/></Key>
        <Property Name="CustomerID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="ModifiedAt" Type="Edm.DateTimeOffset"/>
        <Property Name="Region" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Account">
        <Key><PropertyRef Name="AccountID"/></Key>
        <Property Name="AccountID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="ModifiedAt" Type="Edm.DateTimeOffset"/>
        <Property Name="Holder" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Brand">
        <Key><PropertyRef Name="BrandID"/></Key>
        <Property Name="BrandID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="ModifiedAt" Type="Edm.DateTimeOffset"/>
        <Property Name="Sector" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Deal">
        <Key><PropertyRef Name="DealID"/></Key>
        <Property Name="DealID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="ModifiedAt" Type="Edm.DateTimeOffset"/>
        <Property Name="Stage" Type="Edm.String"/>
      </EntityType>
      <EntityType Name="Note">
        <Key><PropertyRef Name="NoteID"/></Key>
        <Property Name="NoteID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="ModifiedAt" Type="Edm.DateTimeOffset"/>
        <Property Name="Body" Type="Edm.String"/>
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="Customers" EntityType="NW.Customer"/>
        <EntitySet Name="Accounts" EntityType="NW.Account"/>
        <EntitySet Name="Brands" EntityType="NW.Brand"/>
        <EntitySet Name="Deals" EntityType="NW.Deal"/>
        <EntitySet Name="Notes" EntityType="NW.Note"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>"""

# The stub source: entity set -> rows, mutable across the test.
SOURCE = {
    "Customers": [
        {"CustomerID": 1, "ModifiedAt": C1, "Region": "North"},
        {"CustomerID": 2, "ModifiedAt": C2, "Region": "South"},
        {"CustomerID": 3, "ModifiedAt": C3, "Region": "East"},
    ],
    "Accounts": [
        {"AccountID": 11, "ModifiedAt": "2026-11-01T00:00:00Z", "Holder": "h1"}
    ],
    "Brands": [{"BrandID": 21, "ModifiedAt": "2026-11-02T00:00:00Z", "Sector": "s1"}],
    "Deals": [{"DealID": 31, "ModifiedAt": "2026-11-03T00:00:00Z", "Stage": "open"}],
    "Notes": [{"NoteID": 41, "ModifiedAt": "2026-11-04T00:00:00Z", "Body": "n1"}],
}


def _row_ids(table: str, dataset_id):
    """The ids of *table*'s rows of one owner — a dataset id, or None for no dataset."""
    with get_cursor() as cur:
        cur.execute(
            f'SELECT id FROM "{table}" WHERE dataset_id IS NOT DISTINCT FROM %s',
            (dataset_id,),
        )
        return {r["id"] for r in cur.fetchall()}


def _seed_owner(dataset_id, tag: str) -> dict:
    """One OLD and one FRESH row of BOTH classes for an owner. Returns the row ids keyed
    ``ingested_records-old`` / ``ingested_records-fresh`` / ``ingested_payloads-*``."""
    ids = {}
    with get_cursor() as cur:
        for cls, label_ts in (
            (
                "ingested_records",
                "INSERT INTO ingested_records (id, name, dataset_id, business_key, op, "
                "ingested_at, created_at, updated_at) VALUES (%s, %s, %s, %s, 'insert', %s, %s, %s)",
            ),
            (
                "ingested_payloads",
                "INSERT INTO ingested_payloads (id, name, dataset_id, business_key, payload, "
                "ingested_at, created_at, updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
            ),
        ):
            for label, ts in (("old", OLD), ("fresh", FRESH)):
                row_id = str(uuid.uuid4())
                if cls == "ingested_records":
                    params = (
                        row_id,
                        f"r1175-{tag}-{label}",
                        dataset_id,
                        f"bk-{tag}-{label}",
                        ts,
                        ts,
                        ts,
                    )
                else:
                    params = (
                        row_id,
                        f"p1175-{tag}-{label}",
                        dataset_id,
                        f"bk-{tag}-{label}",
                        Json({"tag": tag}),
                        ts,
                        ts,
                        ts,
                    )
                cur.execute(label_ts, params)
                ids[f"{cls}-{label}"] = row_id
    return ids


def test_issue1175_freeform(client, admin_headers, monkeypatch):
    # ------------------------------------------------------------------
    # The source: one OData endpoint with five sets, the page fetch
    # stubbed to honour the $filter a cursor load sends.
    # ------------------------------------------------------------------
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.discovery.service._fetch_metadata", lambda url, timeout=30: _EDMX
    )
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.profiling.service._fetch_rows", lambda url: b'{"value": []}'
    )

    calls: list[str] = []

    def fake_fetch(url, timeout=None):
        calls.append(url)
        parsed = urllib.parse.urlparse(url)
        entity = parsed.path.rsplit("/", 1)[-1]
        rows = [dict(row) for row in SOURCE.get(entity, [])]
        flt = urllib.parse.parse_qs(parsed.query).get("$filter", [None])[0]
        if flt is not None:
            match = re.search(r"ModifiedAt gt (\S+)", flt)
            assert match, f"unhandled $filter: {flt}"
            rows = [r for r in rows if r["ModifiedAt"] >= match.group(1)]
        return json.dumps({"value": rows}).encode("utf-8")

    monkeypatch.setattr("app.ingest.service._fetch_page", fake_fetch)

    created = client.post(
        "/api/sources",
        json={"name": "r1175-crm", "type": "odata"},
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    source_id = created.json()["id"]
    created = client.post(
        "/api/source-connections",
        json={
            "name": "r1175-conn",
            "endpoint": ENDPOINT,
            "protocol_version": "V4",
            "source_id": source_id,
        },
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    created = client.post(
        "/api/odata-service-configs",
        json={
            "name": "r1175-cfg",
            "metadata_path": "$metadata",
            "default_entity_set": "Customers",
            "source_id": source_id,
        },
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    discovered = client.post(
        f"/api/sources/{source_id}/discover", headers=admin_headers
    )
    assert discovered.status_code == 200, discovered.text

    datasets = {
        d["name"]: d["id"]
        for d in client.get("/api/datasets", headers=admin_headers).json()
    }
    pipelines = {}
    for name in ("Customers", "Accounts", "Brands", "Deals", "Notes"):
        body = {
            "name": f"pipe-{name}",
            "dataset_id": datasets[name],
            "cdc_pattern": "cursor",
        }
        created = client.post(
            "/api/pipelines",
            json=body,
            headers=admin_headers,
        )
        assert created.status_code == 201, created.text
        pipelines[name] = created.json()["id"]

    def load(name: str) -> dict:
        calls.clear()
        body = client.post(
            f"/api/pipelines/{pipelines[name]}/runs", headers=admin_headers
        )
        assert body.status_code == 201, body.text
        return body.json()

    def cursor_value(name: str):
        with get_cursor() as cur:
            cur.execute(
                "SELECT cursor_value FROM delta_cursors WHERE pipeline_id = %s",
                (pipelines[name],),
            )
            rows = cur.fetchall()
        assert len(rows) == 1, "one cursor row per cursor pipeline"
        return rows[0]["cursor_value"]

    # ------------------------------------------------------------------
    # The Customers set: a first load brings all three rows. Then every
    # stored row is set to 90 days ago, one customer changes, and a
    # second load brings that one alone.
    # ------------------------------------------------------------------
    body = load("Customers")
    assert body["status"] == "succeeded", body
    assert body["rows_read"] == 3 and body["inserts"] == 3
    assert "$filter" not in urllib.parse.unquote(
        calls[0]
    )  # no position yet: a full load
    assert cursor_value("Customers") == C3

    customers = datasets["Customers"]
    with get_cursor() as cur:
        cur.execute(
            "UPDATE ingested_records SET updated_at = %s WHERE dataset_id = %s",
            (OLD, customers),
        )
        cur.execute(
            "UPDATE ingested_payloads SET ingested_at = %s WHERE dataset_id = %s",
            (OLD, customers),
        )
    SOURCE["Customers"][2]["ModifiedAt"] = C3_NEW  # the latest customer changes
    body = load("Customers")
    assert body["status"] == "succeeded", body
    assert body["rows_read"] == 1 and body["updates"] == 1  # the changed customer alone
    assert "ModifiedAt gt" in urllib.parse.unquote(calls[0])  # changed rows only
    assert cursor_value("Customers") == C3_NEW

    # ------------------------------------------------------------------
    # The policies: 30 days, both classes a load writes — class-scoped
    # and, beside it, a pair for the customers alone.
    # ------------------------------------------------------------------
    def policy(**fields) -> str:
        created = client.post(
            "/api/retention-policies",
            json={"name": f"pol-{uuid.uuid4().hex[:8]}", **fields},
            headers=admin_headers,
        )
        assert created.status_code == 201, created.text
        return created.json()["id"]

    common = dict(action="purge", retention_period_days=30, is_enabled=True)
    rec_class = policy(table_class="ingested_records", scope="class", **common)
    pay_class = policy(table_class="ingested_payloads", scope="class", **common)
    rec_customers = policy(
        table_class="ingested_records", scope="dataset", dataset_id=customers, **common
    )
    pay_customers = policy(
        table_class="ingested_payloads", scope="dataset", dataset_id=customers, **common
    )

    def sweep(policy_id: str) -> dict:
        run = client.post(
            f"/api/retention-policies/{policy_id}/sweep", headers=admin_headers
        )
        assert run.status_code == 200, run.text
        return run.json()

    # ------------------------------------------------------------------
    # Beside it: old and fresh rows of three other owners. The first is
    # a dataset whose pipelines have no position, an empty one, and no
    # cursor row — and a cursor row whose pipeline is gone; the second
    # is a dataset without a pipeline; the third is no dataset at all.
    # ------------------------------------------------------------------
    legacy = client.post(
        "/api/datasets", json={"name": "Legacy"}, headers=admin_headers
    ).json()["id"]
    legacy_pipes = []
    for label in ("a", "b", "c", "d"):
        created = client.post(
            "/api/pipelines",
            json={
                "name": f"legacy-{label}",
                "dataset_id": legacy,
                "cdc_pattern": "cursor",
            },
            headers=admin_headers,
        )
        assert created.status_code == 201, created.text
        legacy_pipes.append(created.json()["id"])
    repo = DeltaCursorPostgresRepository()
    repo.create(
        {
            "name": "cursor:legacy-a",
            "pipeline_id": legacy_pipes[0],
            "cursor_kind": "timestamp",
            "cursor_value": None,
        }
    )  # a pipeline with no position
    repo.create(
        {
            "name": "cursor:legacy-b",
            "pipeline_id": legacy_pipes[1],
            "cursor_kind": "timestamp",
            "cursor_value": "",
        }
    )  # a pipeline with an empty position
    # legacy_pipes[2] keeps no cursor row at all; legacy_pipes[3] stores a
    # position, then the pipeline goes — its cursor row is orphaned.
    repo.create(
        {
            "name": "cursor:legacy-d",
            "pipeline_id": legacy_pipes[3],
            "cursor_kind": "timestamp",
            "cursor_value": "2026-01-01T00:00:00Z",
        }
    )
    # Since #1202 a pipeline's removal takes its cursor row with it, but older
    # databases keep the rows that earlier removals left behind: this row lets
    # go of its pipeline first, as those did, and so stays when the pipeline goes.
    with get_cursor() as cur:
        cur.execute(
            "UPDATE delta_cursors SET pipeline_id = NULL WHERE name = %s",
            ("cursor:legacy-d",),
        )
    assert (
        client.delete(
            f"/api/pipelines/{legacy_pipes[3]}", headers=admin_headers
        ).status_code
        == 204
    )
    with get_cursor() as cur:
        cur.execute(
            "SELECT pipeline_id FROM delta_cursors WHERE name = %s",
            ("cursor:legacy-d",),
        )
        assert (
            cur.fetchone()["pipeline_id"] is None
        )  # the position outlives its pipeline

    orphan_dataset = client.post(
        "/api/datasets", json={"name": "Orphan"}, headers=admin_headers
    ).json()[
        "id"
    ]  # a dataset without a pipeline

    seeded = {
        "legacy": _seed_owner(legacy, "legacy"),
        "orphan": _seed_owner(orphan_dataset, "orphan"),
        "none": _seed_owner(None, "none"),
    }

    # ------------------------------------------------------------------
    # The class sweep purges the 3 old rows of the other owners. It keeps
    # all three customers — the two past the cutoff named on the run, its
    # status still succeeded.
    # ------------------------------------------------------------------
    kept_two = f"Kept 2 old rows of Customers: {REASON}"
    for policy_id in (rec_class, pay_class):
        run = sweep(policy_id)
        assert run["status"] == "succeeded"
        assert run["records_purged"] == 3
        assert run["error_detail"] == kept_two
    assert len(_row_ids("ingested_records", customers)) == 3
    assert len(_row_ids("ingested_payloads", customers)) == 3
    for tag, owner in (
        ("legacy", legacy),
        ("orphan", orphan_dataset),
        ("none", None),
    ):
        for cls in ("ingested_records", "ingested_payloads"):
            left = _row_ids(cls, owner)
            assert seeded[tag][f"{cls}-fresh"] in left
            assert seeded[tag][f"{cls}-old"] not in left

    # A policy for the customers alone purges nothing, and says the same.
    for policy_id in (rec_customers, pay_customers):
        run = sweep(policy_id)
        assert run["status"] == "succeeded"
        assert run["records_purged"] == 0
        assert run["error_detail"] == kept_two

    # ------------------------------------------------------------------
    # Four more datasets loaded by their changes — one of them without an
    # old row. The run names the first three of the kept, by name, and
    # counts the rest.
    # ------------------------------------------------------------------
    for name in ("Accounts", "Brands", "Deals", "Notes"):
        body = load(name)
        assert body["status"] == "succeeded", body
        assert body["rows_read"] == 1 and body["inserts"] == 1
        assert cursor_value(name) == SOURCE[name][0]["ModifiedAt"]  # a stored position
    # Deals' pipeline is switched off after its load (since #1185 a switched-off
    # pipeline loads nothing): its cursor still marks the dataset as loaded by
    # its changes.
    switched = client.put(
        f"/api/pipelines/{pipelines['Deals']}",
        json={"is_enabled": False},
        headers=admin_headers,
    )
    assert switched.status_code == 200, switched.text
    assert switched.json()["is_enabled"] is False
    for name in ("Accounts", "Brands", "Deals"):  # Notes keeps its row fresh
        with get_cursor() as cur:
            cur.execute(
                "UPDATE ingested_records SET updated_at = %s WHERE dataset_id = %s",
                (OLD, datasets[name]),
            )
            cur.execute(
                "UPDATE ingested_payloads SET ingested_at = %s WHERE dataset_id = %s",
                (OLD, datasets[name]),
            )
    kept_five = f"Kept 5 old rows of Accounts, Brands, Customers and 1 more: {REASON}"
    for policy_id in (rec_class, pay_class):
        run = sweep(policy_id)
        assert run["status"] == "succeeded"
        assert run["records_purged"] == 0
        assert run["error_detail"] == kept_five

    # ------------------------------------------------------------------
    # The stored position is cleared and one customer is gone in the
    # source: the next load reads everything — no filter, the two rows
    # that remain.
    # ------------------------------------------------------------------
    def clear_position(name: str) -> None:
        with get_cursor() as cur:
            cur.execute(
                "UPDATE delta_cursors SET cursor_value = NULL WHERE pipeline_id = %s",
                (pipelines[name],),
            )

    clear_position("Customers")
    SOURCE["Customers"] = [r for r in SOURCE["Customers"] if r["CustomerID"] != 1]
    body = load("Customers")
    assert body["status"] == "succeeded", body
    assert body["rows_read"] == 2 and body["updates"] == 2  # all that remains
    assert "$filter" not in urllib.parse.unquote(calls[0])  # the load reads everything
    assert cursor_value("Customers") == C3_NEW

    # ------------------------------------------------------------------
    # The position cleared again: a sweep purges the customer that is
    # gone in the source, and the other two stay. A run that kept nothing
    # has no error_detail.
    # ------------------------------------------------------------------
    with get_cursor() as cur:
        cur.execute(
            "SELECT business_key, id FROM ingested_records WHERE dataset_id = %s",
            (customers,),
        )
        records_by_key = {r["business_key"]: r["id"] for r in cur.fetchall()}
        cur.execute(
            "SELECT business_key, id FROM ingested_payloads WHERE dataset_id = %s",
            (customers,),
        )
        payloads_by_key = {r["business_key"]: r["id"] for r in cur.fetchall()}
    clear_position("Customers")
    for policy_id in (rec_customers, pay_customers):
        run = sweep(policy_id)
        assert run["status"] == "succeeded"
        assert run["records_purged"] == 1
        assert run["error_detail"] is None  # kept nothing
    records_left = _row_ids("ingested_records", customers)
    payloads_left = _row_ids("ingested_payloads", customers)
    assert records_by_key["1"] not in records_left  # the gone customer, purged
    assert payloads_by_key["1"] not in payloads_left
    for key in ("2", "3"):  # the other two stay, freshly loaded
        assert records_by_key[key] in records_left
        assert payloads_by_key[key] in payloads_left
