"""Proving test for Issue #1053 — a temporal chart's axis is a calendar axis.

Landed rows name their dates in whatever shape their source wrote (ISO text, an ISO
date-time whose offset is not the day the chart means, the OData V2 ``/Date(ms)/`` form, or
nothing at all).  The series answers with one point per calendar period from the first date
to the last — grain chosen so the points fit, empty periods drawn at 0, rows that name no
date counted but never charted — while an item over a category keeps its biggest-first
buckets.
"""

import uuid
from datetime import date, datetime, timedelta, timezone

from app.db.connection import get_cursor
from app.governance.hashing import subject_key_hash
from app.ingest.landing import aggregate_time_series, upsert_payloads
from tests.test_dashboard_item_data import _accept, _data, _dataset_id, _discover

_PEPPER = "time-axis-proof-pepper"


def _no_fetch(url):
    raise AssertionError("landed rows answered, so no egress was due")


def _v2(year: int, month: int, day: int) -> str:
    """The OData V2 wire form of that UTC day at midnight."""
    midnight = datetime(year, month, day, tzinfo=timezone.utc)
    return f"/Date({int(midnight.timestamp() * 1000)})/"


def _order(key: str, order_date: object, freight: object) -> dict:
    return {
        "business_key": key,
        "payload": {"OrderID": key, "OrderDate": order_date, "Freight": freight},
    }


def _land(ds: str, rows: list[dict]) -> None:
    """Replace this dataset's landed rows, so each case below stands on its own."""
    with get_cursor() as cur:
        cur.execute("DELETE FROM ingested_payloads WHERE dataset_id = %s", (ds,))
        upsert_payloads(cur, ds, rows)


def test_issue1053_freeform(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.api.dashboard_items.ENABLE_INAPI_EGRESS", False)
    monkeypatch.setattr("app.dashboard.data_service._fetch_rows", _no_fetch)

    sid = _discover(client, admin_headers, monkeypatch)
    ds = _dataset_id(sid)
    line = _accept(client, admin_headers, sid, "Freight over OrderDate")

    def _axis() -> dict:
        response = _data(client, admin_headers, line["id"])
        assert response.status_code == 200, response.text
        return response.json()

    # ------------------------------------------------------------------ days
    # Landed out of order, the 2nd as an offset date-time and the 5th as V2 ticks:
    # the 2nd keeps the day its own text names, the 5th keeps its UTC day.
    _land(
        ds,
        [
            _order("k4", "2026-11-04", 5),
            _order("k1", "2026-11-01", 10),
            _order("k3", "2026-11-02T23:30:00-05:00", 20),
            _order("k5", "2026-11-04", 7),
            _order("k2", _v2(2026, 11, 5), 40),
        ],
    )
    body = _axis()
    assert body["source"] == "landed" and body["aggregation"] == "sum"
    assert body["grain"] == "day"
    assert body["undated_rows"] == 0
    assert body["total_rows"] == 5 and body["buckets_total"] == 5
    assert body["truncated"] is False
    assert [(p["label"], p["value"]) for p in body["series"]] == [
        ("2026-11-01", 10),
        ("2026-11-02", 20),
        ("2026-11-03", 0),  # no row that day: the axis still draws it
        ("2026-11-04", 12),
        ("2026-11-05", 40),
    ]

    # ------------------------------------------------------- rows without a date
    _land(
        ds,
        [
            _order("u1", None, 1),
            _order("u2", "", 1),
            _order("u3", "soon", 1),
            _order("u4", "0001-01-01", 1),
            _order("u5", "1900-01-01", 1),
            _order("u6", "9999-12-31", 1),
            _order("d1", "2026-11-01", 10),
            _order("d2", "2026-11-02", 20),
        ],
    )
    body = _axis()
    assert body["grain"] == "day"
    assert [(p["label"], p["value"]) for p in body["series"]] == [
        ("2026-11-01", 10),
        ("2026-11-02", 20),
    ]
    assert body["undated_rows"] == 6
    assert body["total_rows"] == 8  # the undated rows are counted, just in no point

    # A value is a date or it is nothing at all: text run onto the V2 form, or a time or
    # offset that is not one, joins no point — while the shapes a source really writes,
    # offset date-time and all, still name the day they print.
    _land(
        ds,
        [
            _order("x1", "/Date(1764460800000)/ Nov-2025", 1),
            _order("x2", "Date(1764460800000)/", 1),
            _order("x3", "2026-11-04T99:99:99", 1),
            _order("x4", "2026-11-04T08:30:00+99:99", 1),
            _order("x5", "2026-11-05T08:30", 1),
            _order("x6", "2026-11-05 20:15:00.5Z", 1),
        ],
    )
    body = _axis()
    assert body["grain"] == "day"
    assert [(p["label"], p["value"]) for p in body["series"]] == [("2026-11-05", 2)]
    assert body["undated_rows"] == 4 and body["total_rows"] == 6

    # With no dated row at all there is no axis to draw.
    _land(ds, [_order("u1", None, 1), _order("u5", "1900-01-01", 1)])
    body = _axis()
    assert body["grain"] is None
    assert body["series"] == [] and body["buckets_total"] == 0
    assert body["undated_rows"] == 2 and body["total_rows"] == 2

    # ---------------------------------------------------------------- the grain
    _land(
        ds,
        [
            _order(f"s{n}", (date(2026, 1, 1) + timedelta(days=n)).isoformat(), 1)
            for n in range(31)
        ],
    )
    body = _axis()
    assert body["grain"] == "day"
    assert [(p["label"], p["value"]) for p in body["series"][:2]] == [
        ("2026-01-01", 1),
        ("2026-01-02", 1),
    ]
    assert body["series"][-1]["label"] == "2026-01-31"
    assert body["buckets_total"] == 31

    # One day more and the axis is weeks: one point per Monday-start week, each holding
    # its own days' sum (2026-01-01 is a Thursday, so the first week holds four days).
    _land(
        ds,
        [
            _order(f"s{n}", (date(2026, 1, 1) + timedelta(days=n)).isoformat(), 1)
            for n in range(32)
        ],
    )
    body = _axis()
    assert body["grain"] == "week"
    assert [(p["label"], p["value"]) for p in body["series"]] == [
        ("2025-12-29", 4),
        ("2026-01-05", 7),
        ("2026-01-12", 7),
        ("2026-01-19", 7),
        ("2026-01-26", 7),
    ]

    _land(ds, [_order("m1", "2025-12-15", 100), _order("m2", "2026-12-15", 200)])
    body = _axis()
    assert body["grain"] == "month"
    assert body["series"][0] == {"label": "2025-12", "value": 100}
    assert body["series"][-1] == {"label": "2026-12", "value": 200}
    assert [p["value"] for p in body["series"]] == [100] + [0] * 11 + [200]

    _land(ds, [_order("q1", "2022-01-15", 1), _order("q2", "2026-12-15", 1)])
    body = _axis()
    assert body["grain"] == "quarter"
    assert body["buckets_total"] == 20 and len(body["series"]) == 20
    assert body["series"][0]["label"] == "2022-Q1"
    assert body["series"][-1]["label"] == "2026-Q4"

    _land(ds, [_order("y1", "1950-06-15", 1), _order("y2", "2026-06-15", 1)])
    body = _axis()
    assert body["grain"] == "year"
    assert body["buckets_total"] == 77 and len(body["series"]) == 77
    assert body["series"][0]["label"] == "1950"
    assert body["series"][-1]["label"] == "2026"

    # ------------------------------------------------------ an average and a count
    # January anchors the far end of the axis, so the grain is the month.
    _land(
        ds,
        [
            _order("b1", "2026-01-05", 4),
            _order("b2", "2026-03-02", 10),
            _order("b3", "2026-03-15", 20),
            _order("b4", "2026-03-28", 60),
            _order("b5", "2026-12-05", None),  # a row with no number at all
        ],
    )
    with get_cursor() as cur:
        averaged = aggregate_time_series(
            cur,
            ds,
            "OrderDate",
            "avg",
            measure="Freight",
        )
    assert averaged["grain"] == "month"
    assert averaged["buckets_total"] == len(averaged["series"]) == 12
    assert averaged["total_rows"] == 5 and averaged["undated_rows"] == 0
    by_month = {point[0]: point[1] for point in averaged["series"]}
    assert by_month["2026-03"] == 30  # (10 + 20 + 60) / 3
    assert by_month["2026-01"] == 4
    assert by_month["2026-12"] is None  # no number this month: no average
    assert by_month["2026-07"] is None  # nor in a month without a row

    with get_cursor() as cur:
        counted = aggregate_time_series(cur, ds, "OrderDate", "count")
    assert counted["grain"] == "month"
    months = {point[0]: point[1] for point in counted["series"]}
    assert months["2026-03"] == 3
    assert months["2026-12"] == 1  # the row with no number is in the count
    assert months["2026-07"] == 0
    assert counted["total_rows"] == 5

    # --------------------------------------------------- a suppressed subject's row
    monkeypatch.setenv("AIDW_SUPPRESSION_PEPPER", _PEPPER)
    _land(
        ds,
        [
            _order("p1", "2026-05-01", 10),
            _order("p2", "2026-05-02", 20),
            _order("p3", "2026-05-08", 30),
        ],
    )
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO suppression_entries (id, name, key_hash, dataset_id, "
            "created_at, updated_at) VALUES (%s, 'erased', %s, %s, NOW(), NOW())",
            (uuid.uuid4().hex, subject_key_hash(ds, "p3"), ds),
        )
    body = _axis()
    assert body["total_rows"] == 2 and body["sample_size"] == 2
    assert body["undated_rows"] == 0
    # invisible in every figure, so the axis ends at the last date that is left
    assert [(p["label"], p["value"]) for p in body["series"]] == [
        ("2026-05-01", 10),
        ("2026-05-02", 20),
    ]

    # --------------------------------------------------- a chart over a category
    category = _accept(client, admin_headers, sid, "Orders by ShipCountry")
    countries = ["Germany"] * 3 + ["France"] * 2 + ["Brazil"]
    _land(
        ds,
        [
            {"business_key": f"c{i}", "payload": {"ShipCountry": country}}
            for i, country in enumerate(countries)
        ],
    )
    response = _data(client, admin_headers, category["id"])
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["source"] == "landed"
    assert [(p["label"], p["value"]) for p in body["series"]] == [
        ("Germany", 3),
        ("France", 2),
        ("Brazil", 1),
    ]
    assert "grain" not in body and "undated_rows" not in body
