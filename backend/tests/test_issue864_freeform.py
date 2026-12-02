"""Proving test for Issue #864 — the live fetch is the guarded step.

With ENABLE_INAPI_EGRESS off, /data still answers 503 for an unlanded item (the live
egress path is what the flag refuses, and a fetch attempt would be a proof failure),
404 for a missing item, and 200 from the landed path once rows land — landed data
answers whatever the flag says.
"""

from app.db.connection import get_cursor
from app.ingest.landing import upsert_payloads
from tests.test_dashboard_item_data import (
    _accept,
    _data,
    _dataset_id,
    _discover,
)


def _fetch_forbidden(url):
    raise AssertionError("live fetch attempted while the in-API egress path is off")


def test_issue864_freeform(client, admin_headers, monkeypatch):
    sid = _discover(client, admin_headers, monkeypatch)
    item = _accept(client, admin_headers, sid, "Orders by ShipCountry")
    ds = _dataset_id(sid)

    monkeypatch.setattr("app.api.dashboard_items.ENABLE_INAPI_EGRESS", False)
    monkeypatch.setattr("app.dashboard.data_service._fetch_rows", _fetch_forbidden)

    # Nothing landed yet: the live path is the only route to data, and the flag
    # refuses it before any egress.
    r = _data(client, admin_headers, item["id"])
    assert r.status_code == 503, r.text
    assert "ENABLE_INAPI_EGRESS" in r.json()["detail"]

    # Landed rows: Germany x3, France x2, Brazil x1.
    with get_cursor() as cur:
        upsert_payloads(
            cur,
            ds,
            [
                {"business_key": f"k{i}", "payload": {"ShipCountry": c}}
                for i, c in enumerate(["Germany"] * 3 + ["France"] * 2 + ["Brazil"])
            ],
        )

    # The landed path answers with the flag still off — the patch above makes any
    # fetch attempt fail, so 200 is the proof that none was made.
    r = _data(client, admin_headers, item["id"])
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["source"] == "landed"
    assert d["total_rows"] == 6
    assert [s["label"] for s in d["series"]] == ["Germany", "France", "Brazil"]
    assert d["series"][0] == {"label": "Germany", "value": 3.0}

    # The item lookup precedes the guard: a missing item answers 404, flag off.
    assert _data(client, admin_headers, "no-such-id").status_code == 404
