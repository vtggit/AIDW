"""SuppressionEntry API tests (real Postgres).

The routes are read-only: POST, PUT and DELETE no longer exist, so they
answer 405 for anyone, admin included.
"""

from app.repositories.suppression_entries_postgres_repository import (
    SuppressionEntryPostgresRepository,
)


def test_suppression_entry_list_unauthenticated_returns_401(client):
    assert client.get("/api/suppression-entries").status_code == 401


def test_suppression_entry_create_returns_405(client, admin_headers):
    r = client.post("/api/suppression-entries", json={}, headers=admin_headers)
    assert r.status_code == 405


def test_suppression_entry_create_non_admin_returns_405(client, user_headers):
    assert (
        client.post(
            "/api/suppression-entries", json={"name": "x"}, headers=user_headers
        ).status_code
        == 405
    )


def test_suppression_entry_update_returns_405(client, admin_headers):
    assert (
        client.put(
            "/api/suppression-entries/nope",
            json={"name": "x"},
            headers=admin_headers,
        ).status_code
        == 405
    )


def test_suppression_entry_update_non_admin_returns_405(client, user_headers):
    assert (
        client.put(
            "/api/suppression-entries/nope", json={"name": "x"}, headers=user_headers
        ).status_code
        == 405
    )


def test_suppression_entry_delete_returns_405(client, admin_headers):
    assert (
        client.delete(
            "/api/suppression-entries/nope", headers=admin_headers
        ).status_code
        == 405
    )


def test_suppression_entry_delete_non_admin_returns_405(client, user_headers):
    assert (
        client.delete("/api/suppression-entries/nope", headers=user_headers).status_code
        == 405
    )


def test_suppression_entries_read(client, admin_headers, user_headers):
    """A row seeded through the repository: a non-admin reads it by id and in the
    listing; PUT and DELETE answer 405 for an admin and the row reads the same
    afterwards."""
    seeded = SuppressionEntryPostgresRepository().create(
        {"name": "v1", "key_hash": "v1"}
    )
    entity_id = seeded["id"]
    got = client.get(f"/api/suppression-entries/{entity_id}", headers=user_headers)
    assert got.status_code == 200 and got.json()["id"] == entity_id
    row = got.json()
    assert row["name"] == "v1"
    assert row["key_hash"] == "v1"
    listing = client.get("/api/suppression-entries", headers=user_headers)
    assert listing.status_code == 200
    assert any(x["id"] == entity_id for x in listing.json())
    upd = client.put(
        f"/api/suppression-entries/{entity_id}",
        json={"name": "n2", "key_hash": "v2"},
        headers=admin_headers,
    )
    assert upd.status_code == 405
    dele = client.delete(f"/api/suppression-entries/{entity_id}", headers=admin_headers)
    assert dele.status_code == 405
    after = client.get(f"/api/suppression-entries/{entity_id}", headers=user_headers)
    assert after.status_code == 200 and after.json() == row
    listing = client.get("/api/suppression-entries", headers=user_headers)
    assert any(x["id"] == entity_id for x in listing.json())
