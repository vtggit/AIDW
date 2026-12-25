"""Proof for issue #1333 — chart edits record their audit trail.

An admin chart change writes an `update` audit row with detail `chart` on
the same transaction as the field rows and tile row it rewrites, so a
refused change, an unknown tile, a non-admin change and a change whose
audit write fails leave no trace at all.
"""

import uuid

from app.db.connection import get_cursor
from tests.test_dashboard_item_data import (
    _accept,
    _dataset_id,
    _discover,
    _enable_data,
    _field_id,
)


def _audit_logs_rows(entity_id: str) -> list[tuple]:
    """The tile's audit_logs rows (action, actor, detail), oldest first."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT action, actor, detail FROM audit_logs "
            "WHERE entity_type = 'dashboard_items' AND entity_id = %s "
            "ORDER BY created_at, id",
            (entity_id,),
        )
        return [(r["action"], r["actor"], r["detail"]) for r in cur.fetchall()]


def _audit_log_count(entity_id: str) -> int:
    """How many audit_log rows the tile has."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) AS n FROM audit_log "
            "WHERE entity_type = 'dashboard_items' AND entity_id = %s",
            (entity_id,),
        )
        return cur.fetchone()["n"]


def _write_fails(response) -> None:
    """A failing write: an error, or a 5xx answer."""
    assert (
        response is None or response.status_code >= 500
    ), f"expected a failure, got {response.status_code if response else 'no error'}"


def test_issue1333_freeform(client, admin_headers, user_headers, monkeypatch):
    sid = _discover(client, admin_headers, monkeypatch)
    ds = _dataset_id(sid)
    order_date = _field_id(ds, "OrderDate")
    freight = _field_id(ds, "Freight")
    ship_country = _field_id(ds, "ShipCountry")
    _enable_data(monkeypatch)

    item = _accept(client, admin_headers, sid, "Total Freight")
    item_id = item["id"]

    def change(body, headers=admin_headers):
        return client.put(
            f"/api/dashboard-items/{item_id}/chart", json=body, headers=headers
        )

    def tile():
        r = client.get(f"/api/dashboard-items/{item_id}", headers=admin_headers)
        assert r.status_code == 200, r.text
        return r.json()

    def tile_fields():
        rows = client.get("/api/dashboard-item-fields", headers=admin_headers).json()
        return {
            (f["field_role"], f["discovered_field_id"]): f["name"]
            for f in rows
            if f["dashboard_item_id"] == item_id
        }

    # Where the tile starts: whatever audit rows it already has.
    baseline = _audit_logs_rows(item_id)
    baseline_count = _audit_log_count(item_id)

    # ------------------------------------------------- a change with a title
    r = change(
        {
            "aggregation": "avg",
            "measure_field_id": freight,
            "group_by_field_id": ship_country,
            "title": " Average freight by country ",
        }
    )
    assert r.status_code == 200, r.text
    assert r.json()["item_type"] == "bar" and r.json()["aggregation"] == "avg"
    assert r.json()["title"] == "Average freight by country"
    assert _audit_logs_rows(item_id) == baseline + [("update", "admin", "chart")]
    assert _audit_log_count(item_id) == baseline_count + 1

    # ----------------------------------------------- a change without a title
    r = change({"aggregation": "count", "group_by_field_id": order_date})
    assert r.status_code == 200, r.text
    assert r.json()["item_type"] == "line" and r.json()["aggregation"] == "count"
    assert r.json()["title"] == "Average freight by country"
    after_two = baseline + [("update", "admin", "chart")] * 2
    assert _audit_logs_rows(item_id) == after_two
    assert _audit_log_count(item_id) == baseline_count + 2

    # -------------------------------------------------------- refused changes
    other_ds = client.post(
        "/api/datasets", json={"name": "Elsewhere"}, headers=admin_headers
    ).json()["id"]
    other_field = client.post(
        "/api/discovered-fields",
        json={
            "name": "ElsewhereValue",
            "dataset_id": other_ds,
            "data_type": "Edm.Int32",
        },
        headers=admin_headers,
    ).json()["id"]

    for body in (
        {"aggregation": "median"},
        {"aggregation": "sum", "measure_field_id": ship_country},
        {"aggregation": "count", "group_by_field_id": other_field},
    ):
        r = change(body)
        assert r.status_code == 422, (body, r.text)
        assert _audit_logs_rows(item_id) == after_two

    unknown_id = str(uuid.uuid4())
    r = client.put(
        f"/api/dashboard-items/{unknown_id}/chart",
        json={"aggregation": "count"},
        headers=admin_headers,
    )
    assert r.status_code == 404, r.text
    assert _audit_logs_rows(unknown_id) == []
    assert _audit_log_count(unknown_id) == 0

    r = change(
        {"aggregation": "count", "group_by_field_id": order_date}, headers=user_headers
    )
    assert r.status_code == 403, r.text
    assert _audit_logs_rows(item_id) == after_two
    assert _audit_log_count(item_id) == baseline_count + 2

    # ---------------------------------------------------------------- identity
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]
    r = client.get(f"/api/dashboard-items/{item_id}/chart", headers=user_headers)
    assert r.status_code == 200, r.text
    r = client.get(f"/api/dashboard-items/{item_id}", headers=user_headers)
    assert r.status_code == 200, r.text
    assert (
        client.get(
            "/api/audit",
            params={"entity_type": "dashboard_items", "limit": 100},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert client.get(f"/api/dashboard-items/{item_id}/chart").status_code in (401, 403)
    r = client.put(
        f"/api/dashboard-items/{item_id}/chart", json={"aggregation": "count"}
    )
    assert r.status_code in (401, 403), r.text
    assert client.get("/api/audit").status_code in (401, 403)
    assert _audit_logs_rows(item_id) == after_two

    # ------------------------------------------------------------ audit view
    view = client.get(
        "/api/audit",
        params={"entity_type": "dashboard_items", "limit": 100},
        headers=admin_headers,
    )
    assert view.status_code == 200, view.text
    events = [e for e in view.json() if e["entity_id"] == item_id]
    assert len(events) == len(after_two)
    updates = [e for e in events if e["action"] == "update"]
    assert len(updates) == 2
    assert all(e["actor_sub"] == "admin" for e in updates)

    # ---------------------------------------------------------- one transaction
    def _boom(*args, **kwargs):
        raise RuntimeError("the audit write is down")

    monkeypatch.setattr("app.dashboard.chart_edit.record_audit", _boom)

    try:
        doomed = change(
            {
                "aggregation": "sum",
                "measure_field_id": freight,
                "title": "dch doomed",
            }
        )
    except Exception:
        doomed = None
    _write_fails(doomed)

    t = tile()
    assert t["item_type"] == "line" and t["aggregation"] == "count"
    assert t["title"] == "Average freight by country"
    assert tile_fields() == {("temporal", order_date): f"temporal:{order_date}"}
    assert _audit_logs_rows(item_id) == after_two
    assert _audit_log_count(item_id) == baseline_count + 2
