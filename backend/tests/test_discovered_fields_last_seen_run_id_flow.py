"""Field-flow test — last_seen_run_id (FK -> discovery_runs) round-trips through the discovered_fields API."""

from app.repositories.discovery_runs_postgres_repository import (
    DiscoveryRunPostgresRepository,
)


def test_discovered_fields_last_seen_run_id_round_trips(client, admin_headers):
    parent_id = DiscoveryRunPostgresRepository().create({"name": "FK Parent"})["id"]
    body = {"name": "test"}
    body["last_seen_run_id"] = parent_id
    created = client.post("/api/discovered-fields", json=body, headers=admin_headers)
    assert created.status_code == 201, created.text
    _id = created.json()["id"]
    listing = client.get("/api/discovered-fields", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    row = next((r for r in listing.json() if r.get("id") == _id), None)
    assert row is not None, "created record not found in list"
    assert row.get("last_seen_run_id") == parent_id
    bogus = {"name": "test"}
    bogus["last_seen_run_id"] = "no-such-parent-id"
    rejected = client.post("/api/discovered-fields", json=bogus, headers=admin_headers)
    assert rejected.status_code >= 400, "FK constraint not enforced: " + rejected.text
