"""Field-flow test — error_detail round-trips through the retention_runs read routes."""

from app.repositories.retention_runs_postgres_repository import (
    RetentionRunPostgresRepository,
)


def test_retention_runs_error_detail_round_trips(client, admin_headers):
    body = {"name": "test"}
    body["error_detail"] = "high"
    created = RetentionRunPostgresRepository().create(body)
    _id = created["id"]
    listing = client.get("/api/retention-runs", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    row = next((r for r in listing.json() if r.get("id") == _id), None)
    assert row is not None, "created record not found in list"
    assert row.get("error_detail") == "high"
