"""AuditLog API tests (real Postgres).

The routes are read-only: POST, PUT and DELETE no longer exist, so they
answer 405 for anyone, admin included.
"""

import psycopg2
import pytest

from app.audit.recorder import record_audit
from app.db.connection import get_cursor


def test_audit_log_list_unauthenticated_returns_401(client):
    assert client.get("/api/audit-logs").status_code == 401


def test_audit_log_create_returns_405(client, admin_headers):
    r = client.post("/api/audit-logs", json={}, headers=admin_headers)
    assert r.status_code == 405


def test_audit_log_create_non_admin_returns_405(client, user_headers):
    assert (
        client.post(
            "/api/audit-logs", json={"name": "x"}, headers=user_headers
        ).status_code
        == 405
    )


def test_audit_log_update_non_admin_returns_405(client, user_headers):
    assert (
        client.put(
            "/api/audit-logs/nope", json={"name": "x"}, headers=user_headers
        ).status_code
        == 405
    )


def test_audit_log_delete_non_admin_returns_405(client, user_headers):
    assert (
        client.delete("/api/audit-logs/nope", headers=user_headers).status_code == 405
    )


def test_audit_log_crud(client, admin_headers, user_headers):
    """A row seeded in the database: an admin reads it by id and in the
    listing, and a non-admin gets 403 for both; PUT and DELETE answer 405
    for an admin and the row reads the same afterwards."""
    with get_cursor() as cur:
        entity_id = record_audit(cur, "v1", "create", "widget", "v1", detail="v1")
    got = client.get(f"/api/audit-logs/{entity_id}", headers=admin_headers)
    assert got.status_code == 200 and got.json()["id"] == entity_id
    row = got.json()
    assert row["name"] == "create widget"
    assert row["actor"] == "v1"
    assert row["entity_type"] == "widget"
    assert row["entity_id"] == "v1"
    assert row["detail"] == "v1"
    assert row["action"] == "create"
    # reading the audit trail takes the admin role
    assert client.get("/api/audit-logs", headers=user_headers).status_code == 403
    assert (
        client.get(f"/api/audit-logs/{entity_id}", headers=user_headers).status_code
        == 403
    )
    listing = client.get("/api/audit-logs", headers=admin_headers)
    assert listing.status_code == 200
    assert any(x["id"] == entity_id for x in listing.json())
    upd = client.put(
        f"/api/audit-logs/{entity_id}",
        json={"name": "n2", "actor": "v2"},
        headers=admin_headers,
    )
    assert upd.status_code == 405
    dele = client.delete(f"/api/audit-logs/{entity_id}", headers=admin_headers)
    assert dele.status_code == 405
    after = client.get(f"/api/audit-logs/{entity_id}", headers=admin_headers)
    assert after.status_code == 200 and after.json() == row
    listing = client.get("/api/audit-logs", headers=admin_headers)
    assert any(x["id"] == entity_id for x in listing.json())


def test_audit_log_out_of_enum_action_rejected():
    """action is CHECK-constrained — an out-of-enum value must not persist."""
    with pytest.raises(psycopg2.errors.CheckViolation), get_cursor() as cur:
        cur.execute(
            "INSERT INTO audit_logs (id, name, actor, entity_type, entity_id, "
            "detail, action, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, now(), now())",
            (
                "bad-enum",
                "bad-enum",
                "issue861",
                "widget",
                "bad-enum",
                "v1",
                "invalid-value",
            ),
        )
    with get_cursor() as cur:
        cur.execute(
            "SELECT count(*) AS n FROM audit_logs WHERE action = %s",
            ("invalid-value",),
        )
        assert cur.fetchone()["n"] == 0
