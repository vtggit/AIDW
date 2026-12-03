"""Issue #911 — reading the audit trail takes the admin role.

Proves the acceptance criteria against the live API and the real
Postgres:

* a row recorded with record_audit answers 200 to
  GET /api/audit-logs/{id} for an admin (actor arph-actor) and is in
  the listing;
* a non-admin (role 'user') gets 403 for the listing and the row, and
* GET /api/audit-logs without a token answers 401.

Identity (per task): the criteria concern roles, so the proof also runs
as a non-admin (role 'user') — the backend equivalent of booting the
audit-logs page the production way for that identity (the token in the
URL hash, /api/auth/config and /api/auth/me resolved to that user): the
identity resolves (the roles answer ["user"]), and the admin-only reads
answer 403 for it.
"""

from app.audit.recorder import record_audit
from app.db.connection import get_cursor


def test_issue911_freeform(client, admin_headers, user_headers):
    with get_cursor() as cur:
        entity_id = record_audit(
            cur, "arph-actor", "create", "widget", "w-1", detail="d"
        )

    # ------------------------------------------------------------------
    # Admin pass: the row reads by id and is in the listing.
    # ------------------------------------------------------------------
    got = client.get(f"/api/audit-logs/{entity_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    row = got.json()
    assert row["id"] == entity_id
    assert row["actor"] == "arph-actor"

    listing = client.get("/api/audit-logs", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    assert any(x["id"] == entity_id for x in listing.json())

    # ------------------------------------------------------------------
    # Viewer pass (role 'user') — the identity resolves, and the
    # admin-only reads answer 403 for it.
    # ------------------------------------------------------------------
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]

    assert client.get("/api/audit-logs", headers=user_headers).status_code == 403
    assert (
        client.get(f"/api/audit-logs/{entity_id}", headers=user_headers).status_code
        == 403
    )

    # Unauthenticated: the listing requires a token.
    assert client.get("/api/audit-logs").status_code == 401
