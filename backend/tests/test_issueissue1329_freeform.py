"""Dashboard item fields record their writes in the audit trail.

Every audited write records an audit row on the same transaction as the
write, and a write that fails — or whose audit row cannot be written —
leaves no trace at all.
"""

import uuid

import app.repositories.dashboard_item_fields_postgres_repository as fields_repo
from app.db.connection import get_cursor

BASE = "/api/dashboard-item-fields"
ENTITY_TYPE = "dashboard_item_fields"


def _audit_logs_rows(entity_id: str) -> list[tuple]:
    """The field's audit_logs rows (action, actor, detail), oldest first."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT action, actor, detail FROM audit_logs "
            "WHERE entity_type = %s AND entity_id = %s "
            "ORDER BY created_at, ctid",
            (ENTITY_TYPE, entity_id),
        )
        return [(r["action"], r["actor"], r["detail"]) for r in cur.fetchall()]


def _audit_log_count(entity_id: str) -> int:
    """How many audit_log rows the field has."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) AS n FROM audit_log "
            "WHERE entity_type = %s AND entity_id = %s",
            (ENTITY_TYPE, entity_id),
        )
        return cur.fetchone()["n"]


def _audit_logs_total() -> int:
    """How many audit_logs rows exist at all."""
    with get_cursor() as cur:
        cur.execute("SELECT COUNT(*) AS n FROM audit_logs")
        return cur.fetchone()["n"]


def _assert_write_fails(make_request) -> None:
    """A write fails: an exception propagates, or the answer is 5xx."""
    try:
        response = make_request()
    except Exception:
        return
    assert (
        response.status_code >= 500
    ), f"expected a failure, got {response.status_code}: {response.text}"


def _list_fields(client, headers):
    listing = client.get(BASE, headers=headers)
    assert listing.status_code == 200, listing.text
    return listing.json()


def test_issueissue1329_freeform(client, admin_headers, user_headers, monkeypatch):
    suffix = uuid.uuid4().hex[:8]
    name = f"issueissue1329-{suffix}"

    # ------------------------------------------------------------------
    # Create: one row, no detail, one audit_log row.
    # ------------------------------------------------------------------
    created = client.post(
        BASE,
        json={"name": name, "field_role": "measure"},
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    entity_id = created.json()["id"]
    assert created.json()["name"] == name
    assert created.json()["field_role"] == "measure"

    assert _audit_logs_rows(entity_id) == [("create", "admin", None)]
    assert _audit_log_count(entity_id) == 1

    # ------------------------------------------------------------------
    # Change: field_role sent first, then name; the detail names the
    # fields in the order the update writes them, not the order sent.
    # ------------------------------------------------------------------
    new_name = f"issueissue1329-renamed-{suffix}"
    upd = client.put(
        f"{BASE}/{entity_id}",
        json={"field_role": "dimension", "name": new_name},
        headers=admin_headers,
    )
    assert upd.status_code == 200, upd.text
    assert upd.json()["field_role"] == "dimension"
    assert upd.json()["name"] == new_name

    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, field_role"),
    ]
    assert _audit_log_count(entity_id) == 2

    # ------------------------------------------------------------------
    # An empty change answers 200 and records nothing.
    # ------------------------------------------------------------------
    upd = client.put(f"{BASE}/{entity_id}", json={}, headers=admin_headers)
    assert upd.status_code == 200, upd.text
    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, field_role"),
    ]
    assert _audit_log_count(entity_id) == 2

    # ------------------------------------------------------------------
    # Writes that fail: unknown ids record nothing for that id, and
    # non-admin writes add no audit_logs row at all.
    # ------------------------------------------------------------------
    unknown_id = f"unknown-{uuid.uuid4().hex[:8]}"
    assert (
        client.put(
            f"{BASE}/{unknown_id}", json={"name": "ghost"}, headers=admin_headers
        ).status_code
        == 404
    )
    assert (
        client.delete(f"{BASE}/{unknown_id}", headers=admin_headers).status_code == 404
    )
    assert _audit_logs_rows(unknown_id) == []
    assert _audit_log_count(unknown_id) == 0

    before = _audit_logs_total()
    assert (
        client.post(
            BASE,
            json={"name": f"issueissue1329-intruder-{suffix}"},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.put(
            f"{BASE}/{entity_id}", json={"name": "intruder"}, headers=user_headers
        ).status_code
        == 403
    )
    assert client.delete(f"{BASE}/{entity_id}", headers=user_headers).status_code == 403
    assert _audit_logs_total() == before
    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, field_role"),
    ]
    assert _audit_log_count(entity_id) == 2

    # A non-admin may still read, and no token is still refused.
    listing = _list_fields(client, user_headers)
    assert any(row["id"] == entity_id for row in listing)
    got = client.get(f"{BASE}/{entity_id}", headers=user_headers)
    assert got.status_code == 200, got.text
    assert got.json()["id"] == entity_id
    assert client.get(BASE).status_code == 401
    assert client.get(f"{BASE}/{entity_id}").status_code == 401

    # ------------------------------------------------------------------
    # Delete: create, update, delete — the last with no detail — and
    # three audit_log rows.
    # ------------------------------------------------------------------
    dele = client.delete(f"{BASE}/{entity_id}", headers=admin_headers)
    assert dele.status_code == 204, dele.text

    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, field_role"),
        ("delete", "admin", None),
    ]
    assert _audit_log_count(entity_id) == 3

    view = client.get(
        "/api/audit",
        params={"entity_type": ENTITY_TYPE, "limit": 100},
        headers=admin_headers,
    )
    assert view.status_code == 200, view.text
    events = [event for event in view.json() if event["entity_id"] == entity_id]
    assert len(events) == 3
    assert all(event["actor_sub"] == "admin" for event in events)
    assert sorted(event["action"] for event in events) == [
        "create",
        "delete",
        "update",
    ]

    # ------------------------------------------------------------------
    # One transaction: with record_audit raised, every write fails and
    # none of them lands.
    # ------------------------------------------------------------------
    second_name = f"issueissue1329-second-{suffix}"
    second = client.post(BASE, json={"name": second_name}, headers=admin_headers)
    assert second.status_code == 201, second.text
    second_id = second.json()["id"]
    assert second.json()["field_role"] is None
    assert _audit_logs_rows(second_id) == [("create", "admin", None)]
    assert _audit_log_count(second_id) == 1

    def _boom(*args, **kwargs):
        raise RuntimeError("the audit write is down")

    monkeypatch.setattr(fields_repo, "record_audit", _boom)

    third_name = f"issueissue1329-doomed-{suffix}"
    _assert_write_fails(
        lambda: client.post(BASE, json={"name": third_name}, headers=admin_headers)
    )
    assert all(row["name"] != third_name for row in _list_fields(client, admin_headers))

    _assert_write_fails(
        lambda: client.put(
            f"{BASE}/{second_id}",
            json={"field_role": "dimension"},
            headers=admin_headers,
        )
    )
    got = client.get(f"{BASE}/{second_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json()["field_role"] is None

    _assert_write_fails(
        lambda: client.delete(f"{BASE}/{second_id}", headers=admin_headers)
    )
    got = client.get(f"{BASE}/{second_id}", headers=admin_headers)
    assert got.status_code == 200, got.text  # still in place
    assert _audit_logs_rows(second_id) == [("create", "admin", None)]
    assert _audit_log_count(second_id) == 1
