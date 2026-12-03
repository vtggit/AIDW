"""Field-flow test — policy_id (FK -> retention_policies) round-trips through the retention_runs read routes."""

import psycopg2
import pytest

from app.repositories.retention_runs_postgres_repository import (
    RetentionRunPostgresRepository,
)


def test_retention_runs_policy_id_round_trips(client, admin_headers):
    parent = client.post(
        "/api/retention-policies", json={"name": "FK Parent"}, headers=admin_headers
    )
    assert parent.status_code == 201, parent.text
    parent_id = parent.json()["id"]
    body = {"name": "test"}
    body["policy_id"] = parent_id
    created = RetentionRunPostgresRepository().create(body)
    _id = created["id"]
    listing = client.get("/api/retention-runs", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    row = next((r for r in listing.json() if r.get("id") == _id), None)
    assert row is not None, "created record not found in list"
    assert row.get("policy_id") == parent_id
    bogus = {"name": "test"}
    bogus["policy_id"] = "no-such-parent-id"
    with pytest.raises(psycopg2.Error):
        RetentionRunPostgresRepository().create(bogus)
