"""Proof for the loads_by entry of the dataset overview."""

from contextlib import contextmanager

from app.db.connection import get_cursor
from app.ingest.change_date import is_change_date
from app.models.datasets import DatasetLoadsBy, DatasetOverview
from app.services import dataset_overview_service as overview_module


def _insert(sql, params):
    with get_cursor() as cur:
        cur.execute(sql, params)


class _CountingCursor:
    def __init__(self, cursor, statements):
        self._cursor = cursor
        self._statements = statements

    def execute(self, query, *args):
        self._statements.append(query if isinstance(query, str) else query.decode())
        return self._cursor.execute(query, *args)

    def __getattr__(self, name):
        return getattr(self._cursor, name)


def _overview_by_id(client, headers):
    resp = client.get("/api/datasets/overview", headers=headers)
    assert resp.status_code == 200, resp.text
    return {entry["id"]: entry["loads_by"] for entry in resp.json()}


def _field(name, data_type="Edm.DateTimeOffset", is_key=False):
    return {"name": name, "data_type": data_type, "is_key": is_key}


def test_issue1314_freeform(client, admin_headers, user_headers, monkeypatch):
    monkeypatch.delenv("INGEST_CHANGE_FIELD", raising=False)

    # Identity: the overview answers a user without the admin role,
    # a write stays admin-only, and no token is unauthenticated.
    assert client.get("/api/datasets/overview").status_code == 401
    assert client.get("/api/datasets/overview", headers=user_headers).status_code == 200
    assert (
        client.post(
            "/api/datasets", json={"name": "nope"}, headers=user_headers
        ).status_code
        == 403
    )
    assert (
        client.get("/api/datasets/overview", headers=admin_headers).status_code == 200
    )

    # The model carries loads_by, defaulting to null.
    assert DatasetOverview(id="lb-bare", name="Bare").loads_by is None
    assert DatasetLoadsBy(
        name="LastModifiedDateTime", change_date=True
    ).model_dump() == {"name": "LastModifiedDateTime", "change_date": True}

    for run_id in ("lb-run-old", "lb-run-latest"):
        _insert(
            "INSERT INTO discovery_runs (id, name, created_at, updated_at) "
            "VALUES (%s, %s, NOW(), NOW())",
            (run_id, run_id),
        )

    for dataset_id, name, last_seen_run_id in (
        ("lb-ds-main", "Main", None),
        ("lb-ds-key-change", "Key change", None),
        ("lb-ds-business", "Business", None),
        ("lb-ds-position", "Position", None),
        ("lb-ds-stale", "Stale", "lb-run-latest"),
        ("lb-ds-no-own", "No own discovery", None),
        ("lb-ds-empty", "Empty", None),
    ):
        _insert(
            "INSERT INTO datasets "
            "(id, name, source_id, last_seen_run_id, created_at, updated_at) "
            "VALUES (%s, %s, NULL, %s, NOW(), NOW())",
            (dataset_id, name, last_seen_run_id),
        )

    for field_id, name, data_type, dataset_id, is_key, position, last_seen_run_id in (
        (
            "lb-f-main-key",
            "OrderID",
            "Edm.Int32",
            "lb-ds-main",
            True,
            0,
            None,
        ),
        (
            "lb-f-main-order",
            "OrderDate",
            "Edm.DateTimeOffset",
            "lb-ds-main",
            False,
            1,
            None,
        ),
        (
            "lb-f-main-price",
            "PriceChangeDate",
            "Edm.DateTimeOffset",
            "lb-ds-main",
            False,
            2,
            None,
        ),
        (
            "lb-f-main-last",
            "LastChangeDateTime",
            "Edm.DateTimeOffset",
            "lb-ds-main",
            False,
            3,
            None,
        ),
        (
            "lb-f-key-change",
            "LastModifiedDateTime",
            "Edm.DateTimeOffset",
            "lb-ds-key-change",
            True,
            0,
            None,
        ),
        (
            "lb-f-biz-order",
            "OrderDate",
            "Edm.DateTimeOffset",
            "lb-ds-business",
            False,
            0,
            None,
        ),
        (
            "lb-f-biz-created",
            "CreatedAt",
            "Edm.DateTimeOffset",
            "lb-ds-business",
            False,
            1,
            None,
        ),
        (
            "lb-f-pos-last",
            "LastChangeDate",
            "Edm.Date",
            "lb-ds-position",
            False,
            0,
            None,
        ),
        (
            "lb-f-pos-change",
            "ChangeDate",
            "Edm.Date",
            "lb-ds-position",
            False,
            1,
            None,
        ),
        (
            "lb-f-stale-change",
            "LastModifiedDateTime",
            "Edm.DateTimeOffset",
            "lb-ds-stale",
            False,
            0,
            "lb-run-old",
        ),
        (
            "lb-f-stale-order",
            "OrderDate",
            "Edm.DateTimeOffset",
            "lb-ds-stale",
            False,
            1,
            "lb-run-latest",
        ),
        (
            "lb-f-no-own-change",
            "LastModifiedDateTime",
            "Edm.DateTimeOffset",
            "lb-ds-no-own",
            False,
            0,
            "lb-run-old",
        ),
    ):
        _insert(
            "INSERT INTO discovered_fields "
            "(id, name, data_type, dataset_id, is_key, field_position, "
            "last_seen_run_id, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, NOW(), NOW())",
            (
                field_id,
                name,
                data_type,
                dataset_id,
                is_key,
                position,
                last_seen_run_id,
            ),
        )

    default = {
        "lb-ds-main": {"name": "LastChangeDateTime", "change_date": True},
        "lb-ds-key-change": None,
        "lb-ds-business": None,
        "lb-ds-position": {"name": "LastChangeDate", "change_date": True},
        "lb-ds-stale": None,
        "lb-ds-no-own": {"name": "LastModifiedDateTime", "change_date": True},
        "lb-ds-empty": None,
    }
    assert _overview_by_id(client, user_headers) == default

    monkeypatch.setenv("INGEST_CHANGE_FIELD", "any-date")
    assert _overview_by_id(client, user_headers) == {
        **default,
        "lb-ds-business": {"name": "CreatedAt", "change_date": False},
        "lb-ds-stale": {"name": "OrderDate", "change_date": False},
    }

    monkeypatch.setenv("INGEST_CHANGE_FIELD", "change-date")
    assert _overview_by_id(client, user_headers) == default

    monkeypatch.delenv("INGEST_CHANGE_FIELD", raising=False)
    assert _overview_by_id(client, user_headers) == default

    assert is_change_date(_field("LastModifiedDateTime")) is True
    assert is_change_date(_field("CreatedAt")) is False
    assert is_change_date(_field("LastModifiedDateTime", is_key=True)) is False
    assert (
        is_change_date(_field("LastModifiedDateTime", data_type="Edm.String")) is False
    )

    # read_overview() sends exactly one statement, with the same loads_by.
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
    assert {row["id"]: row["loads_by"] for row in rows} == default
