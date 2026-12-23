"""Proof for issue #1213 — the detail table for a dashboard item.

One test, through the public routes: the table of the Orders dataset from
the live sample and from landed rows, in date order, with its cells, its
period, its PII withholding, its suppression, its 50-row cap, and its
refusal when it is no longer a table.
"""

import json
import uuid
from datetime import date, timedelta

from app.db.connection import get_cursor
from app.ingest import time_grain
from app.ingest.landing import upsert_payloads
from tests.test_dashboard_item_data import (
    PEPPER,
    _accept,
    _business_key_of,
    _data,
    _dataset_id,
    _discover,
    _enable_data,
    _field_id,
    _suppress,
)

_COLUMNS = [
    {"name": "OrderID", "kind": "number"},
    {"name": "OrderDate", "kind": "date"},
    {"name": "Freight", "kind": "number"},
    {"name": "ShipCountry", "kind": "text"},
    {"name": "CustomerID", "kind": "number"},
]

_LONG_TEXT = "X" * 130
_TRUNCATED_TEXT = "X" * 119 + "…"

# Six orders, in the source's order.  Two share 2026-05-04 (one plain, one
# /Date(ms)/ with a time); an earlier date carries a time and an offset;
# another is earlier still; one names no date; 1900-01-01 names none.
_ROW_BY_ID = {
    1: {
        "OrderID": 1,
        "OrderDate": "2026-05-04",
        "Freight": "12.50",
        "ShipCountry": "USA",
        "CustomerID": 1001,
    },
    2: {
        "OrderID": 2,
        "OrderDate": "/Date(1777890600000)/",
        "Freight": 20.0,
        "ShipCountry": "UK",
        "CustomerID": 1002,
    },
    3: {
        "OrderID": 3,
        "OrderDate": "2026-03-15T09:15:30+05:30",
        "Freight": 30,
        "ShipCountry": _LONG_TEXT,
        "CustomerID": 1003,
    },
    4: {
        "OrderID": 4,
        "OrderDate": "2026-01-20",
        "Freight": None,
        "ShipCountry": "",
        "CustomerID": True,
    },
    5: {
        "OrderID": 5,
        "OrderDate": None,
        "Freight": {"amount": 42, "currency": "EUR"},
        "ShipCountry": "Germany",
        "CustomerID": 1005,
    },
    6: {
        "OrderID": 6,
        "OrderDate": "1900-01-01T00:00:00Z",
        "Freight": 10,
        "ShipCountry": "Spain",
        "CustomerID": 1006,
    },
}
_SOURCE_ROWS = [_ROW_BY_ID[order_id] for order_id in (3, 1, 4, 2, 5, 6)]

_CELL_BY_ID = {
    1: [1, "2026-05-04", "12.50", "USA", 1001],
    2: [2, "2026-05-04 10:30", 20.0, "UK", 1002],
    3: [3, "2026-03-15 09:15", 30, _TRUNCATED_TEXT, 1003],
    4: [4, "2026-01-20", None, "", True],
    5: [5, None, '{"amount": 42, "currency": "EUR"}', "Germany", 1005],
    6: [6, "1900-01-01T00:00:00Z", 10, "Spain", 1006],
}

_PERIOD = {"from": "2026-03-15", "to": "2026-05-14"}
_PERIOD_INFO = {"field": "OrderDate", "from": "2026-03-15", "to": "2026-05-14"}

_BATCH_ONE_AT = "2026-06-01T10:00:00+00:00"
_BATCH_TWO_AT = "2026-06-02T10:00:00+00:00"


def _data_window(client, headers, item_id, **params):
    return client.get(
        f"/api/dashboard-items/{item_id}/data", headers=headers, params=params
    )


def _enable_six(monkeypatch):
    _enable_data(monkeypatch, json.dumps({"value": _SOURCE_ROWS}).encode())


def _expected(item, rows, sample_size, **extra):
    body = {
        "item_id": item["id"],
        "title": item.get("title"),
        "item_type": "table",
        "aggregation": "none",
        "dimension": None,
        "measure": None,
        "sample_size": sample_size,
        "series": [],
        "buckets_total": 0,
        "truncated": sample_size > len(rows),
        "grid_col_span": item.get("grid_col_span"),
        "grid_row_span": item.get("grid_row_span"),
        "columns": _COLUMNS,
        "rows": rows,
        "withheld_columns": [],
        "sorted_by": "OrderDate",
    }
    body.update(extra)
    return body


def _flag_id(ds, field_name):
    with get_cursor() as cur:
        cur.execute(
            "SELECT id FROM pii_flags WHERE dataset_id = %s "
            "AND discovered_field_id = %s AND status IN ('flagged', 'confirmed') "
            "ORDER BY created_at LIMIT 1",
            (ds, _field_id(ds, field_name)),
        )
        row = cur.fetchone()
        return row["id"] if row else None


def _flag_status(flag_id):
    with get_cursor() as cur:
        cur.execute("SELECT status FROM pii_flags WHERE id = %s", (flag_id,))
        return cur.fetchone()["status"]


def _insert_flag(ds, field_name):
    flag_id = uuid.uuid4().hex
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO pii_flags (id, name, dataset_id, discovered_field_id, category, "
            "status, detection_tier) "
            "VALUES (%s, 'flag', %s, %s, 'other', 'flagged', 'schema')",
            (flag_id, ds, _field_id(ds, field_name)),
        )
    return flag_id


def _clear_flags(ds):
    with get_cursor() as cur:
        cur.execute("DELETE FROM pii_flags WHERE dataset_id = %s", (ds,))


def _clear_landed(ds):
    with get_cursor() as cur:
        cur.execute("DELETE FROM ingested_payloads WHERE dataset_id = %s", (ds,))


def _clear_suppression(ds):
    with get_cursor() as cur:
        cur.execute("DELETE FROM suppression_entries WHERE dataset_id = %s", (ds,))


def _load_batch(ds, rows, ingested_at):
    keys = [_business_key_of(ds, row) for row in rows]
    with get_cursor() as cur:
        upsert_payloads(
            cur,
            ds,
            [{"business_key": key, "payload": row} for key, row in zip(keys, rows)],
        )
        for key in keys:
            cur.execute(
                "UPDATE ingested_payloads SET ingested_at = %s "
                "WHERE dataset_id = %s AND business_key = %s",
                (ingested_at, ds, key),
            )


def test_issue1213_freeform(client, admin_headers, user_headers, monkeypatch):
    monkeypatch.setenv("AIDW_SUPPRESSION_PEPPER", PEPPER)
    sid = _discover(client, admin_headers, monkeypatch)
    item = _accept(client, admin_headers, sid, "Orders details")
    ds = _dataset_id(sid)
    _enable_six(monkeypatch)

    # Discovery flagged the key: a non-admin cannot dismiss it, and the
    # table leaves the key out until an admin dismisses the flag.
    key_flag = _flag_id(ds, "OrderID")
    assert key_flag is not None
    assert (
        client.post(
            f"/api/pii-flags/{key_flag}/dismiss", headers=user_headers
        ).status_code
        == 403
    )
    assert _flag_status(key_flag) == "flagged"
    body = _data(client, admin_headers, item["id"]).json()
    assert body["columns"] == _COLUMNS[1:]
    assert body["withheld_columns"] == ["OrderID"]
    assert body["rows"] == [
        cell[1:] for cell in [_CELL_BY_ID[i] for i in (1, 2, 3, 4, 5, 6)]
    ]
    assert body["sample_size"] == 6

    dismissed = client.post(f"/api/pii-flags/{key_flag}/dismiss", headers=admin_headers)
    assert dismissed.status_code == 200, dismissed.text
    assert _flag_status(key_flag) == "dismissed"

    # The live sample: exact envelope, rows latest-first by date, the two
    # orders of one day in source order, undated rows last.
    response = _data(client, admin_headers, item["id"])
    assert response.status_code == 200, response.text
    assert response.json() == _expected(
        item, [_CELL_BY_ID[i] for i in (1, 2, 3, 4, 5, 6)], 6
    )

    # The same under a two-month window, with its period and a null comparison.
    response = _data_window(
        client, admin_headers, item["id"], **_PERIOD, compare="previous"
    )
    assert response.status_code == 200, response.text
    assert response.json() == _expected(
        item,
        [_CELL_BY_ID[i] for i in (1, 2, 3)],
        3,
        period=_PERIOD_INFO,
        comparison=None,
    )

    # A NaN cell answers as exactly the text "NaN".
    nan_row = {
        "OrderID": 7,
        "OrderDate": "2026-05-04",
        "Freight": float("nan"),
        "ShipCountry": "USA",
        "CustomerID": 1007,
    }
    _enable_data(monkeypatch, json.dumps({"value": [nan_row]}).encode())
    body = _data(client, admin_headers, item["id"]).json()
    assert body["rows"] == [[7, "2026-05-04", "NaN", "USA", 1007]]
    assert body["sample_size"] == 1
    _enable_six(monkeypatch)

    # An offset whose minutes run past 59 names no date, colon or compact:
    # the row sorts with the undated rows and its date cell stays as written,
    # while the last valid offset still names its date.
    assert time_grain.named_date("2026-05-04T10:00:00+05:60") is None
    assert time_grain.named_date("2026-05-04T10:00:00+0599") is None
    assert time_grain.named_date("2026-05-04T10:00:00+23:60") is None
    assert time_grain.named_moment("2026-05-04T10:00:00-02:99") is None
    assert time_grain.named_date("2026-05-04T10:00:00+23:59") == date(2026, 5, 4)
    assert time_grain.named_moment("2026-05-04T10:00:00+05:59") == "2026-05-04 10:00"
    bad_offset_rows = [
        {**_ROW_BY_ID[3], "OrderDate": "2026-05-05T10:00:00+05:99"},
        _ROW_BY_ID[1],
    ]
    _enable_data(monkeypatch, json.dumps({"value": bad_offset_rows}).encode())
    body = _data(client, admin_headers, item["id"]).json()
    assert body["rows"] == [
        _CELL_BY_ID[1],
        [3, "2026-05-05T10:00:00+05:99", 30, _TRUNCATED_TEXT, 1003],
    ]
    _enable_six(monkeypatch)

    # Landed rows in two batches, each batch's ingested_at set explicitly:
    # of the two orders of 2026-05-04, the one loaded last comes first.
    _load_batch(ds, [_ROW_BY_ID[1], _ROW_BY_ID[3], _ROW_BY_ID[4]], _BATCH_ONE_AT)
    _load_batch(ds, [_ROW_BY_ID[2], _ROW_BY_ID[5], _ROW_BY_ID[6]], _BATCH_TWO_AT)
    response = _data(client, admin_headers, item["id"])
    assert response.status_code == 200, response.text
    assert response.json() == _expected(
        item,
        [_CELL_BY_ID[i] for i in (2, 1, 3, 4, 5, 6)],
        6,
        total_rows=6,
        refreshed_at=_BATCH_TWO_AT,
        source="landed",
        last_load=None,
    )

    # The same under the window: refreshed_at still covers out-of-window rows.
    response = _data_window(
        client, admin_headers, item["id"], **_PERIOD, compare="previous"
    )
    assert response.status_code == 200, response.text
    assert response.json() == _expected(
        item,
        [_CELL_BY_ID[i] for i in (2, 1, 3)],
        3,
        period=_PERIOD_INFO,
        comparison=None,
        total_rows=3,
        refreshed_at=_BATCH_TWO_AT,
        source="landed",
        last_load=None,
    )

    # An erased order is in neither the rows nor the total, landed first...
    _suppress(ds, _business_key_of(ds, _ROW_BY_ID[3]))
    body = _data(client, admin_headers, item["id"]).json()
    assert body["source"] == "landed"
    assert body["rows"] == [_CELL_BY_ID[i] for i in (2, 1, 4, 5, 6)]
    assert body["sample_size"] == 5 and body["total_rows"] == 5
    # ...and on the live-sample path too.
    _clear_landed(ds)
    _enable_six(monkeypatch)
    body = _data(client, admin_headers, item["id"]).json()
    assert "source" not in body
    assert body["rows"] == [_CELL_BY_ID[i] for i in (1, 2, 4, 5, 6)]
    assert body["sample_size"] == 5
    _clear_suppression(ds)

    # A flag on ShipCountry leaves that column out and named; the rest stay.
    _insert_flag(ds, "ShipCountry")
    body = _data(client, admin_headers, item["id"]).json()
    assert body["columns"] == [_COLUMNS[i] for i in (0, 1, 2, 4)]
    assert body["withheld_columns"] == ["ShipCountry"]
    assert body["rows"] == [
        [cell[0], cell[1], cell[2], cell[4]]
        for cell in [_CELL_BY_ID[i] for i in (1, 2, 3, 4, 5, 6)]
    ]
    assert body["sample_size"] == 6 and body["sorted_by"] == "OrderDate"
    _clear_flags(ds)

    # A flag committed while the live sample is being fetched leaves its
    # column out, as the flags are re-read after the fetch.
    six_json = json.dumps({"value": _SOURCE_ROWS}).encode()

    def _fetch_with_flag(url):
        _insert_flag(ds, "ShipCountry")
        return six_json

    monkeypatch.setattr("app.dashboard.data_service._fetch_rows", _fetch_with_flag)
    body = _data(client, admin_headers, item["id"]).json()
    assert body["columns"] == [_COLUMNS[i] for i in (0, 1, 2, 4)]
    assert body["withheld_columns"] == ["ShipCountry"]
    assert body["rows"] == [
        [cell[0], cell[1], cell[2], cell[4]]
        for cell in [_CELL_BY_ID[i] for i in (1, 2, 3, 4, 5, 6)]
    ]
    _enable_six(monkeypatch)
    _clear_flags(ds)

    # Turned into a bar, the same tile is refused as not chartable.
    changed = client.put(
        f"/api/dashboard-items/{item['id']}",
        json={"item_type": "bar"},
        headers=admin_headers,
    )
    assert changed.status_code == 200, changed.text
    response = _data(client, admin_headers, item["id"])
    assert response.status_code == 422
    assert "aggregation 'none' is not chartable" in response.json()["detail"]
    restored = client.put(
        f"/api/dashboard-items/{item['id']}",
        json={"item_type": "table"},
        headers=admin_headers,
    )
    assert restored.status_code == 200, restored.text

    # With 58 orders, the 50 newest are listed, truncated, total 58.
    many = []
    first_day = date(2026, 1, 1)
    for offset in range(58):
        order_id = 1000 + offset
        many.append(
            {
                "OrderID": order_id,
                "OrderDate": (first_day + timedelta(days=offset)).isoformat(),
                "Freight": order_id,
                "ShipCountry": "USA",
                "CustomerID": order_id,
            }
        )
    _enable_data(monkeypatch, json.dumps({"value": many}).encode())
    body = _data(client, admin_headers, item["id"]).json()
    assert body["sample_size"] == 58
    assert body["truncated"] is True and len(body["rows"]) == 50
    assert [row[0] for row in body["rows"]] == list(range(1057, 1007, -1))
    assert body["rows"][0] == [1057, "2026-02-27", 1057, "USA", 1057]
    _enable_six(monkeypatch)

    # With a flag on OrderDate too, there is no date field: rows keep their
    # load order, sorted_by is null, and a requested window answers null.
    _insert_flag(ds, "ShipCountry")
    _insert_flag(ds, "OrderDate")
    body = _data_window(
        client, admin_headers, item["id"], **_PERIOD, compare="previous"
    ).json()
    assert body["columns"] == [_COLUMNS[i] for i in (0, 2, 4)]
    assert body["withheld_columns"] == ["OrderDate", "ShipCountry"]
    assert body["sorted_by"] is None
    assert body["period"] is None and body["comparison"] is None
    assert body["sample_size"] == 6
    assert body["rows"] == [
        [cell[0], cell[2], cell[4]]
        for cell in [_CELL_BY_ID[i] for i in (3, 1, 4, 2, 5, 6)]
    ]
    _clear_flags(ds)

    # A flag on every column refuses the item and names all five.
    for field_name in (
        "OrderID",
        "OrderDate",
        "Freight",
        "ShipCountry",
        "CustomerID",
    ):
        _insert_flag(ds, field_name)
    response = _data(client, admin_headers, item["id"])
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert detail.startswith("withheld: field(s)")
    for field_name in (
        "OrderID",
        "OrderDate",
        "Freight",
        "ShipCountry",
        "CustomerID",
    ):
        assert field_name in detail
    _clear_flags(ds)

    # A signed-in non-admin may read the table but not change it, and a
    # request with no token is refused as unauthenticated.
    assert _data(client, user_headers, item["id"]).status_code == 200
    flag_id = _insert_flag(ds, "Freight")
    assert (
        client.post(
            f"/api/pii-flags/{flag_id}/dismiss", headers=user_headers
        ).status_code
        == 403
    )
    assert _flag_status(flag_id) == "flagged"
    assert (
        client.post(
            f"/api/pii-flags/{flag_id}/dismiss", headers=admin_headers
        ).status_code
        == 200
    )
    assert (
        client.put(
            f"/api/dashboard-items/{item['id']}",
            json={"item_type": "bar"},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.post(
            f"/api/suggestions/{item['source_suggestion_id']}/accept",
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.get(f"/api/dashboard-items/{item['id']}", headers=user_headers).json()[
            "item_type"
        ]
        == "table"
    )
    assert client.get(f"/api/dashboard-items/{item['id']}/data").status_code == 401

    # The landed dating agrees: an offset with minutes past 59 names no
    # date there either, so its row comes after the dated one even though
    # it was loaded last.
    _load_batch(ds, [_ROW_BY_ID[1]], _BATCH_ONE_AT)
    _load_batch(
        ds,
        [{**_ROW_BY_ID[3], "OrderDate": "2026-05-05T10:00:00+05:99"}],
        _BATCH_TWO_AT,
    )
    body = _data(client, admin_headers, item["id"]).json()
    assert body["source"] == "landed" and body["sorted_by"] == "OrderDate"
    assert body["rows"] == [
        _CELL_BY_ID[1],
        [3, "2026-05-05T10:00:00+05:99", 30, _TRUNCATED_TEXT, 1003],
    ]
    assert body["sample_size"] == 2 and body["total_rows"] == 2
    assert body["refreshed_at"] == _BATCH_TWO_AT
    _clear_landed(ds)
