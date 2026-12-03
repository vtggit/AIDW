"""Issue #878 — freeform proof: the runs row records how the run's read ended.

Proves, in a single node:

* capped: with ``INGEST_MAX_ROWS_PER_RUN=600`` and two full pages of 500 rows,
  the run succeeds with ``rows_read`` 600; the stored row has ``capped`` true
  and ``rows_skipped_no_key`` 0, and ``GET /api/runs/{id}`` says the same.
* read to the end: with the variable unset and one short page of 120 rows,
  three of which have ``OrderID`` null, the run succeeds; the stored row has
  ``capped`` false and ``rows_skipped_no_key`` 3, and ``GET /api/runs/{id}``
  says the same.
* failed: a run whose fetch raises ``OSError`` ends ``failed``, with
  ``capped`` false and ``rows_skipped_no_key`` null.
* the columns: ``information_schema.columns`` reports ``capped`` as a not-null
  boolean with a default containing ``false``, and ``rows_skipped_no_key`` as
  a nullable integer.
* the migration: alembic against the test database downgrades to the parent
  revision (both columns gone) and upgrades to head in a ``finally`` (both
  back).
"""

import json
import os
import subprocess
import sys
from pathlib import Path

from app.db.connection import get_cursor

_RICH_EDMX = b"""<?xml version="1.0" encoding="utf-8"?>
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

_T = "1998-05-01T00:00:00Z"
_T_LATER = "1998-05-02T00:00:00Z"
_EMPTY_PAGE = json.dumps({"value": []}).encode()


def _page(rows):
    return json.dumps({"value": rows}).encode()


def _make_odata_source(
    client, admin_headers, name, endpoint="https://svc.example/odata"
):
    sid = client.post(
        "/api/sources", json={"name": name, "type": "odata"}, headers=admin_headers
    ).json()["id"]
    client.post(
        "/api/source-connections",
        json={
            "name": f"conn-{name}",
            "endpoint": endpoint,
            "protocol_version": "V4",
            "source_id": sid,
        },
        headers=admin_headers,
    )
    client.post(
        "/api/odata-service-configs",
        json={
            "name": f"cfg-{name}",
            "metadata_path": "$metadata",
            "default_entity_set": "Orders",
            "source_id": sid,
        },
        headers=admin_headers,
    )
    return sid


def _discovered(client, admin_headers, monkeypatch, name):
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.discovery.service._fetch_metadata", lambda url: _RICH_EDMX)
    sid = _make_odata_source(client, admin_headers, name)
    r = client.post(f"/api/sources/{sid}/discover", headers=admin_headers)
    assert r.status_code == 200, r.text
    return sid


def _dataset_for_source(client, admin_headers, sid):
    return next(
        d["id"]
        for d in client.get("/api/datasets", headers=admin_headers).json()
        if d["source_id"] == sid
    )


def _make_pipeline(client, admin_headers, did, name):
    return client.post(
        "/api/pipelines",
        json={"name": name, "dataset_id": did, "cdc_pattern": "cursor"},
        headers=admin_headers,
    ).json()["id"]


def _arm(client, admin_headers, monkeypatch, pages):
    """Enable egress, queue ingest fetch payloads (recording URLs), quiet the profiler egress."""
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    calls = []
    queue = list(pages)

    def fake_fetch(url):
        calls.append(url)
        return queue.pop(0)

    monkeypatch.setattr("app.ingest.service._fetch_page", fake_fetch)
    monkeypatch.setattr("app.profiling.service._fetch_rows", lambda url: _EMPTY_PAGE)
    return calls


def _run_columns(run_id):
    """The (capped, rows_skipped_no_key) pair as stored on the run row."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT capped, rows_skipped_no_key FROM runs WHERE id = %s",
            (run_id,),
        )
        row = cur.fetchone()
    return row["capped"], row["rows_skipped_no_key"]


def _present_columns():
    """The subset of (capped, rows_skipped_no_key) the runs table carries right now."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT column_name FROM information_schema.columns "
            "WHERE table_name = 'runs' "
            "AND column_name IN ('capped', 'rows_skipped_no_key')"
        )
        return {r["column_name"] for r in cur.fetchall()}


def _alembic(*args: str) -> None:
    """Run an alembic command against the test database."""
    backend_dir = Path(__file__).resolve().parents[1]
    env = {**os.environ, "DB_NAME": "aicrm_test_db"}
    subprocess.run(
        [
            sys.executable,
            "-m",
            "alembic",
            "-c",
            str(backend_dir / "alembic.ini"),
            *args,
        ],
        cwd=backend_dir,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )


def test_issue878_freeform(client, admin_headers, monkeypatch):
    monkeypatch.delenv("INGEST_MAX_ROWS_PER_RUN", raising=False)
    sid = _discovered(client, admin_headers, monkeypatch, "iss878-a")
    did = _dataset_for_source(client, admin_headers, sid)

    page1 = _page([{"OrderID": i, "OrderDate": _T} for i in range(1, 501)])
    page2 = _page([{"OrderID": i, "OrderDate": _T_LATER} for i in range(501, 1001)])

    # ------------------------------------------------------------------
    # Capped: cap 600, two full pages of 500 — the run stops at 600 with
    # the set still unread.
    # ------------------------------------------------------------------
    monkeypatch.setenv("INGEST_MAX_ROWS_PER_RUN", "600")
    pid_cap = _make_pipeline(client, admin_headers, did, "iss878-pipe-cap")
    _arm(client, admin_headers, monkeypatch, [page1, page2])
    b = client.post(f"/api/pipelines/{pid_cap}/runs", headers=admin_headers).json()
    assert b["status"] == "succeeded", b
    assert b["rows_read"] == 600
    rid = b["id"]
    assert _run_columns(rid) == (True, 0)
    g = client.get(f"/api/runs/{rid}", headers=admin_headers)
    assert g.status_code == 200, g.text
    body = g.json()
    assert body["rows_read"] == 600
    assert body["capped"] is True
    assert body["rows_skipped_no_key"] == 0
    monkeypatch.delenv("INGEST_MAX_ROWS_PER_RUN", raising=False)

    # ------------------------------------------------------------------
    # Read to the end: no cap, one short page of 120 rows, three of them
    # keyless — the run reaches the end of the set.
    # ------------------------------------------------------------------
    pid_end = _make_pipeline(client, admin_headers, did, "iss878-pipe-end")
    keyless = [{"OrderID": None, "OrderDate": _T} for _ in range(3)]
    keyed = [{"OrderID": i, "OrderDate": _T} for i in range(1, 118)]
    calls = _arm(client, admin_headers, monkeypatch, [_page(keyless + keyed)])
    b = client.post(f"/api/pipelines/{pid_end}/runs", headers=admin_headers).json()
    assert b["status"] == "succeeded", b
    assert b["rows_read"] == 120
    assert len(calls) == 1  # the short page ends the set — no second request
    rid = b["id"]
    assert _run_columns(rid) == (False, 3)
    g = client.get(f"/api/runs/{rid}", headers=admin_headers)
    assert g.status_code == 200, g.text
    body = g.json()
    assert body["rows_read"] == 120
    assert body["capped"] is False
    assert body["rows_skipped_no_key"] == 3

    # ------------------------------------------------------------------
    # Failed: the fetch raises OSError — the run ends failed and the
    # columns keep the values a run that never finished has.
    # ------------------------------------------------------------------
    pid_fail = _make_pipeline(client, admin_headers, did, "iss878-pipe-fail")

    def boom(url):
        raise OSError("connection reset by peer")

    monkeypatch.setattr("app.ingest.service._fetch_page", boom)
    b = client.post(f"/api/pipelines/{pid_fail}/runs", headers=admin_headers).json()
    assert b["status"] == "failed", b
    rid = b["id"]
    assert _run_columns(rid) == (False, None)
    g = client.get(f"/api/runs/{rid}", headers=admin_headers)
    assert g.status_code == 200, g.text
    body = g.json()
    assert body["status"] == "failed"
    assert body["capped"] is False
    assert body["rows_skipped_no_key"] is None

    # ------------------------------------------------------------------
    # The columns: information_schema describes both.
    # ------------------------------------------------------------------
    with get_cursor() as cur:
        cur.execute(
            "SELECT column_name, data_type, is_nullable, column_default "
            "FROM information_schema.columns "
            "WHERE table_name = 'runs' "
            "AND column_name IN ('capped', 'rows_skipped_no_key')"
        )
        cols = {r["column_name"]: r for r in cur.fetchall()}
    assert cols["capped"]["data_type"] == "boolean"
    assert cols["capped"]["is_nullable"] == "NO"
    assert "false" in cols["capped"]["column_default"]
    assert cols["rows_skipped_no_key"]["data_type"] == "integer"
    assert cols["rows_skipped_no_key"]["is_nullable"] == "YES"

    # ------------------------------------------------------------------
    # The migration: downgrading to the parent revision drops both
    # columns; upgrading to head (in a finally) puts them back.
    # ------------------------------------------------------------------
    assert _present_columns() == {"capped", "rows_skipped_no_key"}
    try:
        _alembic("downgrade", "0108_suppr_dataset_restrict")
        assert _present_columns() == set()
    finally:
        _alembic("upgrade", "head")
    assert _present_columns() == {"capped", "rows_skipped_no_key"}
