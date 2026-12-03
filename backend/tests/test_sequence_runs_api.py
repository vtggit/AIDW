"""SequenceRun API tests (real Postgres). Sequence runs are created here and their execution
state is written by the sequence execution service, so the router keeps the list, create, get
and execute routes; update and delete answer 405."""

from app.repositories.sequence_runs_postgres_repository import (
    SequenceRunPostgresRepository,
)


def test_sequence_run_list_unauthenticated_returns_401(client):
    assert client.get("/api/sequence-runs").status_code == 401


def test_sequence_run_create_requires_name(client, admin_headers):
    r = client.post("/api/sequence-runs", json={}, headers=admin_headers)
    assert r.status_code in (400, 422)


def test_sequence_run_create_non_admin_returns_403(client, user_headers):
    assert (
        client.post(
            "/api/sequence-runs", json={"name": "x"}, headers=user_headers
        ).status_code
        == 403
    )


def test_sequence_runs_write_routes_answer_405(client, admin_headers, user_headers):
    """PUT and DELETE to <list>/nope answer 405 for an admin and a non-admin alike."""
    for headers in (admin_headers, user_headers):
        assert (
            client.put(
                "/api/sequence-runs/nope", json={"name": "x"}, headers=headers
            ).status_code
            == 405
        )
        assert (
            client.delete("/api/sequence-runs/nope", headers=headers).status_code == 405
        )


def test_sequence_runs_read(client, admin_headers, user_headers):
    """A run created through POST reads back via get and list; PUT and DELETE on it answer
    405."""
    seq = client.post("/api/load-sequences", json={"name": "v1"}, headers=admin_headers)
    assert seq.status_code == 201
    sequence_id = seq.json()["id"]
    r = client.post(
        "/api/sequence-runs",
        json={
            "name": "v1",
            "sequence_id": sequence_id,
            "status": "pending",
            "started_at": "2026-01-02T03:04:05+00:00",
            "finished_at": "2026-01-02T03:14:05+00:00",
        },
        headers=admin_headers,
    )
    assert r.status_code == 201
    created = r.json()
    entity_id = created["id"]
    try:
        assert created["name"] == "v1"
        assert created["sequence_id"] == sequence_id
        assert created["status"] == "pending"
        assert created["started_at"] == "2026-01-02T03:04:05+00:00"
        assert created["finished_at"] == "2026-01-02T03:14:05+00:00"
        got = client.get(f"/api/sequence-runs/{entity_id}", headers=user_headers)
        assert got.status_code == 200 and got.json()["id"] == entity_id
        listing = client.get("/api/sequence-runs", headers=user_headers)
        assert any(x["id"] == entity_id for x in listing.json())
        assert (
            client.put(
                f"/api/sequence-runs/{entity_id}",
                json={"name": "n2"},
                headers=admin_headers,
            ).status_code
            == 405
        )
        assert (
            client.delete(
                f"/api/sequence-runs/{entity_id}", headers=admin_headers
            ).status_code
            == 405
        )
    finally:
        SequenceRunPostgresRepository().delete(entity_id)
