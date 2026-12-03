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
    seq = client.post("/api/load-sequences", json={"name": "v1"}, headers=admin_headers)
    assert seq.status_code == 201
    sequence_id = seq.json()["id"]
    pipeline = client.post("/api/pipelines", json={"name": "v1"}, headers=admin_headers)
    assert pipeline.status_code == 201
    pipeline_id = pipeline.json()["id"]
    step = client.post(
        "/api/sequence-steps",
        json={
            "name": "v1",
            "sequence_id": sequence_id,
            "pipeline_id": pipeline_id,
        },
        headers=admin_headers,
    )
    assert step.status_code == 201
    step_id = step.json()["id"]
    run = client.post(
        "/api/sequence-runs",
        json={"name": "v1", "sequence_id": sequence_id},
        headers=admin_headers,
    )
    assert run.status_code == 201
    run_id = run.json()["id"]
    repo = SequenceRunStepPostgresRepository()
    created = repo.create(
        {
            "name": "v1",
            "run_id": run_id,
            "step_id": step_id,
            "status": "pending",
            "started_at": "2026-01-02T03:04:05+00:00",
            "finished_at": "2026-01-02T03:14:05+00:00",
        }
    )
    entity_id = created["id"]
    try:
        assert created["name"] == "v1"
        assert created["run_id"] == run_id
        assert created["step_id"] == step_id
        assert created["status"] == "pending"
        assert created["started_at"] == "2026-01-02T03:04:05+00:00"
        assert created["finished_at"] == "2026-01-02T03:14:05+00:00"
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
