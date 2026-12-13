"""Proving test for Issue #1054 — an axis-less item answers from the landed rows.

A KPI item (no dimension, no date axis) over a dataset the warehouse holds gets one
figure over the FULL landed payloads — the row count, or the sum or mean of the
measure over the rows that hold a number — with the same numeric extraction and
suppression rules as its adjacent series, so total and series cannot diverge.  A
dataset with no landed rows still answers from the live sample, and its answer
carries no landed source.
"""

import json
import uuid

from app.db.connection import get_cursor
from app.governance.hashing import subject_key_hash
from app.ingest.landing import aggregate_series, aggregate_total, upsert_payloads
from tests.test_dashboard_item_data import (
    _accept,
    _data,
    _dataset_id,
    _discover,
    _enable_data,
)

_PEPPER = "freeform-total-pepper"


def _no_fetch(url: str):
    raise AssertionError("landed rows answered, so no egress was due")


def _land(ds: str, rows: list[dict]) -> None:
    """Replace this dataset's landed rows, so each case below stands on its own."""
    with get_cursor() as cur:
        cur.execute("DELETE FROM ingested_payloads WHERE dataset_id = %s", (ds,))
        upsert_payloads(cur, ds, rows)


def _order(key: str, freight: object) -> dict:
    return {"business_key": key, "payload": {"OrderID": key, "Freight": freight}}


def test_issue1054_freeform(client, admin_headers, monkeypatch):
    sid = _discover(client, admin_headers, monkeypatch)
    ds = _dataset_id(sid)
    orders = _accept(client, admin_headers, sid, "Total Orders")
    freight = _accept(client, admin_headers, sid, "Total Freight")

    def _body(item_id: str) -> dict:
        response = _data(client, admin_headers, item_id)
        assert response.status_code == 200, response.text
        return response.json()

    # ------------------------------------------------------------ nothing landed
    # The live sample answers: 10 fixture rows, and the answer has no landed source.
    _enable_data(monkeypatch)
    body = _body(orders["id"])
    assert body["dimension"] is None
    assert body["series"] == [{"label": "Total Orders", "value": 10}]
    assert "source" not in body

    # A measure value beyond float's range skips the sum rather than raising:
    # the nine finite freights answer, and no landed source is due either.
    big_freight = json.dumps(
        {
            "value": [
                {
                    "OrderID": i,
                    "OrderDate": "1998-05-01T00:00:00Z",
                    "Freight": 10**400 if i == 0 else 10.0 + i,
                    "ShipCountry": "USA",
                    "CustomerID": 100 + i,
                }
                for i in range(10)
            ]
        }
    ).encode()
    monkeypatch.setattr(
        "app.dashboard.data_service._fetch_rows", lambda url: big_freight
    )
    body = _body(freight["id"])
    assert "source" not in body
    assert body["sample_size"] == 10
    assert body["series"] == [{"label": "Total Freight", "value": 135.0}]

    # ------------------------------------------------------------------ 250 rows
    # 248 hold a Freight of 2.5, one holds null and one "n/a". From here the egress
    # flag is off and a fetch would fail — the landed rows must answer.
    monkeypatch.setattr("app.api.dashboard_items.ENABLE_INAPI_EGRESS", False)
    monkeypatch.setattr("app.dashboard.data_service._fetch_rows", _no_fetch)
    _land(
        ds,
        [_order(f"o{i}", 2.5) for i in range(248)]
        + [
            _order("onull", None),
            _order("onana", "n/a"),
        ],
    )

    body = _body(orders["id"])
    assert body["source"] == "landed"
    assert body["dimension"] is None
    assert body["series"] == [{"label": "Total Orders", "value": 250}]
    assert body["total_rows"] == 250 and body["sample_size"] == 250
    assert body["refreshed_at"] is not None

    body = _body(freight["id"])
    assert body["source"] == "landed"
    # the null and the "n/a" join no sum, but they are in the rows the figure covers
    assert body["series"] == [{"label": "Total Freight", "value": 620.0}]
    assert body["total_rows"] == 250 and body["sample_size"] == 250

    # -------------------------------------------------------------------- a mean
    with get_cursor() as cur:
        mean = aggregate_total(cur, ds, "avg", measure="Freight")
    assert mean["value"] == 2.5
    assert mean["total_rows"] == 250

    with get_cursor() as cur:
        cur.execute(
            "UPDATE dashboard_items SET aggregation = %s WHERE id = %s",
            ("avg", freight["id"]),
        )
    body = _body(freight["id"])
    assert body["series"] == [{"label": "Total Freight", "value": 2.5}]
    assert body["total_rows"] == 250

    # A field no row holds: the mean is None and the sum is 0.
    with get_cursor() as cur:
        ghost_mean = aggregate_total(cur, ds, "avg", measure="Ghost")
        ghost_sum = aggregate_total(cur, ds, "sum", measure="Ghost")
    assert ghost_mean["value"] is None
    assert ghost_mean["total_rows"] == 250
    assert ghost_sum["value"] == 0.0
    assert ghost_sum["total_rows"] == 250

    # The series over the same no-number field agrees: an avg bucket holding no
    # number carries None, not 0, over the same 250 rows.
    with get_cursor() as cur:
        ghost_series = aggregate_series(cur, ds, "ShipCountry", "avg", measure="Ghost")
    assert ghost_series["series"] == [["(blank)", None]]
    assert ghost_series["total_rows"] == 250

    # ------------------------------------------------------ one subject suppressed
    monkeypatch.setenv("AIDW_SUPPRESSION_PEPPER", _PEPPER)
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO suppression_entries (id, name, key_hash, dataset_id, "
            "created_at, updated_at) VALUES (%s, 'erased', %s, %s, NOW(), NOW())",
            (uuid.uuid4().hex, subject_key_hash(ds, "o0"), ds),
        )
        cur.execute(
            "UPDATE dashboard_items SET aggregation = %s WHERE id = %s",
            ("sum", freight["id"]),
        )
    body = _body(orders["id"])
    assert body["series"] == [{"label": "Total Orders", "value": 249}]
    assert body["total_rows"] == 249
    body = _body(freight["id"])
    assert body["series"] == [{"label": "Total Freight", "value": 617.5}]
    assert body["total_rows"] == 249

    # ------------------------------------------- only the rows without a number left
    with get_cursor() as cur:
        cur.execute(
            "DELETE FROM ingested_payloads WHERE dataset_id = %s "
            "AND business_key NOT IN ('onull', 'onana')",
            (ds,),
        )
        cur.execute(
            "UPDATE dashboard_items SET aggregation = %s WHERE id = %s",
            ("avg", freight["id"]),
        )
    body = _body(freight["id"])
    # a mean over no number draws no point, but the rows it skips are still counted
    assert body["series"] == []
    assert body["total_rows"] == 2
