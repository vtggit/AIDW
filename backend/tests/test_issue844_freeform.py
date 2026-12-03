"""Issue #844 — the audit-logs API is read-only.

Proves the acceptance criteria against the live API:

* a row seeded in the database through record_audit answers 200 to
  GET /api/audit-logs/{id} for an admin, and is in the listing; a
  non-admin gets 403 for the row and the listing;
* POST /api/audit-logs and PUT and DELETE /api/audit-logs/{id} — each
  with a JSON body — answer 405 for an admin: the write routes are gone,
  not merely role-gated;
* the row still reads the same afterwards, and
  GET /api/audit-logs without a token answers 401.

Identity (per task): the criteria concern roles, so the proof also runs
as a non-admin (role 'user') — the backend equivalent of booting the
audit-logs page the production way for that identity (the token in the
URL hash, /api/auth/config and /api/auth/me resolved to that user): the
identity resolves, the admin-only reads answer 403 for it, and the
admin-only controls are absent — the write methods no longer exist at
all, so they answer 405.
"""

from app.audit.recorder import record_audit
from app.db.connection import get_cursor


def test_issue844_freeform(client, admin_headers, user_headers):
    with get_cursor() as cur:
        entity_id = record_audit(
            cur, "issue844", "create", "widget", "issue844-entity", detail="d"
        )

    # ------------------------------------------------------------------
    # The row reads by id and in the listing for an admin; the viewer
    # (role 'user') resolves, and gets 403 for the row and the listing.
    # ------------------------------------------------------------------
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]

    got = client.get(f"/api/audit-logs/{entity_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    row = got.json()
    assert row["id"] == entity_id

    # reading the audit trail takes the admin role
    assert client.get("/api/audit-logs", headers=user_headers).status_code == 403
    assert (
        client.get(f"/api/audit-logs/{entity_id}", headers=user_headers).status_code
        == 403
    )

    listing = client.get("/api/audit-logs", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    assert any(x["id"] == entity_id for x in listing.json())

    # ------------------------------------------------------------------
    # Admin pass: every write method is gone — 405, with a JSON body on
    # each, so no handler ever runs.
    # ------------------------------------------------------------------
    post = client.post("/api/audit-logs", json={"name": "x"}, headers=admin_headers)
    assert post.status_code == 405, post.text
    put = client.put(
        f"/api/audit-logs/{entity_id}", json={"name": "x"}, headers=admin_headers
    )
    assert put.status_code == 405, put.text
    dele = client.request(
        "DELETE",
        f"/api/audit-logs/{entity_id}",
        json={"x": 1},
        headers=admin_headers,
    )
    assert dele.status_code == 405, dele.text

    # The row still reads the same afterwards.
    after = client.get(f"/api/audit-logs/{entity_id}", headers=admin_headers)
    assert after.status_code == 200, after.text
    assert after.json() == row

    # Unauthenticated: the listing still requires a token.
    assert client.get("/api/audit-logs").status_code == 401
