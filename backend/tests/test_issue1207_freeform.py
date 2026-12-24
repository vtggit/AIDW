"""Proof for the dataset overview: one statement, whole answer as a user."""

import json
import re
from contextlib import contextmanager

from app.db.connection import get_cursor
from app.models.datasets import DatasetLastLoad, DatasetOverview
from app.services import dataset_overview_service as overview_module
from tests.test_issue885_freeform import _alembic

_INDEX_NAME = "idx_runs_newest_finished"
_PARENT_REVISION = "0120_idx_sequence_runs_newest"


def _insert(sql, params):
    with get_cursor() as cur:
        cur.execute(sql, params)


def _index_defs():
    with get_cursor() as cur:
        cur.execute(
            "SELECT indexname, indexdef FROM pg_indexes "
            "WHERE tablename = 'runs' AND indexname = %s",
            (_INDEX_NAME,),
        )
        return [dict(row) for row in cur.fetchall()]


def _assert_index_present():
    defs = _index_defs()
    assert len(defs) == 1, defs
    indexdef = defs[0]["indexdef"]
    assert re.search(
        r"\(pipeline_id,\s*finished_at\s+DESC\s+NULLS\s+LAST,\s*id\s+DESC\)",
        indexdef,
    ), indexdef
    assert "WHERE" in indexdef.upper(), indexdef
    assert "status" in indexdef, indexdef
    assert "'succeeded'" in indexdef and "'failed'" in indexdef, indexdef


class _CountingCursor:
    def __init__(self, cursor, statements):
        self._cursor = cursor
        self._statements = statements

    def execute(self, query, *args):
        self._statements.append(query if isinstance(query, str) else query.decode())
        return self._cursor.execute(query, *args)

    def __getattr__(self, name):
        return getattr(self._cursor, name)


def test_issue1207_freeform(client, admin_headers, user_headers, monkeypatch):
    # No dataset: an empty list, as a user without the admin role.
    resp = client.get("/api/datasets/overview", headers=user_headers)
    assert resp.status_code == 200, resp.text
    assert resp.json() == []

    # Identity: the overview is for anyone signed in, writes are admin-only,
    # and no sign-in is refused as unauthenticated.
    assert client.get("/api/datasets/overview").status_code == 401
    assert (
        client.get("/api/datasets/overview", headers=admin_headers).status_code == 200
    )
    assert (
        client.post(
            "/api/datasets", json={"name": "nope"}, headers=user_headers
        ).status_code
        == 403
    )

    # The response schema carries null/empty defaults for missing parts.
    bare = DatasetOverview(id="ov-bare", name="Bare")
    assert bare.source_id is None and bare.source_name is None
    assert bare.fields == 0 and bare.rows == 0
    assert bare.pipelines == [] and bare.tiles == [] and bare.last_load is None
    assert DatasetLastLoad(status="succeeded").capped is False
    assert DatasetLastLoad(status="succeeded").finished_at is None
    assert DatasetLastLoad(status="succeeded").error_detail is None

    _insert(
        "INSERT INTO sources (id, name, created_at, updated_at) "
        "VALUES (%s, %s, NOW(), NOW())",
        ("ov-src-1", "Source One"),
    )
    for dataset_id, name, source_id in (
        ("ov-ds-budget", "Budget", "ov-src-1"),
        ("ov-ds-customers", "customers", "ov-src-1"),
        ("ov-ds-orders", "Orders", "ov-src-1"),
        ("ov-ds-typed", "Typed by hand", None),
    ):
        _insert(
            "INSERT INTO datasets (id, name, source_id, created_at, updated_at) "
            "VALUES (%s, %s, %s, NOW(), NOW())",
            (dataset_id, name, source_id),
        )

    for field_id, name, dataset_id in (
        ("ov-f-orders-1", "OrderID", "ov-ds-orders"),
        ("ov-f-orders-2", "Region", "ov-ds-orders"),
        ("ov-f-orders-3", "Amount", "ov-ds-orders"),
        ("ov-f-orders-4", "ShipCountry", "ov-ds-orders"),
        ("ov-f-cust-1", "CustomerID", "ov-ds-customers"),
    ):
        _insert(
            "INSERT INTO discovered_fields "
            "(id, name, dataset_id, created_at, updated_at) "
            "VALUES (%s, %s, %s, NOW(), NOW())",
            (field_id, name, dataset_id),
        )

    payload = json.dumps({"value": 1})
    for payload_id, dataset_id, key in (
        ("ov-payload-orders-1", "ov-ds-orders", "orders-1"),
        ("ov-payload-orders-2", "ov-ds-orders", "orders-2"),
        ("ov-payload-cust-1", "ov-ds-customers", "cust-1"),
        ("ov-payload-cust-2", "ov-ds-customers", "cust-2"),
        ("ov-payload-cust-3", "ov-ds-customers", "cust-3"),
        ("ov-payload-budget-1", "ov-ds-budget", "budget-1"),
    ):
        _insert(
            "INSERT INTO ingested_payloads "
            "(id, name, dataset_id, business_key, payload, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s::jsonb, NOW(), NOW())",
            (payload_id, payload_id, dataset_id, key, payload),
        )

    for pipeline_id, name, dataset_id, is_enabled in (
        ("ov-p-orders-alpha", "alpha-pipeline", "ov-ds-orders", None),
        ("ov-p-orders-zeta", "zeta-pipeline", "ov-ds-orders", False),
        ("ov-p-customers", "customers-pipeline", "ov-ds-customers", True),
        ("ov-p-budget", "budget-pipeline", "ov-ds-budget", True),
    ):
        _insert(
            "INSERT INTO pipelines "
            "(id, name, dataset_id, is_enabled, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, NOW(), NOW())",
            (pipeline_id, name, dataset_id, is_enabled),
        )

    for run_id, pipeline_id, status, finished_at, capped, error_detail in (
        (
            "ov-r-orders-a-old",
            "ov-p-orders-alpha",
            "succeeded",
            "2026-12-01T10:00:00+00:00",
            False,
            None,
        ),
        (
            "ov-r-orders-b-failed",
            "ov-p-orders-alpha",
            "failed",
            "2026-12-05T22:05:30+00:00",
            False,
            "upstream timeout",
        ),
        (
            "ov-r-orders-c-running",
            "ov-p-orders-alpha",
            "running",
            "2026-12-06T10:00:00+00:00",
            False,
            None,
        ),
        (
            "ov-r-orders-zeta-old",
            "ov-p-orders-zeta",
            "succeeded",
            "2026-12-03T10:00:00+00:00",
            False,
            None,
        ),
        (
            "ov-r-cust-a-failed",
            "ov-p-customers",
            "failed",
            "2026-12-04T10:02:00+00:00",
            False,
            "earlier failure",
        ),
        (
            "ov-r-cust-z-succeeded",
            "ov-p-customers",
            "succeeded",
            "2026-12-04T10:02:00+00:00",
            True,
            None,
        ),
        (
            "ov-r-cust-zz-null",
            "ov-p-customers",
            "succeeded",
            None,
            False,
            None,
        ),
        ("ov-r-budget-pending", "ov-p-budget", "pending", None, False, None),
    ):
        _insert(
            "INSERT INTO runs "
            "(id, name, pipeline_id, status, finished_at, capped, "
            "error_detail, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, NOW(), NOW())",
            (run_id, run_id, pipeline_id, status, finished_at, capped, error_detail),
        )

    _insert(
        "INSERT INTO dashboards (id, name, created_at, updated_at) "
        "VALUES (%s, %s, NOW(), NOW())",
        ("ov-dash-1", "Main Dashboard"),
    )
    for suggestion_id, name in (
        ("ov-sugg-orders-1", "Orders by region suggestion"),
        ("ov-sugg-orders-2", "Suggestion only suggestion"),
    ):
        _insert(
            "INSERT INTO suggestions "
            "(id, name, dataset_id, created_at, updated_at) "
            "VALUES (%s, %s, 'ov-ds-orders', NOW(), NOW())",
            (suggestion_id, name),
        )

    for tile_id, name, dashboard_id, suggestion_id, title in (
        (
            "ov-tile-sugg",
            "orders-suggestion-item",
            "ov-dash-1",
            "ov-sugg-orders-1",
            "Orders by Region",
        ),
        ("ov-tile-hand", "hand-item", None, None, "Hand Built Tile"),
        (
            "ov-tile-sugg-only",
            "suggestion-only-item",
            "ov-dash-1",
            "ov-sugg-orders-2",
            None,
        ),
    ):
        _insert(
            "INSERT INTO dashboard_items "
            "(id, name, dashboard_id, source_suggestion_id, title, "
            "created_at, updated_at) VALUES (%s, %s, %s, %s, %s, NOW(), NOW())",
            (tile_id, name, dashboard_id, suggestion_id, title),
        )

    for link_id, tile_id, field_id in (
        ("ov-dif-1", "ov-tile-sugg", "ov-f-orders-1"),
        ("ov-dif-2", "ov-tile-sugg", "ov-f-orders-2"),
        ("ov-dif-3", "ov-tile-hand", "ov-f-orders-3"),
        ("ov-dif-4", "ov-tile-hand", "ov-f-orders-4"),
    ):
        _insert(
            "INSERT INTO dashboard_item_fields "
            "(id, name, dashboard_item_id, discovered_field_id, field_role, "
            "created_at, updated_at) VALUES (%s, %s, %s, %s, 'measure', NOW(), NOW())",
            (link_id, link_id, tile_id, field_id),
        )

    resp = client.get("/api/datasets/overview", headers=user_headers)
    assert resp.status_code == 200, resp.text
    assert resp.json() == [
        {
            "id": "ov-ds-budget",
            "name": "Budget",
            "source_id": "ov-src-1",
            "source_name": "Source One",
            "fields": 0,
            "rows": 1,
            "pipelines": [
                {"id": "ov-p-budget", "name": "budget-pipeline", "is_enabled": True}
            ],
            "tiles": [],
            "last_load": None,
            "loads_by": None,
        },
        {
            "id": "ov-ds-customers",
            "name": "customers",
            "source_id": "ov-src-1",
            "source_name": "Source One",
            "fields": 1,
            "rows": 3,
            "pipelines": [
                {
                    "id": "ov-p-customers",
                    "name": "customers-pipeline",
                    "is_enabled": True,
                }
            ],
            "tiles": [],
            "last_load": {
                "status": "succeeded",
                "capped": True,
                "finished_at": "2026-12-04T10:02:00+00:00",
                "error_detail": None,
            },
            "loads_by": None,
        },
        {
            "id": "ov-ds-orders",
            "name": "Orders",
            "source_id": "ov-src-1",
            "source_name": "Source One",
            "fields": 4,
            "rows": 2,
            "pipelines": [
                {
                    "id": "ov-p-orders-alpha",
                    "name": "alpha-pipeline",
                    "is_enabled": True,
                },
                {
                    "id": "ov-p-orders-zeta",
                    "name": "zeta-pipeline",
                    "is_enabled": False,
                },
            ],
            "tiles": [
                {
                    "id": "ov-tile-hand",
                    "name": "Hand Built Tile",
                    "dashboard_name": None,
                },
                {
                    "id": "ov-tile-sugg",
                    "name": "Orders by Region",
                    "dashboard_name": "Main Dashboard",
                },
                {
                    "id": "ov-tile-sugg-only",
                    "name": "suggestion-only-item",
                    "dashboard_name": "Main Dashboard",
                },
            ],
            "last_load": {
                "status": "failed",
                "capped": False,
                "finished_at": "2026-12-05T22:05:30+00:00",
                "error_detail": "upstream timeout",
            },
            "loads_by": None,
        },
        {
            "id": "ov-ds-typed",
            "name": "Typed by hand",
            "source_id": None,
            "source_name": None,
            "fields": 0,
            "rows": 0,
            "pipelines": [],
            "tiles": [],
            "last_load": None,
            "loads_by": None,
        },
    ]

    # The single-dataset route still answers one dataset, and is not
    # shadowed by the overview route.
    single = client.get("/api/datasets/ov-ds-orders", headers=user_headers)
    assert single.status_code == 200, single.text
    assert single.json()["id"] == "ov-ds-orders"
    assert single.json()["name"] == "Orders"
    assert client.get("/api/datasets/ov-ds-orders").status_code == 401

    # read_overview() sends one statement.
    statements: list[str] = []
    original_get_cursor = overview_module.get_cursor

    @contextmanager
    def probing_cursor():
        with original_get_cursor() as cursor:
            yield _CountingCursor(cursor, statements)

    monkeypatch.setattr(overview_module, "get_cursor", probing_cursor)
    statements.clear()
    rows = overview_module.read_overview()
    assert len(statements) == 1, statements
    assert [row["id"] for row in rows] == [
        "ov-ds-budget",
        "ov-ds-customers",
        "ov-ds-orders",
        "ov-ds-typed",
    ]
    monkeypatch.undo()

    # The index has the three columns in their order, for the finished
    # runs, and goes away and comes back with the migration.
    _assert_index_present()
    _alembic("downgrade", _PARENT_REVISION)
    try:
        assert _index_defs() == [], _index_defs()
    finally:
        _alembic("upgrade", "head")
    _assert_index_present()
    resp = client.get("/api/datasets/overview", headers=user_headers)
    assert resp.status_code == 200, resp.text
    assert resp.json()[2]["last_load"]["status"] == "failed"

    # Made last: the datasets still come in the order of their names, small
    # and capital letters alike, then of their ids, and so do the pipelines
    # of a dataset. Two pipelines' finished runs that ended at one time: the
    # greater id is the last load. A pipeline whose only finished run has no
    # end time does not outrank one that has.
    for dataset_id, name in (
        ("ov-ds-zz-aardvark", "aardvark"),
        ("ov-ds-a-orders", "ORDERS"),
    ):
        _insert(
            "INSERT INTO datasets (id, name, source_id, created_at, updated_at) "
            "VALUES (%s, %s, NULL, NOW(), NOW())",
            (dataset_id, name),
        )
    for pipeline_id, name in (
        ("ov-p-aard-b", "b-load"),
        ("ov-p-aard-a", "A-load"),
        ("ov-p-aard-c", "c-load"),
    ):
        _insert(
            "INSERT INTO pipelines "
            "(id, name, dataset_id, is_enabled, created_at, updated_at) "
            "VALUES (%s, %s, 'ov-ds-zz-aardvark', TRUE, NOW(), NOW())",
            (pipeline_id, name),
        )
    for run_id, pipeline_id, status, finished_at, capped, error_detail in (
        (
            "ov-r-aard-1",
            "ov-p-aard-b",
            "failed",
            "2026-12-10T08:00:00+00:00",
            False,
            "aardvark failure",
        ),
        (
            "ov-r-aard-9",
            "ov-p-aard-a",
            "succeeded",
            "2026-12-10T08:00:00+00:00",
            True,
            None,
        ),
        ("ov-r-aard-z", "ov-p-aard-c", "succeeded", None, False, None),
    ):
        _insert(
            "INSERT INTO runs "
            "(id, name, pipeline_id, status, finished_at, capped, "
            "error_detail, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, NOW(), NOW())",
            (run_id, run_id, pipeline_id, status, finished_at, capped, error_detail),
        )
    resp = client.get("/api/datasets/overview", headers=user_headers)
    assert resp.status_code == 200, resp.text
    found = resp.json()
    assert [(entry["name"], entry["id"]) for entry in found] == [
        ("aardvark", "ov-ds-zz-aardvark"),
        ("Budget", "ov-ds-budget"),
        ("customers", "ov-ds-customers"),
        ("ORDERS", "ov-ds-a-orders"),
        ("Orders", "ov-ds-orders"),
        ("Typed by hand", "ov-ds-typed"),
    ]
    assert [p["name"] for p in found[0]["pipelines"]] == ["A-load", "b-load", "c-load"]
    assert found[0]["last_load"] == {
        "status": "succeeded",
        "capped": True,
        "finished_at": "2026-12-10T08:00:00+00:00",
        "error_detail": None,
    }
