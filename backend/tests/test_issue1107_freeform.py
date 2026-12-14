"""Proof for issue #1107 — the single figure knows the window before it.

One test against the test database: Total Orders (count), Total Freight (sum) and
Freight by ShipCountry (dimension) read through GET /api/dashboard-items/{id}/data over
rows landed in the window before the requested one, in it, and outside both — compare=previous
adds the same figure over the preceding window of equal length with its delta and
percentage; a previous window with no rows answers a zero figure without dividing; a
dimensioned chart, a window at the calendar's floor, and a PII-flagged date field answer
"comparison": None; and the live sample answers the same comparison as the landed rows.
"""

import json
import uuid

from app.db.connection import get_cursor
from app.ingest.landing import upsert_payloads
from tests.test_dashboard_item_data import (
    _accept,
    _dataset_id,
    _discover,
    _field_id,
)

# (OrderDate, Freight): 2 rows in the previous window 2026-03-01..2026-03-10 (200.0),
# 3 in the current 2026-03-11..2026-03-20 (300.0), and 2 outside both windows — never
# counted.
_SEEDED = [
    ("2026-03-01", 80.0),
    ("2026-03-06", 120.0),
    ("2026-03-11", 110.0),
    ("2026-03-14", 100.0),
    ("2026-03-18", 90.0),
    ("2026-02-27", 5.0),
    ("2026-04-01", 7.0),
]


def _land(ds: str) -> None:
    with get_cursor() as cur:
        cur.execute("DELETE FROM ingested_payloads WHERE dataset_id = %s", (ds,))
        upsert_payloads(
            cur,
            ds,
            [
                {
                    "business_key": f"order-{i}",
                    "payload": {
                        "OrderDate": day,
                        "Freight": freight,
                        "ShipCountry": "USA",
                    },
                }
                for i, (day, freight) in enumerate(_SEEDED)
            ],
        )


def _live_rows_json() -> bytes:
    return json.dumps(
        {
            "value": [
                {
                    "OrderID": i,
                    "OrderDate": day,
                    "Freight": freight,
                    "ShipCountry": "USA",
                    "CustomerID": 100 + i,
                }
                for i, (day, freight) in enumerate(_SEEDED)
            ]
        }
    ).encode()


def _data(client, headers, item_id, **params):
    return client.get(
        f"/api/dashboard-items/{item_id}/data", params=params, headers=headers
    )


def test_issue1107_freeform(client, admin_headers, monkeypatch):
    monkeypatch.setattr("app.api.dashboard_items.ENABLE_INAPI_EGRESS", True)
    sid = _discover(client, admin_headers, monkeypatch)
    ds = _dataset_id(sid)
    orders = _accept(client, admin_headers, sid, "Total Orders")
    freight = _accept(client, admin_headers, sid, "Total Freight")
    by_country = _accept(client, admin_headers, sid, "Freight by ShipCountry")
    _land(ds)

    # --------------------------------- the landed figure and its previous window
    r = _data(
        client,
        admin_headers,
        freight["id"],
        **{"from": "2026-03-11", "to": "2026-03-20", "compare": "previous"},
    )
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["period"] == {
        "field": "OrderDate",
        "from": "2026-03-11",
        "to": "2026-03-20",
    }
    assert d["series"] == [{"label": "Total Freight", "value": 300.0}]
    landed_comparison = d["comparison"]
    assert landed_comparison == {
        "previous_period": {
            "field": "OrderDate",
            "from": "2026-03-01",
            "to": "2026-03-10",
        },
        "previous_value": 200.0,
        "previous_total_rows": 2,
        "delta": 100.0,
        "delta_pct": 50.0,
    }

    r = _data(
        client,
        admin_headers,
        orders["id"],
        **{"from": "2026-03-11", "to": "2026-03-20", "compare": "previous"},
    )
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["series"] == [{"label": "Total Orders", "value": 3}]
    assert d["comparison"]["previous_value"] == 2
    assert d["comparison"]["previous_total_rows"] == 2
    assert d["comparison"]["delta"] == 1
    assert d["comparison"]["delta_pct"] == 50.0

    # --------------------------------- a previous window with no rows
    r = _data(
        client,
        admin_headers,
        freight["id"],
        **{"from": "2026-04-21", "to": "2026-04-30", "compare": "previous"},
    )
    assert r.status_code == 200, r.text
    c = r.json()["comparison"]
    assert c["previous_value"] == 0.0
    assert c["previous_total_rows"] == 0
    assert c["delta"] == 0.0
    assert c["delta_pct"] is None

    # --------------------------------- no compare: the key is absent
    r = _data(
        client,
        admin_headers,
        freight["id"],
        **{"from": "2026-03-11", "to": "2026-03-20"},
    )
    assert r.status_code == 200, r.text
    assert "comparison" not in r.json()

    # --------------------------------- a dimensioned chart has no figure to compare
    r = _data(
        client,
        admin_headers,
        by_country["id"],
        **{"from": "2026-03-11", "to": "2026-03-20", "compare": "previous"},
    )
    assert r.status_code == 200, r.text
    assert r.json()["comparison"] is None

    # --------------------------------- invalid compare requests
    r = _data(
        client,
        admin_headers,
        freight["id"],
        **{"from": "2026-03-11", "to": "2026-03-20", "compare": "yoy"},
    )
    assert r.status_code == 422
    assert r.json()["detail"] == "compare must be 'previous'"
    for params in (
        {"from": "2026-03-11", "compare": "previous"},
        {"to": "2026-03-20", "compare": "previous"},
        {"compare": "previous"},
    ):
        r = _data(client, admin_headers, freight["id"], **params)
        assert r.status_code == 422
        assert r.json()["detail"] == "'compare=previous' requires both 'from' and 'to'"

    # --------------------------------- the calendar's floor has no window before it
    r = _data(
        client,
        admin_headers,
        orders["id"],
        **{"from": "1901-01-01", "to": "1901-01-10", "compare": "previous"},
    )
    assert r.status_code == 200, r.text
    assert r.json()["comparison"] is None

    # --------------------------------- the live sample answers the same comparison
    with get_cursor() as cur:
        cur.execute("DELETE FROM ingested_payloads WHERE dataset_id = %s", (ds,))
    monkeypatch.setattr(
        "app.dashboard.data_service._fetch_rows", lambda url: _live_rows_json()
    )
    r = _data(
        client,
        admin_headers,
        freight["id"],
        **{"from": "2026-03-11", "to": "2026-03-20", "compare": "previous"},
    )
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["sample_size"] == 3
    assert d["comparison"] == landed_comparison

    # --------------------------------- a PII-flagged date field windows nothing
    fid = _field_id(ds, "OrderDate")
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO pii_flags (id, name, dataset_id, discovered_field_id, category, "
            "status, detection_tier) "
            "VALUES (%s, 'flag', %s, %s, 'other', 'flagged', 'schema')",
            (uuid.uuid4().hex, ds, fid),
        )
    r = _data(
        client,
        admin_headers,
        freight["id"],
        **{"from": "2026-03-11", "to": "2026-03-20", "compare": "previous"},
    )
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["period"] is None
    assert d["comparison"] is None
