"""Load sequences record their writes in the audit trail.

Every audited write records an audit row on the same transaction as the
write, and a write that fails — or whose audit row cannot be written —
leaves no trace at all.
"""

import uuid

import app.repositories.load_sequences_postgres_repository as load_sequences_repo
from app.db.connection import get_cursor

BASE = "/api/load-sequences"
ENTITY_TYPE = "load_sequences"


def _audit_logs_rows(entity_id: str) -> list[tuple]:
    """The sequence's audit_logs rows (action, actor, detail), oldest first."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT action, actor, detail FROM audit_logs "
            "WHERE entity_type = %s AND entity_id = %s "
            "ORDER BY created_at, ctid",
            (ENTITY_TYPE, entity_id),
        )
        return [(r["action"], r["actor"], r["detail"]) for r in cur.fetchall()]


def _audit_log_count(entity_id: str) -> int:
    """How many audit_log rows the sequence has."""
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


def _list_sequences(client, headers):
    listing = client.get(BASE, headers=headers)
    assert listing.status_code == 200, listing.text
    return listing.json()


def test_issue1335_freeform(client, admin_headers, user_headers, monkeypatch):
    suffix = uuid.uuid4().hex[:8]
    name = f"issue1335-{suffix}"
    description = f"issue1335 description {suffix}"

    # Create: one row, no detail, one audit_log row.
    created = client.post(
        BASE,
        json={"name": name, "description": description},
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    entity_id = created.json()["id"]
    assert created.json()["name"] == name
    assert created.json()["description"] == description

    assert _audit_logs_rows(entity_id) == [("create", "admin", None)]
    assert _audit_log_count(entity_id) == 1

    # Change: description sent first, then name; the detail names the
    # fields in the order the update writes them, not the order sent.
    new_name = f"issue1335-renamed-{suffix}"
    new_description = f"issue1335 renamed description {suffix}"
    upd = client.put(
        f"{BASE}/{entity_id}",
        json={"description": new_description, "name": new_name},
        headers=admin_headers,
    )
    assert upd.status_code == 200, upd.text
    assert upd.json()["name"] == new_name
    assert upd.json()["description"] == new_description

    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, description"),
    ]
    assert _audit_log_count(entity_id) == 2

    # An empty change answers 200 and records nothing.
    upd = client.put(f"{BASE}/{entity_id}", json={}, headers=admin_headers)
    assert upd.status_code == 200, upd.text
    assert upd.json()["id"] == entity_id
    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, description"),
    ]
    assert _audit_log_count(entity_id) == 2

    # Writes that fail: unknown ids record nothing for that id, and
    # non-admin writes add no audit_logs row at all.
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
            json={"name": f"issue1335-intruder-{suffix}"},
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
        ("update", "admin", "name, description"),
    ]
    assert _audit_log_count(entity_id) == 2

    # A non-admin may still read, and no token is still refused.
    listing = _list_sequences(client, user_headers)
    assert any(row["id"] == entity_id for row in listing)
    got = client.get(f"{BASE}/{entity_id}", headers=user_headers)
    assert got.status_code == 200, got.text
    assert got.json()["id"] == entity_id
    assert client.get(BASE).status_code == 401
    assert client.get(f"{BASE}/{entity_id}").status_code == 401
    assert (
        client.post(BASE, json={"name": f"issue1335-anon-{suffix}"}).status_code == 401
    )
    assert client.put(f"{BASE}/{entity_id}", json={"name": "anon"}).status_code == 401
    assert client.delete(f"{BASE}/{entity_id}").status_code == 401
    assert _audit_logs_total() == before

    # Delete: create, update, delete — the last with no detail — and
    # three audit_log rows.
    dele = client.delete(f"{BASE}/{entity_id}", headers=admin_headers)
    assert dele.status_code == 204, dele.text

    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, description"),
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

    # One transaction: with record_audit raised, every write fails and
    # none of them lands.
    second_name = f"issue1335-second-{suffix}"
    second = client.post(BASE, json={"name": second_name}, headers=admin_headers)
    assert second.status_code == 201, second.text
    second_id = second.json()["id"]
    assert second.json()["description"] is None
    assert _audit_logs_rows(second_id) == [("create", "admin", None)]
    assert _audit_log_count(second_id) == 1

    def _boom(*args, **kwargs):
        raise RuntimeError("the audit write is down")

    monkeypatch.setattr(load_sequences_repo, "record_audit", _boom)

    third_name = f"issue1335-doomed-{suffix}"
    _assert_write_fails(
        lambda: client.post(BASE, json={"name": third_name}, headers=admin_headers)
    )
    assert all(
        row["name"] != third_name for row in _list_sequences(client, admin_headers)
    )

    _assert_write_fails(
        lambda: client.put(
            f"{BASE}/{second_id}",
            json={"description": "doomed"},
            headers=admin_headers,
        )
    )
    got = client.get(f"{BASE}/{second_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json()["description"] is None

    _assert_write_fails(
        lambda: client.delete(f"{BASE}/{second_id}", headers=admin_headers)
    )
    got = client.get(f"{BASE}/{second_id}", headers=admin_headers)
    assert got.status_code == 200, got.text  # still in place
    assert _audit_logs_rows(second_id) == [("create", "admin", None)]
    assert _audit_log_count(second_id) == 1
