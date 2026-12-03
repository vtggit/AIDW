"""Run API read tests (real Postgres). Run rows are written by the ingest executor, so the
router keeps only the list and get routes; the former write routes answer 405."""

from app.repositories.runs_postgres_repository import RunPostgresRepository


def test_run_list_unauthenticated_returns_401(client):
    assert client.get("/api/runs").status_code == 401


def test_runs_write_routes_answer_405(client, admin_headers, user_headers):
    """POST to the list and PUT/DELETE to <list>/nope answer 405 for an admin and a
    non-admin alike."""
    for headers in (admin_headers, user_headers):
        assert (
            client.post("/api/runs", json={"name": "x"}, headers=headers).status_code
            == 405
        )
        assert (
            client.put(
                "/api/runs/nope", json={"name": "x"}, headers=headers
            ).status_code
            == 405
        )
        assert client.delete("/api/runs/nope", headers=headers).status_code == 405


def test_runs_read(client, admin_headers, user_headers):
    """A row seeded through the repository reads back via get and list; an unknown id
    answers 404."""
    repo = RunPostgresRepository()
    created = repo.create(
        {
            "name": "nightly",
            "status": "pending",
            "trigger": "scheduled",
            "started_at": "2026-07-07T00:00:00+00:00",
            "rows_read": 10,
            "rows_written": 9,
        }
    )
    entity_id = created["id"]
    try:
        assert created["status"] == "pending" and created["trigger"] == "scheduled"
        assert created["rows_read"] == 10 and created["rows_written"] == 9
        assert created["started_at"].startswith("2026-07-07T00:00:00")
        got = client.get(f"/api/runs/{entity_id}", headers=user_headers)
        assert got.status_code == 200 and got.json()["id"] == entity_id
        listing = client.get("/api/runs", headers=user_headers)
        assert any(x["id"] == entity_id for x in listing.json())
        assert (
            client.get("/api/runs/no-such-run", headers=admin_headers).status_code
            == 404
        )
    finally:
        repo.delete(entity_id)
