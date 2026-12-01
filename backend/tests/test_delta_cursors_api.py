"""DeltaCursor API tests (real Postgres).

The routes are read-only: POST, PUT and DELETE no longer exist, so they
answer 405 for anyone, admin included.
"""

from app.repositories.delta_cursors_postgres_repository import (
    DeltaCursorPostgresRepository,
)


def test_delta_cursor_list_unauthenticated_returns_401(client):
    assert client.get("/api/delta-cursors").status_code == 401


def test_delta_cursor_create_returns_405(client, admin_headers):
    r = client.post("/api/delta-cursors", json={}, headers=admin_headers)
    assert r.status_code == 405


def test_delta_cursor_create_non_admin_returns_405(client, user_headers):
    assert (
        client.post(
            "/api/delta-cursors", json={"name": "x"}, headers=user_headers
        ).status_code
        == 405
    )


def test_delta_cursor_update_returns_405(client, admin_headers):
    r = client.put(
        "/api/delta-cursors/nope",
        json={"cursor_value": "v"},
        headers=admin_headers,
    )
    assert r.status_code == 405


def test_delta_cursor_update_non_admin_returns_405(client, user_headers):
    assert (
        client.put(
            "/api/delta-cursors/nope",
            json={"cursor_value": "v"},
            headers=user_headers,
        ).status_code
        == 405
    )


def test_delta_cursor_delete_returns_405(client, admin_headers):
    assert (
        client.delete("/api/delta-cursors/nope", headers=admin_headers).status_code
        == 405
    )


def test_delta_cursor_delete_non_admin_returns_405(client, user_headers):
    assert (
        client.delete("/api/delta-cursors/nope", headers=user_headers).status_code
        == 405
    )


def test_delta_cursors_read(client, admin_headers, user_headers):
    """A row seeded through the repository: a non-admin reads it by id and in the
    listing; PUT and DELETE answer 405 for an admin and the row reads the same
    afterwards."""
    seeded = DeltaCursorPostgresRepository().create(
        {"name": "orders-cursor", "cursor_kind": "timestamp"}
    )
    entity_id = seeded["id"]
    got = client.get(f"/api/delta-cursors/{entity_id}", headers=user_headers)
    assert got.status_code == 200 and got.json()["id"] == entity_id
    row = got.json()
    assert row["cursor_kind"] == "timestamp"
    assert row["cursor_value"] is None
    listing = client.get("/api/delta-cursors", headers=user_headers)
    assert listing.status_code == 200
    assert any(x["id"] == entity_id for x in listing.json())
    upd = client.put(
        f"/api/delta-cursors/{entity_id}",
        json={"cursor_value": "2026-01-01T00:00:00Z", "cursor_kind": "string"},
        headers=admin_headers,
    )
    assert upd.status_code == 405
    dele = client.delete(f"/api/delta-cursors/{entity_id}", headers=admin_headers)
    assert dele.status_code == 405
    after = client.get(f"/api/delta-cursors/{entity_id}", headers=user_headers)
    assert after.status_code == 200 and after.json() == row
    listing = client.get("/api/delta-cursors", headers=user_headers)
    assert any(x["id"] == entity_id for x in listing.json())
