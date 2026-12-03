"""Field-flow test — source_id (FK -> sources) round-trips through the discovery_runs API."""

import psycopg2
import pytest

from app.repositories.discovery_runs_postgres_repository import (
    DiscoveryRunPostgresRepository,
)


def test_discovery_runs_source_id_round_trips(client, admin_headers):
    parent = client.post(
        "/api/sources", json={"name": "FK Parent"}, headers=admin_headers
    )
    assert parent.status_code == 201, parent.text
    parent_id = parent.json()["id"]
    body = {"name": "test"}
    body["source_id"] = parent_id
    created = DiscoveryRunPostgresRepository().create(body)
    _id = created["id"]
    listing = client.get("/api/discovery-runs", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    row = next((r for r in listing.json() if r.get("id") == _id), None)
    assert row is not None, "created record not found in list"
    assert row.get("source_id") == parent_id
    bogus = {"name": "test"}
    bogus["source_id"] = "no-such-parent-id"
    with pytest.raises(psycopg2.Error):
        DiscoveryRunPostgresRepository().create(bogus)
