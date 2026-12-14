"""Proving test for Issue #1096 — a requested window filters a chart's rows and axis.

Four items on one Orders dataset (a count KPI, a sum KPI, a category sum, and a temporal
line) are seeded with eight landed rows spanning ISO dates, an offset date-time, the OData
V2 /Date(ms)/ form, and the no-date shapes (None, a 0001-01-01 placeholder, a non-date).
A window bounds the chart to the rows whose date field names a date inside it — both ends
inclusive, ISO and V2 alike — and the temporal axis spans the window's ends; a row outside
the window still sets refreshed_at.  The live sample path filters the same way, and an
active PII flag on the only date field disables the filter.
"""

import json
import uuid

from tests.test_dashboard_item_data import (
    _accept,
    _dataset_id,
    _discover,
    _enable_data,
    _field_id,
)

# Eight orders: A on the first day of the closed window, C on its last day (the OData V2
# form), B an offset date-time in between; D and E dated outside it; F, G, H the no-date
# shapes.  E carries the newest ingested_at, so refreshed_at points at a row outside the
# closed window.
_ROWS = [
    {
        "OrderID": 1,
        "OrderDate": "2026-03-01",
        "Freight": 10.0,
        "ShipCountry": "USA",
        "CustomerID": 101,
    },
    {
        "OrderID": 2,
        "OrderDate": "2026-03-20T14:30:00+02:00",
        "Freight": 20.0,
        "ShipCountry": "UK",
        "CustomerID": 102,
    },
    {
        "OrderID": 3,
        "OrderDate": "/Date(1774958400000)/",
        "Freight": 30.0,
        "ShipCountry": "France",
        "CustomerID": 103,
    },
    {
        "OrderID": 4,
        "OrderDate": "2026-02-10",
        "Freight": 40.0,
        "ShipCountry": "USA",
        "CustomerID": 104,
    },
    {
        "OrderID": 5,
        "OrderDate": "2026-04-02",
        "Freight": 50.0,
        "ShipCountry": "UK",
        "CustomerID": 105,
    },
    {
        "OrderID": 6,
        "OrderDate": None,
        "Freight": 60.0,
        "ShipCountry": "France",
        "CustomerID": 106,
    },
    {
        "OrderID": 7,
        "OrderDate": "0001-01-01T00:00:00",
        "Freight": 70.0,
        "ShipCountry": "USA",
        "CustomerID": 107,
    },
    {
        "OrderID": 8,
        "OrderDate": "soon",
        "Freight": 80.0,
        "ShipCountry": "UK",
        "CustomerID": 108,
    },
]
_ROWS_JSON = json.dumps({"value": _ROWS}).encode()

_INGESTED = {
    1: "2026-03-01T00:00:00+00:00",
    2: "2026-03-20T00:00:00+00:00",
    3: "2026-03-31T00:00:00+00:00",
    4: "2026-02-10T00:00:00+00:00",
    5: "2026-04-02T00:00:00+00:00",  # newest: outside the closed window
    6: "2026-03-05T00:00:00+00:00",
    7: "2026-03-06T00:00:00+00:00",
    8: "2026-03-07T00:00:00+00:00",
}
NEWEST_REFRESHED = "2026-04-02T00:00:00+00:00"
CLOSED_PERIOD = {"field": "OrderDate", "from": "2026-03-01", "to": "2026-03-31"}


def _seed_landed(ds: str) -> None:
    from psycopg2.extras import Json

    from app.db.connection import get_cursor

    with get_cursor() as cur:
        for row in _ROWS:
            cur.execute(
                "INSERT INTO ingested_payloads (id, name, dataset_id, business_key, "
                "payload, ingested_at, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, %s, NOW(), NOW())",
                (
                    uuid.uuid4().hex,
                    f"order-{row['OrderID']}",
                    ds,
                    str(row["OrderID"]),
                    Json(row),
                    _INGESTED[row["OrderID"]],
                ),
            )


def _delete_landed(ds: str) -> None:
    from app.db.connection import get_cursor

    with get_cursor() as cur:
        cur.execute("DELETE FROM ingested_payloads WHERE dataset_id = %s", (ds,))


def _get(client, headers, item_id, **params):
    return client.get(
        f"/api/dashboard-items/{item_id}/data", headers=headers, params=params
    )


def test_issue1096_freeform(client, admin_headers, monkeypatch):
    sid = _discover(client, admin_headers, monkeypatch)
    ds = _dataset_id(sid)
    total_orders = _accept(client, admin_headers, sid, "Total Orders")
    total_freight = _accept(client, admin_headers, sid, "Total Freight")
    freight_by_country = _accept(client, admin_headers, sid, "Freight by ShipCountry")
    freight_over_date = _accept(client, admin_headers, sid, "Freight over OrderDate")

    _seed_landed(ds)

    def _body(item_id, **params):
        response = _get(client, admin_headers, item_id, **params)
        assert response.status_code == 200, response.text
        return response.json()

    # ---------------------------------------------------------------- closed window
    # Every item counts the same three rows — A on the first day, C on the last, B an
    # offset date-time — and refreshed_at still marks the newest row, E, outside it.
    for item in (total_orders, total_freight, freight_by_country, freight_over_date):
        body = _body(item["id"], **{"from": "2026-03-01", "to": "2026-03-31"})
        assert body["total_rows"] == 3
        assert body["sample_size"] == 3
        assert body["period"] == CLOSED_PERIOD
        assert body["refreshed_at"] == NEWEST_REFRESHED

    assert _body(total_orders["id"], **{"from": "2026-03-01", "to": "2026-03-31"})[
        "series"
    ] == [{"label": "Total Orders", "value": 3}]
    assert _body(total_freight["id"], **{"from": "2026-03-01", "to": "2026-03-31"})[
        "series"
    ] == [{"label": "Total Freight", "value": 60.0}]
    assert _body(
        freight_by_country["id"], **{"from": "2026-03-01", "to": "2026-03-31"}
    )["series"] == [
        {"label": "France", "value": 30.0},
        {"label": "UK", "value": 20.0},
        {"label": "USA", "value": 10.0},
    ]
    temporal = _body(
        freight_over_date["id"], **{"from": "2026-03-01", "to": "2026-03-31"}
    )
    assert temporal["grain"] == "day"
    assert (
        len(temporal["series"]) == 31
    )  # the whole window, first and last day included
    assert temporal["series"][0] == {"label": "2026-03-01", "value": 10.0}
    assert temporal["series"][-1] == {"label": "2026-03-31", "value": 30.0}

    # ---------------------------------------------------------- temporal axis span
    # The axis walks the whole window: the leading and trailing days hold no row and
    # draw 0; the three rows fall inside.
    span = _body(freight_over_date["id"], **{"from": "2026-03-10", "to": "2026-04-05"})
    assert span["grain"] == "day"
    assert span["undated_rows"] == 0
    assert span["total_rows"] == 3
    assert span["period"] == {
        "field": "OrderDate",
        "from": "2026-03-10",
        "to": "2026-04-05",
    }
    assert len(span["series"]) == 27
    assert span["series"][0] == {"label": "2026-03-10", "value": 0.0}
    assert span["series"][-1] == {"label": "2026-04-05", "value": 0.0}
    assert span["series"][10] == {"label": "2026-03-20", "value": 20.0}
    assert span["series"][21] == {"label": "2026-03-31", "value": 30.0}
    assert span["series"][23] == {"label": "2026-04-02", "value": 50.0}

    # ------------------------------------------------------------------- open ends
    # Each open end spans to the calendar's edge; the omitted end is reported as None.
    open_last = _body(total_orders["id"], **{"from": "2026-03-31"})
    assert open_last["total_rows"] == 2  # C (03-31) and E (04-02)
    assert open_last["period"] == {
        "field": "OrderDate",
        "from": "2026-03-31",
        "to": None,
    }
    open_first = _body(total_orders["id"], **{"to": "2026-03-01"})
    assert open_first["total_rows"] == 2  # A (03-01) and D (02-10)
    assert open_first["period"] == {
        "field": "OrderDate",
        "from": None,
        "to": "2026-03-01",
    }

    # --------------------------------------------------------------- empty window
    # A window holding no row: the figure is 0, the category chart is empty.
    empty_freight = _body(
        total_freight["id"], **{"from": "2025-01-01", "to": "2025-01-31"}
    )
    assert empty_freight["series"] == [{"label": "Total Freight", "value": 0.0}]
    assert empty_freight["total_rows"] == 0
    empty_country = _body(
        freight_by_country["id"], **{"from": "2025-01-01", "to": "2025-01-31"}
    )
    assert empty_country["series"] == []
    assert empty_country["total_rows"] == 0

    # ------------------------------------------------------------------ no window
    # No from/to: prior behaviour, all eight rows, and no period key.
    all_rows = _body(total_orders["id"])
    assert all_rows["series"] == [{"label": "Total Orders", "value": 8}]
    assert all_rows["total_rows"] == 8
    assert "period" not in all_rows

    # ------------------------------------------------------------- invalid windows
    response = _get(
        client,
        admin_headers,
        total_orders["id"],
        **{"from": "2026-03-31", "to": "2026-03-01"},
    )
    assert response.status_code == 422
    assert response.json()["detail"] == "'from' must not be after 'to'"
    for bad in ({"from": "March"}, {"to": "9999-12-31"}, {"from": "0001-01-01"}):
        assert _get(client, admin_headers, total_orders["id"], **bad).status_code == 422

    # ---------------------------------------------- PII flag on the only date field
    # An active flag on OrderDate disqualifies it as the period field, so the window
    # filters nothing: all eight rows count and period is None.
    from app.db.connection import get_cursor

    order_date_fid = _field_id(ds, "OrderDate")
    flag_id = uuid.uuid4().hex
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO pii_flags (id, name, dataset_id, discovered_field_id, "
            "status, detection_tier) VALUES (%s, %s, %s, %s, %s, %s)",
            (flag_id, "pii", ds, order_date_fid, "flagged", "schema"),
        )
    pii_body = _body(total_orders["id"], **{"from": "2026-03-01", "to": "2026-03-31"})
    assert pii_body["total_rows"] == 8
    assert pii_body["period"] is None
    with get_cursor() as cur:
        cur.execute("DELETE FROM pii_flags WHERE id = %s", (flag_id,))

    # ----------------------------------------------------------- live sample path
    # With the landed rows gone, the sampled page is filtered the same way: the closed
    # window keeps three rows and the temporal axis still spans the window's ends.
    _delete_landed(ds)
    _enable_data(monkeypatch, _ROWS_JSON)
    live_closed = _body(
        freight_over_date["id"], **{"from": "2026-03-01", "to": "2026-03-31"}
    )
    assert live_closed["sample_size"] == 3
    assert live_closed["period"] == CLOSED_PERIOD
    assert live_closed["grain"] == "day"
    assert len(live_closed["series"]) == 31
    assert live_closed["series"][0] == {"label": "2026-03-01", "value": 10.0}
    live_span = _body(
        freight_over_date["id"], **{"from": "2026-03-10", "to": "2026-04-05"}
    )
    assert live_span["sample_size"] == 3
    assert live_span["period"] == {
        "field": "OrderDate",
        "from": "2026-03-10",
        "to": "2026-04-05",
    }
    assert live_span["undated_rows"] == 0
    assert len(live_span["series"]) == 27
    assert live_span["series"][0] == {"label": "2026-03-10", "value": 0.0}
    assert live_span["series"][-1] == {"label": "2026-04-05", "value": 0.0}
