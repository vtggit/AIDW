"""SequenceRunStep API read tests (real Postgres). Step rows are written by the sequence
execution service, so the router keeps only the list and get routes; the write routes
answer 405."""

from app.repositories.sequence_run_steps_postgres_repository import (
    SequenceRunStepPostgresRepository,
)


def test_sequence_run_step_list_unauthenticated_returns_401(client):
    assert client.get("/api/sequence-run-steps").status_code == 401


def test_sequence_run_steps_write_routes_answer_405(
    client, admin_headers, user_headers
):
    """POST to the list and PUT/DELETE to <list>/nope answer 405 for an admin and a
    non-admin alike."""
    for headers in (admin_headers, user_headers):
        assert (
            client.post(
                "/api/sequence-run-steps", json={"name": "x"}, headers=headers
            ).status_code
            == 405
        )
        assert (
            client.put(
                "/api/sequence-run-steps/nope", json={"name": "x"}, headers=headers
            ).status_code
            == 405
        )
        assert (
            client.delete("/api/sequence-run-steps/nope", headers=headers).status_code
            == 405
        )


def test_sequence_run_steps_read(client, admin_headers, user_headers):
    """A row seeded through the repository reads back via get and list; an unknown id
    answers 404."""
    repo = SequenceRunStepPostgresRepository()
    created = repo.create(
        {
            "name": "v1",
            "run_id": "v1",
            "step_id": "v1",
            "status": "v1",
            "started_at": "v1",
            "finished_at": "v1",
        }
    )
    entity_id = created["id"]
    try:
        assert created["name"] == "v1"
        assert created["run_id"] == "v1"
        assert created["step_id"] == "v1"
        assert created["status"] == "v1"
        assert created["started_at"] == "v1"
        assert created["finished_at"] == "v1"
        got = client.get(f"/api/sequence-run-steps/{entity_id}", headers=user_headers)
        assert got.status_code == 200 and got.json()["id"] == entity_id
        listing = client.get("/api/sequence-run-steps", headers=user_headers)
        assert any(x["id"] == entity_id for x in listing.json())
        assert (
            client.get(
                "/api/sequence-run-steps/no-such-step", headers=admin_headers
            ).status_code
            == 404
        )
    finally:
        repo.delete(entity_id)
