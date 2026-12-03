"""Field-flow test — records_anonymized (CHECK >= 0) round-trips and rejects out-of-range."""

import psycopg2
import pytest

from app.repositories.retention_runs_postgres_repository import (
    RetentionRunPostgresRepository,
)


def test_retention_runs_records_anonymized_round_trips(client, admin_headers):
    body = {"name": "test"}
    body["records_anonymized"] = 0
    created = RetentionRunPostgresRepository().create(body)
    _id = created["id"]
    listing = client.get("/api/retention-runs", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    row = next((r for r in listing.json() if r.get("id") == _id), None)
    assert row is not None, "created record not found in list"
    assert row.get("records_anonymized") == 0
    bad_body = {"name": "test"}
    bad_body["records_anonymized"] = -1
    with pytest.raises(psycopg2.Error):
        RetentionRunPostgresRepository().create(bad_body)
    after = client.get("/api/retention-runs", headers=admin_headers)
    assert all(
        r.get("records_anonymized") != -1 for r in after.json()
    ), "out-of-range value persisted"
