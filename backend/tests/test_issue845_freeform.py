"""Issue #845 — the suppression-entries and delta-cursors APIs are read-only.

Proves the acceptance criteria against the live API, for each of the two
lists:

* the listing answers 200 for an admin, and a row seeded in the database
  through the module's repository reads back through GET /{id} with the
  same id;
* POST to the list, and PUT and DELETE to /{id} — each with a JSON body —
  answer 405 for an admin: the write routes are gone, not merely
  role-gated.

Identity (per task): the criteria concern roles, so the proof also runs
as a non-admin (role 'user') — the backend equivalent of booting the
pages the production way for that identity (the token in the URL hash,
/api/auth/config and /api/auth/me resolved to that user): the identity
resolves, the pages still render (the reads answer 200), and the
admin-only controls are absent — the write methods no longer exist at
all, so they answer 405.
"""

from app.repositories.delta_cursors_postgres_repository import (
    DeltaCursorPostgresRepository,
)
from app.repositories.suppression_entries_postgres_repository import (
    SuppressionEntryPostgresRepository,
)


def test_issue845_freeform(client, admin_headers, user_headers):
    # ------------------------------------------------------------------
    # Viewer pass (role 'user') — the pages still render for the
    # non-admin: the identity resolves, the listings answer 200, and the
    # seeded rows read back by id.
    # ------------------------------------------------------------------
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]

    seeded_by_list = {
        "/api/suppression-entries": SuppressionEntryPostgresRepository().create(
            {"name": "issue845-seed", "key_hash": "issue845-seed"}
        ),
        "/api/delta-cursors": DeltaCursorPostgresRepository().create(
            {"name": "issue845-seed", "cursor_kind": "timestamp"}
        ),
    }

    for base, seeded in seeded_by_list.items():
        listing = client.get(base, headers=user_headers)
        assert listing.status_code == 200, listing.text
        assert any(x["id"] == seeded["id"] for x in listing.json())

        got = client.get(f"{base}/{seeded['id']}", headers=user_headers)
        assert got.status_code == 200, got.text
        assert got.json()["id"] == seeded["id"]

    # ------------------------------------------------------------------
    # Admin pass: the listing answers 200, the seeded row reads back with
    # the same id, and every write method is gone — 405, with a JSON body
    # on each, so no handler ever runs.
    # ------------------------------------------------------------------
    for base, seeded in seeded_by_list.items():
        listing = client.get(base, headers=admin_headers)
        assert listing.status_code == 200, listing.text
        assert any(x["id"] == seeded["id"] for x in listing.json())

        entity_id = seeded["id"]
        got = client.get(f"{base}/{entity_id}", headers=admin_headers)
        assert got.status_code == 200, got.text
        assert got.json()["id"] == entity_id

        post = client.post(base, json={"name": "x"}, headers=admin_headers)
        assert post.status_code == 405, post.text
        put = client.put(
            f"{base}/{entity_id}", json={"name": "x"}, headers=admin_headers
        )
        assert put.status_code == 405, put.text
        dele = client.request(
            "DELETE",
            f"{base}/{entity_id}",
            json={"x": 1},
            headers=admin_headers,
        )
        assert dele.status_code == 405, dele.text

    # ------------------------------------------------------------------
    # Review pins: the delta-cursors update 405 is proven with the
    # update method itself — an admin PUT to the seeded id with a JSON
    # body — and the answer is a route-level method-not-allowed, not a
    # 404 or a role answer.
    # ------------------------------------------------------------------
    cursor_id = seeded_by_list["/api/delta-cursors"]["id"]
    upd = client.put(
        f"/api/delta-cursors/{cursor_id}",
        json={"cursor_value": "v"},
        headers=admin_headers,
    )
    assert upd.status_code == 405, upd.text
    assert upd.json()["detail"] == "Method Not Allowed"
