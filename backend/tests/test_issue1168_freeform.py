"""Proof test for issue #1168 — process_definitions writes record their audit trail.

Every audited write (create, update, delete) records an audit row on the same
transaction as the write: a review cycle reads as `review_cycle_days: <old> ->
<new>` with `none` for no cycle, and a write that fails — or whose audit row
cannot be written — leaves no trace at all.
"""

import uuid

import app.repositories.process_definitions_postgres_repository as pd_repo
from app.db.connection import get_cursor

BASE = "/api/process-definitions"


def _audit_logs_rows(entity_id: str) -> list[tuple]:
    """The definition's audit_logs rows (action, actor, detail), oldest first."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT action, actor, detail FROM audit_logs "
            "WHERE entity_type = 'process_definitions' AND entity_id = %s "
            "ORDER BY created_at, id",
            (entity_id,),
        )
        return [(r["action"], r["actor"], r["detail"]) for r in cur.fetchall()]


def _audit_log_count(entity_id: str) -> int:
    """How many audit_log rows the definition has."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) AS n FROM audit_log "
            "WHERE entity_type = 'process_definitions' AND entity_id = %s",
            (entity_id,),
        )
        return cur.fetchone()["n"]


def _write_fails(response) -> None:
    """A failing write: an error, or a 5xx answer."""
    assert (
        response is None or response.status_code >= 500
    ), f"expected a failure, got {response.status_code if response else 'no error'}"


def test_issue1168_freeform(client, admin_headers, user_headers, monkeypatch):
    # ------------------------------------------------------------------
    # Created with a cycle: one row, `review_cycle_days: none -> 30`.
    # ------------------------------------------------------------------
    created = client.post(
        BASE,
        json={"name": "r7 audited", "review_cycle_days": 30},
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    first_id = created.json()["id"]

    assert _audit_logs_rows(first_id) == [
        ("create", "admin", "review_cycle_days: none -> 30")
    ]
    assert _audit_log_count(first_id) == 1

    # ------------------------------------------------------------------
    # Created without one: one row, no detail.
    # ------------------------------------------------------------------
    created = client.post(BASE, json={"name": "r7 plain"}, headers=admin_headers)
    assert created.status_code == 201, created.text
    second_id = created.json()["id"]

    assert _audit_logs_rows(second_id) == [("create", "admin", None)]

    # ------------------------------------------------------------------
    # A change that leaves the cycle alone.
    # ------------------------------------------------------------------
    upd = client.put(
        f"{BASE}/{first_id}",
        json={"description": "review me"},
        headers=admin_headers,
    )
    assert upd.status_code == 200, upd.text
    assert _audit_logs_rows(first_id)[-1] == ("update", "admin", "description")

    # ------------------------------------------------------------------
    # A change of the cycle.
    # ------------------------------------------------------------------
    upd = client.put(
        f"{BASE}/{first_id}",
        json={"name": "r7 renamed", "review_cycle_days": 90},
        headers=admin_headers,
    )
    assert upd.status_code == 200, upd.text
    assert _audit_logs_rows(first_id)[-1] == (
        "update",
        "admin",
        "name, review_cycle_days: 30 -> 90",
    )

    # ------------------------------------------------------------------
    # Clearing it: the answer has no cycle, the row reads -> none.
    # ------------------------------------------------------------------
    upd = client.put(
        f"{BASE}/{first_id}",
        json={"review_cycle_days": None},
        headers=admin_headers,
    )
    assert upd.status_code == 200, upd.text
    assert upd.json()["review_cycle_days"] is None
    assert _audit_logs_rows(first_id)[-1] == (
        "update",
        "admin",
        "review_cycle_days: 90 -> none",
    )

    # ------------------------------------------------------------------
    # Writes that fail: an unknown id 404s and records nothing.
    # ------------------------------------------------------------------
    unknown_id = f"unknown-{uuid.uuid4().hex[:8]}"
    assert (
        client.put(
            f"{BASE}/{unknown_id}",
            json={"description": "ghost"},
            headers=admin_headers,
        ).status_code
        == 404
    )
    assert (
        client.delete(f"{BASE}/{unknown_id}", headers=admin_headers).status_code == 404
    )
    assert _audit_logs_rows(unknown_id) == []
    assert _audit_log_count(unknown_id) == 0

    # The same two by a non-admin answer 403, and add no row.
    assert (
        client.put(
            f"{BASE}/{unknown_id}",
            json={"description": "ghost"},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.delete(f"{BASE}/{unknown_id}", headers=user_headers).status_code == 403
    )
    assert _audit_logs_rows(unknown_id) == []
    assert _audit_log_count(unknown_id) == 0

    # A cycle of 0 days is refused, adds no row and leaves the cycle as it was.
    rejected = client.put(
        f"{BASE}/{first_id}",
        json={"review_cycle_days": 0},
        headers=admin_headers,
    )
    assert rejected.status_code >= 400, rejected.text
    assert _audit_logs_rows(first_id) == [
        ("create", "admin", "review_cycle_days: none -> 30"),
        ("update", "admin", "description"),
        ("update", "admin", "name, review_cycle_days: 30 -> 90"),
        ("update", "admin", "review_cycle_days: 90 -> none"),
    ]
    got = client.get(f"{BASE}/{first_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json()["review_cycle_days"] is None

    # ------------------------------------------------------------------
    # Identity: the non-admin (role 'user') resolves, each admin-only
    # route refuses it, its reads still answer, and no token is still
    # unauthenticated.
    # ------------------------------------------------------------------
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]

    assert (
        client.post(BASE, json={"name": "r7 denied"}, headers=user_headers).status_code
        == 403
    )
    listing = client.get(BASE, headers=user_headers)
    assert listing.status_code == 200, listing.text
    assert any(x["id"] == first_id for x in listing.json())
    got = client.get(f"{BASE}/{first_id}", headers=user_headers)
    assert got.status_code == 200, got.text
    assert client.get(BASE).status_code == 401

    # ------------------------------------------------------------------
    # Delete: create, update, update, update, delete — the last with no
    # detail — and five audit_log rows.
    # ------------------------------------------------------------------
    dele = client.delete(f"{BASE}/{first_id}", headers=admin_headers)
    assert dele.status_code == 204, dele.text

    rows = _audit_logs_rows(first_id)
    assert [r[0] for r in rows] == ["create", "update", "update", "update", "delete"]
    assert all(r[1] == "admin" for r in rows)
    assert rows[-1][2] is None  # the delete carries no detail
    assert _audit_log_count(first_id) == 5

    # ------------------------------------------------------------------
    # The audit view lists its five events, each with actor_sub admin.
    # ------------------------------------------------------------------
    view = client.get(
        "/api/audit",
        params={"entity_type": "process_definitions", "limit": 100},
        headers=admin_headers,
    )
    assert view.status_code == 200, view.text
    events = [e for e in view.json() if e["entity_id"] == first_id]
    assert len(events) == 5
    assert all(e["actor_sub"] == "admin" for e in events)
    assert sorted(e["action"] for e in events) == [
        "create",
        "delete",
        "update",
        "update",
        "update",
    ]

    # ------------------------------------------------------------------
    # One transaction: with record_audit raised, every write fails and
    # none of them lands.
    # ------------------------------------------------------------------
    def _boom(*args, **kwargs):
        raise RuntimeError("the audit write is down")

    monkeypatch.setattr(pd_repo, "record_audit", _boom)

    try:
        doomed = client.post(BASE, json={"name": "r7 doomed"}, headers=admin_headers)
    except Exception:
        doomed = None
    _write_fails(doomed)
    listing = client.get(BASE, headers=admin_headers)
    assert listing.status_code == 200, listing.text
    assert all(x["name"] != "r7 doomed" for x in listing.json())

    try:
        cyc = client.put(
            f"{BASE}/{second_id}",
            json={"review_cycle_days": 60},
            headers=admin_headers,
        )
    except Exception:
        cyc = None
    _write_fails(cyc)
    got = client.get(f"{BASE}/{second_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json()["review_cycle_days"] is None  # left without one

    try:
        dele = client.delete(f"{BASE}/{second_id}", headers=admin_headers)
    except Exception:
        dele = None
    _write_fails(dele)
    got = client.get(f"{BASE}/{second_id}", headers=admin_headers)
    assert got.status_code == 200, got.text  # still in place
    assert _audit_logs_rows(second_id) == [("create", "admin", None)]
