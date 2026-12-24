"""Dashboards record their writes in the audit trail.

Every audited write records an audit row on the same transaction as the
write, and a write that fails — or whose audit row cannot be written —
leaves no trace at all.
"""

import uuid

import app.repositories.dashboards_postgres_repository as dashboards_repo
from app.db.connection import get_cursor

BASE = "/api/dashboards"
ENTITY_TYPE = "dashboards"


def _audit_logs_rows(entity_id: str) -> list[tuple]:
    """The dashboard's audit_logs rows (action, actor, detail), oldest first."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT action, actor, detail FROM audit_logs "
            "WHERE entity_type = %s AND entity_id = %s "
            "ORDER BY created_at, ctid",
            (ENTITY_TYPE, entity_id),
        )
        return [(r["action"], r["actor"], r["detail"]) for r in cur.fetchall()]


def _audit_log_count(entity_id: str) -> int:
    """How many audit_log rows the dashboard has."""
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


def _write_fails(response) -> None:
    """A failing write: an error, or a 5xx answer."""
    assert (
        response is None or response.status_code >= 500
    ), f"expected a failure, got {response.status_code if response else 'no error'}"


def _make_tile(client, admin_headers, dashboard_id, name, position):
    created = client.post(
        "/api/dashboard-items",
        json={"name": name, "dashboard_id": dashboard_id, "position": position},
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    return created.json()["id"]


def _tiles_for(client, headers, dashboard_id):
    listing = client.get("/api/dashboard-items", headers=headers)
    assert listing.status_code == 200, listing.text
    return [row for row in listing.json() if row.get("dashboard_id") == dashboard_id]


def test_issue1323_freeform(client, admin_headers, user_headers, monkeypatch):
    suffix = uuid.uuid4().hex[:8]
    name = f"issue1323-{suffix}"

    # ------------------------------------------------------------------
    # Create: one row, no detail, one audit_log row.
    # ------------------------------------------------------------------
    created = client.post(BASE, json={"name": name}, headers=admin_headers)
    assert created.status_code == 201, created.text
    entity_id = created.json()["id"]
    assert created.json()["name"] == name

    assert _audit_logs_rows(entity_id) == [("create", "admin", None)]
    assert _audit_log_count(entity_id) == 1

    # ------------------------------------------------------------------
    # Change: description sent first, then name; the detail names the
    # fields in the order the update writes them, not the order sent.
    # ------------------------------------------------------------------
    new_name = f"issue1323-renamed-{suffix}"
    new_description = f"issue1323-description-{suffix}"
    upd = client.put(
        f"{BASE}/{entity_id}",
        json={"description": new_description, "name": new_name},
        headers=admin_headers,
    )
    assert upd.status_code == 200, upd.text
    assert upd.json()["description"] == new_description
    assert upd.json()["name"] == new_name

    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, description"),
    ]
    assert _audit_log_count(entity_id) == 2

    # ------------------------------------------------------------------
    # Nothing to write: an empty change and an arrangement of a
    # dashboard with no tile yet both answer 200 and record nothing.
    # ------------------------------------------------------------------
    upd = client.put(f"{BASE}/{entity_id}", json={}, headers=admin_headers)
    assert upd.status_code == 200, upd.text
    arranged = client.put(
        f"{BASE}/{entity_id}/arrangement", json={"items": []}, headers=admin_headers
    )
    assert arranged.status_code == 200, arranged.text
    assert arranged.json() == []
    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, description"),
    ]
    assert _audit_log_count(entity_id) == 2

    # ------------------------------------------------------------------
    # Arrange: two tiles, put in the other order.
    # ------------------------------------------------------------------
    tile_first = _make_tile(client, admin_headers, entity_id, f"tile-first-{suffix}", 1)
    tile_second = _make_tile(
        client, admin_headers, entity_id, f"tile-second-{suffix}", 2
    )

    arranged = client.put(
        f"{BASE}/{entity_id}/arrangement",
        json={"items": [{"id": tile_second}, {"id": tile_first}]},
        headers=admin_headers,
    )
    assert arranged.status_code == 200, arranged.text
    assert [row["id"] for row in arranged.json()] == [tile_second, tile_first]
    by_id = {row["id"]: row for row in arranged.json()}
    assert by_id[tile_first]["position"] == 2
    assert by_id[tile_second]["position"] == 1

    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, description"),
        ("update", "admin", "arrangement"),
    ]
    assert _audit_log_count(entity_id) == 3

    # ------------------------------------------------------------------
    # Writes that fail: a refused arrangement and unknown ids record
    # nothing; non-admin writes add no audit row at all.
    # ------------------------------------------------------------------
    refused = client.put(
        f"{BASE}/{entity_id}/arrangement",
        json={"items": [{"id": tile_first}]},
        headers=admin_headers,
    )
    assert refused.status_code == 409, refused.text
    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, description"),
        ("update", "admin", "arrangement"),
    ]
    assert _audit_log_count(entity_id) == 3

    unknown_id = f"unknown-{uuid.uuid4().hex[:8]}"
    assert (
        client.put(
            f"{BASE}/{unknown_id}", json={"name": "ghost"}, headers=admin_headers
        ).status_code
        == 404
    )
    assert (
        client.put(
            f"{BASE}/{unknown_id}/arrangement",
            json={"items": [{"id": tile_first}]},
            headers=admin_headers,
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
            BASE, json={"name": f"issue1323-intruder-{suffix}"}, headers=user_headers
        ).status_code
        == 403
    )
    assert (
        client.put(
            f"{BASE}/{entity_id}", json={"name": "intruder"}, headers=user_headers
        ).status_code
        == 403
    )
    assert (
        client.put(
            f"{BASE}/{entity_id}/arrangement",
            json={"items": [{"id": tile_second}, {"id": tile_first}]},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert client.delete(f"{BASE}/{entity_id}", headers=user_headers).status_code == 403
    assert _audit_logs_total() == before
    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, description"),
        ("update", "admin", "arrangement"),
    ]
    assert _audit_log_count(entity_id) == 3

    # A non-admin may still read, and no token is still refused.
    listing = client.get(BASE, headers=user_headers)
    assert listing.status_code == 200, listing.text
    assert any(row["id"] == entity_id for row in listing.json())
    got = client.get(f"{BASE}/{entity_id}", headers=user_headers)
    assert got.status_code == 200, got.text
    assert got.json()["id"] == entity_id
    assert client.get(BASE).status_code == 401
    assert client.get(f"{BASE}/{entity_id}").status_code == 401

    # ------------------------------------------------------------------
    # Delete: create, update, arrangement, delete — the last with no
    # detail — and four audit_log rows; the tiles are gone.
    # ------------------------------------------------------------------
    dele = client.delete(f"{BASE}/{entity_id}", headers=admin_headers)
    assert dele.status_code == 204, dele.text
    assert _tiles_for(client, admin_headers, entity_id) == []

    assert _audit_logs_rows(entity_id) == [
        ("create", "admin", None),
        ("update", "admin", "name, description"),
        ("update", "admin", "arrangement"),
        ("delete", "admin", None),
    ]
    assert _audit_log_count(entity_id) == 4

    view = client.get(
        "/api/audit",
        params={"entity_type": ENTITY_TYPE, "limit": 100},
        headers=admin_headers,
    )
    assert view.status_code == 200, view.text
    events = [event for event in view.json() if event["entity_id"] == entity_id]
    assert len(events) == 4
    assert all(event["actor_sub"] == "admin" for event in events)
    assert sorted(event["action"] for event in events) == [
        "create",
        "delete",
        "update",
        "update",
    ]

    # ------------------------------------------------------------------
    # One transaction: with record_audit raised, every write fails and
    # none of them lands.
    # ------------------------------------------------------------------
    second_name = f"issue1323-second-{suffix}"
    second = client.post(BASE, json={"name": second_name}, headers=admin_headers)
    assert second.status_code == 201, second.text
    second_id = second.json()["id"]
    assert second.json()["description"] is None
    second_first = _make_tile(
        client, admin_headers, second_id, f"second-first-{suffix}", 1
    )
    second_second = _make_tile(
        client, admin_headers, second_id, f"second-second-{suffix}", 2
    )
    assert _audit_logs_rows(second_id) == [("create", "admin", None)]
    assert _audit_log_count(second_id) == 1

    def _boom(*args, **kwargs):
        raise RuntimeError("the audit write is down")

    monkeypatch.setattr(dashboards_repo, "record_audit", _boom)

    third_name = f"issue1323-doomed-{suffix}"
    try:
        doomed = client.post(BASE, json={"name": third_name}, headers=admin_headers)
    except Exception:
        doomed = None
    _write_fails(doomed)
    listing = client.get(BASE, headers=admin_headers)
    assert listing.status_code == 200, listing.text
    assert all(row["name"] != third_name for row in listing.json())

    try:
        cyc = client.put(
            f"{BASE}/{second_id}",
            json={"description": "doomed"},
            headers=admin_headers,
        )
    except Exception:
        cyc = None
    _write_fails(cyc)
    got = client.get(f"{BASE}/{second_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json()["description"] is None  # left unset

    try:
        arranged = client.put(
            f"{BASE}/{second_id}/arrangement",
            json={"items": [{"id": second_second}, {"id": second_first}]},
            headers=admin_headers,
        )
    except Exception:
        arranged = None
    _write_fails(arranged)
    by_id = {row["id"]: row for row in _tiles_for(client, admin_headers, second_id)}
    assert by_id[second_first]["position"] == 1
    assert by_id[second_second]["position"] == 2

    try:
        dele = client.delete(f"{BASE}/{second_id}", headers=admin_headers)
    except Exception:
        dele = None
    _write_fails(dele)
    got = client.get(f"{BASE}/{second_id}", headers=admin_headers)
    assert got.status_code == 200, got.text  # still in place
    assert {row["id"] for row in _tiles_for(client, admin_headers, second_id)} == {
        second_first,
        second_second,
    }
    assert _audit_logs_rows(second_id) == [("create", "admin", None)]
    assert _audit_log_count(second_id) == 1
