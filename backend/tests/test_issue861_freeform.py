"""Issue #861 — the audit-logs service, repository and models are read-only.

Proves the acceptance criteria against the live API and the real
Postgres:

* the write methods and write models are gone from the Python layers
  (checked with hasattr);
* the database CHECK on ``action`` rejects an out-of-enum value at the
  SQL level — an insert straight through get_cursor() raises
  CheckViolation and leaves no row;
* a row written by record_audit reads back through
  GET /api/audit-logs/{id} with the same actor, action, entity type,
  entity id and detail, and is in the listing.

Identity (per task): the criteria concern roles, so the proof also runs
as a non-admin (role 'user') — the backend equivalent of booting the
audit-logs page the production way for that identity (the token in the
URL hash, /api/auth/config and /api/auth/me resolved to that user): the
identity resolves, the admin-only reads answer 403 for it, and the
admin-only controls are absent — the write methods no longer exist at
all.
"""

import psycopg2
import pytest

from app.audit.recorder import record_audit
from app.db.connection import get_cursor
from app.models import audit_logs as audit_models
from app.repositories.audit_logs_postgres_repository import AuditLogPostgresRepository
from app.services.audit_logs_service import AuditLogService


def test_issue861_freeform(client, admin_headers, user_headers):
    # ------------------------------------------------------------------
    # The write surface is gone from the Python layers.
    # ------------------------------------------------------------------
    assert not hasattr(AuditLogService, "create_audit_log")
    assert not hasattr(AuditLogService, "update_audit_log")
    assert not hasattr(AuditLogService, "delete_audit_log")
    assert not hasattr(AuditLogPostgresRepository, "create")
    assert not hasattr(AuditLogPostgresRepository, "update")
    assert not hasattr(AuditLogPostgresRepository, "delete")
    assert not hasattr(audit_models, "AuditLogCreate")
    assert not hasattr(audit_models, "AuditLogUpdate")

    # ------------------------------------------------------------------
    # The CHECK on action is enforced by the database itself: an
    # out-of-enum value fails at the SQL level and leaves no row.
    # ------------------------------------------------------------------
    with pytest.raises(psycopg2.errors.CheckViolation), get_cursor() as cur:
        cur.execute(
            "INSERT INTO audit_logs (id, name, actor, entity_type, entity_id, "
            "detail, action, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, now(), now())",
            (
                "issue861-bad",
                "bad-enum",
                "issue861",
                "widget",
                "issue861-entity",
                "d",
                "invalid-value",
            ),
        )
    with get_cursor() as cur:
        cur.execute(
            "SELECT count(*) AS n FROM audit_logs WHERE action = %s",
            ("invalid-value",),
        )
        assert cur.fetchone()["n"] == 0

    # ------------------------------------------------------------------
    # The row reads by id and in the listing for an admin; the viewer
    # (role 'user') resolves, and gets 403 for the row and the listing.
    # ------------------------------------------------------------------
    config = client.get("/api/auth/config", headers=user_headers)
    assert config.status_code == 200, config.text
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]

    with get_cursor() as cur:
        entity_id = record_audit(
            cur, "issue861", "create", "widget", "issue861-entity", detail="d"
        )

    got = client.get(f"/api/audit-logs/{entity_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    row = got.json()
    assert row["id"] == entity_id
    assert row["actor"] == "issue861"
    assert row["action"] == "create"
    assert row["entity_type"] == "widget"
    assert row["entity_id"] == "issue861-entity"
    assert row["detail"] == "d"

    # reading the audit trail takes the admin role
    assert client.get("/api/audit-logs", headers=user_headers).status_code == 403
    assert (
        client.get(f"/api/audit-logs/{entity_id}", headers=user_headers).status_code
        == 403
    )

    listing = client.get("/api/audit-logs", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    assert any(x["id"] == entity_id for x in listing.json())
