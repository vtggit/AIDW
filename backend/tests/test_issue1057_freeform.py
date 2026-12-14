"""Proving test for Issue #1057 — the live sample charts the temporal axis through time_grain.

A line item over a dataset with no landed rows answers from the sampled live page:
the sampled rows fold through the same time_grain.points the landed path uses —
the same grain, periods, labels and figures from the sample's first date to its
last, gaps included — and the answer carries the grain plus the rows that name no
date. A measure value that is not a finite number (OData writes NaN, INF and -INF
as strings) skips the aggregate like a missing one. A chart over a category, and a
single figure, stay as they were and carry neither key.
"""

import json
from datetime import date, timedelta

from tests.test_dashboard_item_data import (
    _ROWS_JSON,
    _accept,
    _data,
    _discover,
    _enable_data,
)


def _page(rows: list[dict]) -> bytes:
    return json.dumps({"value": rows}).encode()


def _order(order_id: int, order_date: object, freight: object) -> dict:
    return {
        "OrderID": order_id,
        "OrderDate": order_date,
        "Freight": freight,
        "ShipCountry": "USA",
        "CustomerID": 100 + order_id,
    }


def test_issue1057_freeform(client, admin_headers, monkeypatch):
    sid = _discover(client, admin_headers, monkeypatch)
    line = _accept(client, admin_headers, sid, "Freight over OrderDate")
    bar = _accept(client, admin_headers, sid, "Orders by ShipCountry")

    def _body(item_id: str) -> dict:
        response = _data(client, admin_headers, item_id)
        assert response.status_code == 200, response.text
        return response.json()

    # ------------------------------------------------------------------ days
    # Six rows out of order: 1 November; the 2nd as an offset date-time with a
    # null freight; two times on the 4th; the 5th in the OData V2 form with its
    # freight as text; one row without a date. Five points in time order, gaps
    # included, the 2nd and the 3rd at 0.
    rows = [
        _order(2, "2026-11-02T23:30:00-05:00", None),
        _order(4, "2026-11-04T16:45:00Z", 7.5),
        _order(6, None, 5.0),
        _order(1, "2026-11-01", 25.0),
        _order(5, "/Date(1793871000000)/", "30"),  # 2026-11-05T09:30:00Z
        _order(3, "2026-11-04T08:15:00Z", 12.5),
    ]
    _enable_data(monkeypatch, _page(rows))
    body = _body(line["id"])
    assert body["grain"] == "day"
    assert body["series"] == [
        {"label": "2026-11-01", "value": 25.0},
        {"label": "2026-11-02", "value": 0.0},
        {"label": "2026-11-03", "value": 0.0},
        {"label": "2026-11-04", "value": 20.0},
        {"label": "2026-11-05", "value": 30.0},
    ]
    assert body["undated_rows"] == 1
    assert body["sample_size"] == 6
    assert body["buckets_total"] == 5 and body["truncated"] is False
    assert "source" not in body

    # --------------------------------------------------- sixty days in a row
    # One row each for sixty consecutive days, freight 1.0: the axis walks weeks,
    # nine of them labelled with their Monday, holding all sixty rows.
    start = date(2026, 1, 5)  # a Monday
    _enable_data(
        monkeypatch,
        _page(
            [_order(i, (start + timedelta(days=i)).isoformat(), 1.0) for i in range(60)]
        ),
    )
    body = _body(line["id"])
    assert body["grain"] == "week"
    assert [p["label"] for p in body["series"]] == [
        (start + timedelta(days=7 * week)).isoformat() for week in range(9)
    ]
    assert sum(p["value"] for p in body["series"]) == 60  # every row held
    assert body["undated_rows"] == 0
    assert body["sample_size"] == 60
    assert body["buckets_total"] == 9 and body["truncated"] is False

    # -------------------------------------------------------- no date at all
    # Every row names no date: no point, no grain, and the undated count is the
    # whole sample.
    _enable_data(monkeypatch, _page([_order(i, None, float(i + 1)) for i in range(3)]))
    body = _body(line["id"])
    assert body["series"] == []
    assert body["grain"] is None
    assert body["undated_rows"] == 3
    assert body["sample_size"] == 3 and body["buckets_total"] == 0

    # ------------------------------------------- IEEE specials on one day
    # OData writes NaN, INF and -INF as strings; each skips the sum, and the one
    # finite value answers the day.
    _enable_data(
        monkeypatch,
        _page(
            [
                _order(1, "2026-06-10", "NaN"),
                _order(2, "2026-06-10", "INF"),
                _order(3, "2026-06-10", "-INF"),
                _order(4, "2026-06-10", 4.5),
            ]
        ),
    )
    body = _body(line["id"])
    assert body["grain"] == "day"
    assert body["series"] == [{"label": "2026-06-10", "value": 4.5}]
    assert body["undated_rows"] == 0 and body["sample_size"] == 4

    # ----------------------------------------------- a chart over a category
    # Biggest first, as before — and no axis keys: they belong to a time axis only.
    _enable_data(monkeypatch, _ROWS_JSON)
    body = _body(bar["id"])
    assert body["series"] == [
        {"label": "USA", "value": 4},
        {"label": "France", "value": 3},
        {"label": "UK", "value": 3},
    ]
    assert "grain" not in body and "undated_rows" not in body
