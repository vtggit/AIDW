"""DiscoveryRun API read-route tests (real Postgres)."""

from app.repositories.discovery_runs_postgres_repository import (
    DiscoveryRunPostgresRepository,
)


def test_discovery_run_list_unauthenticated_returns_401(client):
    assert client.get("/api/discovery-runs").status_code == 401


def test_discovery_run_write_routes_answer_405(client, admin_headers, user_headers):
    """Create (with or without a name), update and delete answer 405 for admin and non-admin."""
    for headers in (admin_headers, user_headers):
        assert (
            client.post("/api/discovery-runs", json={}, headers=headers).status_code
            == 405
        )
        assert (
            client.post(
                "/api/discovery-runs", json={"name": "x"}, headers=headers
            ).status_code
            == 405
        )
        assert (
            client.put(
                "/api/discovery-runs/nope", json={"name": "x"}, headers=headers
            ).status_code
            == 405
        )
        assert (
            client.delete("/api/discovery-runs/nope", headers=headers).status_code
            == 405
        )


def test_discovery_runs_crud(client, admin_headers, user_headers):
    """Read round-trip: a run seeded through the repository reads back through get and list."""
    repository = DiscoveryRunPostgresRepository()
    entity_id = repository.create(
        {"name": "v1", "status": "running", "trigger": "manual"}
    )["id"]
    try:
        got = client.get(f"/api/discovery-runs/{entity_id}", headers=user_headers)
        assert got.status_code == 200, got.text
        row = got.json()
        assert row["id"] == entity_id
        assert row["name"] == "v1"
        assert row["status"] == "running"
        assert row["trigger"] == "manual"
        listing = client.get("/api/discovery-runs", headers=user_headers)
        assert listing.status_code == 200, listing.text
        assert any(x["id"] == entity_id for x in listing.json())
        assert (
            client.get("/api/discovery-runs/nope", headers=admin_headers).status_code
            == 404
        )
    finally:
        repository.delete(entity_id)
