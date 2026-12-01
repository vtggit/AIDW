"""Issue #846 — the deletion-requests intake takes intake fields only, and
the update/delete routes are gone.

Proves the acceptance criteria against the live API:

* a dataset created through POST /api/datasets, and a request filed with
  name, that dataset_id, subject_key "S-1" and a reason answers 201 with
  status "received", verified_by null and records_deleted null (every
  workflow field empty);
* the same POST with any one of {"status": "completed"},
  {"verified_by": "x"}, {"records_deleted": 5} or
  {"completed_at": "2026-01-01"} added answers 422, and the admin's list
  of requests does not grow;
* PUT and DELETE /api/deletion-requests/{id}, each with a JSON body,
  answer 405 for an admin, and the request still reads status "received";
* POST /api/deletion-requests/{id}/reject answers 200 with status
  "rejected".

Identity (per task): the criteria concern roles, so the proof also runs
as a non-admin (role 'user') — the backend equivalent of booting the
deletion-requests page the production way for that identity (the token in
the URL hash, /api/auth/config and /api/auth/me resolved to that user):
the identity resolves, the page still answers (the admin-only reads stay
403 for the viewer, as before), and the admin-only write controls are
absent — PUT and DELETE no longer exist at all, so they answer 405 even
for the viewer.
"""


def test_issue846_freeform(client, admin_headers, user_headers):
    # ------------------------------------------------------------------
    # Admin pass
    # ------------------------------------------------------------------
    ds = client.post(
        "/api/datasets", json={"name": "issue846-ds"}, headers=admin_headers
    )
    assert ds.status_code == 201, ds.text
    dataset_id = ds.json()["id"]

    intake = {
        "name": "erase S-1",
        "dataset_id": dataset_id,
        "subject_key": "S-1",
        "reason": "subject asked to be erased",
    }
    r = client.post("/api/deletion-requests", json=intake, headers=admin_headers)
    assert r.status_code == 201, r.text
    created = r.json()
    entity_id = created["id"]
    assert created["status"] == "received"
    assert created["verified_by"] is None
    assert created["records_deleted"] is None
    assert created["subject_key_hash"] is None
    assert created["error_detail"] is None
    assert created["attempts"] is None
    assert created["profiles_cleared"] is None
    assert created["verified_at"] is None
    assert created["completed_at"] is None

    # Any workflow field in the body is rejected, and nothing is stored.
    for extra in (
        {"status": "completed"},
        {"verified_by": "x"},
        {"records_deleted": 5},
        {"completed_at": "2026-01-01"},
    ):
        denied = client.post(
            "/api/deletion-requests", json={**intake, **extra}, headers=admin_headers
        )
        assert denied.status_code == 422, denied.text
        listing = client.get("/api/deletion-requests", headers=admin_headers)
        assert len(listing.json()) == 1

    # The write routes are gone: PUT and DELETE answer 405, with a JSON
    # body on each, so no handler ever runs.
    upd = client.put(
        f"/api/deletion-requests/{entity_id}",
        json={"name": "n2"},
        headers=admin_headers,
    )
    assert upd.status_code == 405, upd.text
    dele = client.request(
        "DELETE",
        f"/api/deletion-requests/{entity_id}",
        json={"x": 1},
        headers=admin_headers,
    )
    assert dele.status_code == 405, dele.text

    # The request still reads the same, status "received".
    got = client.get(f"/api/deletion-requests/{entity_id}", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json() == created
    assert got.json()["status"] == "received"

    # The reject route is untouched.
    rejected = client.post(
        f"/api/deletion-requests/{entity_id}/reject", headers=admin_headers
    )
    assert rejected.status_code == 200, rejected.text
    assert rejected.json()["status"] == "rejected"

    # ------------------------------------------------------------------
    # Viewer pass (role 'user') — the identity resolves, the page still
    # answers (the admin-only reads stay 403, as before), and the
    # admin-only write controls are absent: PUT and DELETE no longer
    # exist at all, so they answer 405 even for the viewer.
    # ------------------------------------------------------------------
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]

    listing = client.get("/api/deletion-requests", headers=user_headers)
    assert listing.status_code == 403
    got = client.get(f"/api/deletion-requests/{entity_id}", headers=user_headers)
    assert got.status_code == 403

    put = client.put(
        f"/api/deletion-requests/{entity_id}", json={"name": "x"}, headers=user_headers
    )
    assert put.status_code == 405, put.text
    dele = client.request(
        "DELETE",
        f"/api/deletion-requests/{entity_id}",
        json={"x": 1},
        headers=user_headers,
    )
    assert dele.status_code == 405, dele.text

    # The viewer's 405s touched nothing: the request still reads, for an
    # admin, with status "rejected".
    still = client.get(f"/api/deletion-requests/{entity_id}", headers=admin_headers)
    assert still.status_code == 200, still.text
    assert still.json()["status"] == "rejected"
