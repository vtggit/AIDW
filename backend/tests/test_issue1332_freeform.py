"""Proof test for issue #1332 — dashboard_items writes record their audit trail.

Every audited write (create, update, delete) records its audit row on the same
transaction as the write; an update names the fields it wrote, in the order
the update writes them, and a write that fails — or whose audit row cannot
be written — leaves no trace at all.
"""

import uuid

import app.repositories.dashboard_items_postgres_repository as di_repo
from app.db.connection import get_cursor

BASE = "/api/dashboard-items"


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


def _audit_logs_total() -> int:
    """How many audit_logs rows exist at all."""
    with get_cursor() as cur:
        cur.execute("SELECT COUNT(*) AS n FROM audit_logs")
        return cur.fetchone()["n"]


def _write_fails(response) -> None:
    """A failing write: an error, or a 5xx answer."""
    assert (
        response is None or response.status_code >= 500
    ), f"expected a failure, got {response.status_code if response else 'no error'}"


def test_issue1332_freeform(client, admin_headers, user_headers, monkeypatch):
    suffix = uuid.uuid4().hex[:8]

    dashboard = client.post(
        "/api/dashboards",
        json={"name": f"1332 board {suffix}"},
        headers=admin_headers,
    )
    assert dashboard.status_code == 201, dashboard.text
    dashboard_id = dashboard.json()["id"]

    # ------------------------------------------------------------------
    # Create: the only row reads (create, admin, no detail).
    # ------------------------------------------------------------------
    created = client.post(
        BASE,
        json={"name": f"1332 tile {suffix}", "dashboard_id": dashboard_id},
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    entity_id = created.json()["id"]
    assert created.json()["dashboard_id"] == dashboard_id

    assert _audit_logs_rows(entity_id) == [("create", "admin", None)]
    assert _audit_log_count(entity_id) == 1

    # ------------------------------------------------------------------
    # Change: item_type sent before title; the detail names the fields
    # in the order the update writes them, not the order sent.
    # ------------------------------------------------------------------
    upd = client.put(
        f"{BASE}/{entity_id}",
        json={"item_type": "kpi", "title": f"1332 title {suffix}"},
        headers=admin_headers,
    )
    assert upd.status_code == 200, upd.text
    assert upd.json()["item_type"] == "kpi"
    assert upd.json()["title"] == f"1332 title {suffix}"
    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "title, item_type"),
    ]
    assert _audit_log_count(entity_id) == 2

    # ------------------------------------------------------------------
    # An empty change answers 200 and records nothing.
    # ------------------------------------------------------------------
    empty = client.put(f"{BASE}/{entity_id}", json={}, headers=admin_headers)
    assert empty.status_code == 200, empty.text
    assert empty.json()["id"] == entity_id
    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "title, item_type"),
    ]
    assert _audit_log_count(entity_id) == 2

    # ------------------------------------------------------------------
    # Writes that fail: an unknown id 404s and records nothing.
    # ------------------------------------------------------------------
    unknown_id = f"unknown-{uuid.uuid4().hex[:8]}"
    assert (
        client.put(
            f"{BASE}/{unknown_id}",
            json={"title": "ghost"},
            headers=admin_headers,
        ).status_code
        == 404
    )
    assert (
        client.delete(f"{BASE}/{unknown_id}", headers=admin_headers).status_code == 404
    )
    assert _audit_logs_rows(unknown_id) == []
    assert _audit_log_count(unknown_id) == 0

    # The same writes by a non-admin answer 403 and add no audit row at all.
    total_before = _audit_logs_total()
    assert (
        client.post(
            BASE,
            json={"name": f"1332 denied {suffix}"},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.put(
            f"{BASE}/{entity_id}",
            json={"title": "denied"},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert client.delete(f"{BASE}/{entity_id}", headers=user_headers).status_code == 403
    assert (
        client.put(
            f"{BASE}/{unknown_id}",
            json={"title": "ghost"},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.delete(f"{BASE}/{unknown_id}", headers=user_headers).status_code == 403
    )
    assert _audit_logs_total() == total_before
    assert _audit_logs_rows(unknown_id) == []
    assert _audit_log_count(unknown_id) == 0
    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "title, item_type"),
    ]

    # ------------------------------------------------------------------
    # Identity: the non-admin resolves, the reads it may make still
    # answer, and no token is still unauthenticated.
    # ------------------------------------------------------------------
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]

    assert client.get(BASE, headers=user_headers).status_code == 200
    assert client.get(f"{BASE}/{entity_id}", headers=user_headers).status_code == 200

    assert client.get(BASE).status_code == 401
    assert client.get(f"{BASE}/{entity_id}").status_code == 401
    assert client.post(BASE, json={"name": f"1332 anon {suffix}"}).status_code == 401
    assert client.put(f"{BASE}/{entity_id}", json={"title": "anon"}).status_code == 401
    assert client.delete(f"{BASE}/{entity_id}").status_code == 401

    # ------------------------------------------------------------------
    # Delete: create, update, delete — the last with no detail.
    # ------------------------------------------------------------------
    dele = client.delete(f"{BASE}/{entity_id}", headers=admin_headers)
    assert dele.status_code == 204, dele.text

    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "title, item_type"),
        ("delete", "admin", None),
    ]
    assert _audit_log_count(entity_id) == 3

    # ------------------------------------------------------------------
    # The audit view lists its three events, each with actor_sub admin.
    # ------------------------------------------------------------------
    view = client.get(
        "/api/audit",
        params={"entity_type": "dashboard_items", "limit": 100},
        headers=admin_headers,
    )
    assert view.status_code == 200, view.text
    events = [e for e in view.json() if e["entity_id"] == entity_id]
    assert len(events) == 3
    assert all(e["actor_sub"] == "admin" for e in events)
    assert sorted(e["action"] for e in events) == ["create", "delete", "update"]

    # ------------------------------------------------------------------
    # One transaction: with record_audit raised, every write fails and
    # none of them lands.
    # ------------------------------------------------------------------
    second = client.post(
        BASE,
        json={"name": f"1332 second {suffix}", "dashboard_id": dashboard_id},
        headers=admin_headers,
    )
    assert second.status_code == 201, second.text
    second_id = second.json()["id"]
    assert second.json()["dashboard_id"] == dashboard_id
    assert _audit_logs_rows(second_id) == [("create", "admin", None)]

    def _boom(*args, **kwargs):
        raise RuntimeError("the audit write is down")

    monkeypatch.setattr(di_repo, "record_audit", _boom)

    try:
        doomed = client.post(
            BASE, json={"name": f"1332 doomed {suffix}"}, headers=admin_headers
        )
    except Exception:
        doomed = None
    _write_fails(doomed)
    listing = client.get(BASE, headers=admin_headers)
    assert listing.status_code == 200, listing.text
    assert all(x["name"] != f"1332 doomed {suffix}" for x in listing.json())

    try:
        changed = client.put(
            f"{BASE}/{second_id}",
            json={"title": "doomed title"},
            headers=admin_headers,
        )
    except Exception:
        changed = None
    _write_fails(changed)
    got = client.get(f"{BASE}/{second_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json()["title"] is None  # left unset

    try:
        dele = client.delete(f"{BASE}/{second_id}", headers=admin_headers)
    except Exception:
        dele = None
    _write_fails(dele)
    got = client.get(f"{BASE}/{second_id}", headers=admin_headers)
    assert got.status_code == 200, got.text  # still in place
    assert _audit_logs_rows(second_id) == [("create", "admin", None)]
    assert _audit_log_count(second_id) == 1
