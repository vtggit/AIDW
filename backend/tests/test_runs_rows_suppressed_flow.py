"""Field-flow test — rows_suppressed round-trips through the runs API."""

from app.repositories.runs_postgres_repository import RunPostgresRepository


def test_runs_rows_suppressed_round_trips(client, admin_headers):
    repo = RunPostgresRepository()
    _id = repo.create({"name": "test", "rows_suppressed": 7})["id"]
    try:
        listing = client.get("/api/runs", headers=admin_headers)
        assert listing.status_code == 200, listing.text
        row = next((r for r in listing.json() if r.get("id") == _id), None)
        assert row is not None, "created record not found in list"
        assert row.get("rows_suppressed") == 7
    finally:
        repo.delete(_id)
