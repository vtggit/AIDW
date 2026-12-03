"""RetentionRun API read-route tests (real Postgres)."""

import psycopg2
import pytest

from app.repositories.retention_runs_postgres_repository import (
    RetentionRunPostgresRepository,
)


def test_retention_run_list_unauthenticated_returns_401(client):
    assert client.get("/api/retention-runs").status_code == 401


def test_retention_run_write_routes_answer_405(client, admin_headers, user_headers):
    """The write routes are gone: POST to the list and PUT and DELETE to an id
    answer 405 for an admin and for a non-admin alike."""
    for headers in (admin_headers, user_headers):
        assert (
            client.post(
                "/api/retention-runs", json={"name": "x"}, headers=headers
            ).status_code
            == 405
        )
        assert (
            client.put(
                "/api/retention-runs/nope", json={"name": "x"}, headers=headers
            ).status_code
            == 405
        )
        assert (
            client.delete("/api/retention-runs/nope", headers=headers).status_code
            == 405
        )


def test_retention_run_list_non_admin_returns_403(client, user_headers):
    assert client.get("/api/retention-runs", headers=user_headers).status_code == 403


def test_retention_run_get_non_admin_returns_403(client, user_headers):
    assert (
        client.get("/api/retention-runs/nope", headers=user_headers).status_code == 403
    )


def test_retention_runs_read_round_trip(client, admin_headers):
    """Read routes: the repository-seeded run reads back through get and list,
    and an unknown id answers 404."""
    repo = RetentionRunPostgresRepository()
    seeded = repo.create({"name": "v1", "status": "pending", "trigger": "manual"})
    entity_id = seeded["id"]
    try:
        got = client.get(f"/api/retention-runs/{entity_id}", headers=admin_headers)
        assert got.status_code == 200, got.text
        body = got.json()
        assert body["id"] == entity_id
        assert body["name"] == "v1"
        assert body["status"] == "pending"
        assert body["trigger"] == "manual"
        listing = client.get("/api/retention-runs", headers=admin_headers)
        assert listing.status_code == 200, listing.text
        assert any(x["id"] == entity_id for x in listing.json())
        assert (
            client.get("/api/retention-runs/nope", headers=admin_headers).status_code
            == 404
        )
    finally:
        repo.delete(entity_id)


def test_retention_run_out_of_enum_values_rejected():
    """status and trigger are CHECK-constrained — an out-of-enum value must not
    persist."""
    repo = RetentionRunPostgresRepository()
    with pytest.raises(psycopg2.Error):
        repo.create({"name": "bad-enum", "status": "invalid-value"})
    with pytest.raises(psycopg2.Error):
        repo.create({"name": "bad-enum", "trigger": "invalid-value"})


def test_retention_runs_read_routes_roles(client, admin_headers, user_headers):
    """Read routes are admin-only: 401 without a token, 403 for a non-admin,
    200 for an admin with the seeded row and the unchanged response shape."""
    repo = RetentionRunPostgresRepository()
    seeded = repo.create(
        {
            "name": "v1",
            "status": "pending",
            "trigger": "manual",
        }
    )
    entity_id = seeded["id"]

    assert client.get("/api/retention-runs").status_code == 401
    assert client.get(f"/api/retention-runs/{entity_id}").status_code == 401
    assert client.get("/api/retention-runs", headers=user_headers).status_code == 403
    assert (
        client.get(f"/api/retention-runs/{entity_id}", headers=user_headers).status_code
        == 403
    )

    listing = client.get("/api/retention-runs", headers=admin_headers)
    assert listing.status_code == 200
    row = next(x for x in listing.json() if x["id"] == entity_id)
    got = client.get(f"/api/retention-runs/{entity_id}", headers=admin_headers)
    assert got.status_code == 200
    body = got.json()
    assert body["id"] == entity_id
    assert body["name"] == seeded["name"]
    assert row == body
    assert set(body) == {
        "id",
        "name",
        "status",
        "trigger",
        "policy_id",
        "error_detail",
        "records_purged",
        "records_anonymized",
        "created_at",
        "updated_at",
    }
