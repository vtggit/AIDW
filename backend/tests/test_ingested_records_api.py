"""IngestedRecord API read-route tests (real Postgres)."""

import psycopg2
import pytest

from app.repositories.ingested_records_postgres_repository import (
    IngestedRecordPostgresRepository,
)


def test_ingested_record_list_unauthenticated_returns_401(client):
    assert client.get("/api/ingested-records").status_code == 401


def test_ingested_record_reads_non_admin_returns_403(client, user_headers):
    assert client.get("/api/ingested-records", headers=user_headers).status_code == 403
    assert (
        client.get("/api/ingested-records/nope", headers=user_headers).status_code
        == 403
    )


def test_ingested_record_write_routes_answer_405(client, admin_headers, user_headers):
    """The write routes are gone: POST to the list and PUT and DELETE to an id
    answer 405 for an admin and for a non-admin alike."""
    for headers in (admin_headers, user_headers):
        assert (
            client.post(
                "/api/ingested-records", json={"name": "x"}, headers=headers
            ).status_code
            == 405
        )
        assert (
            client.put(
                "/api/ingested-records/nope", json={"op": "delete"}, headers=headers
            ).status_code
            == 405
        )
        assert (
            client.delete("/api/ingested-records/nope", headers=headers).status_code
            == 405
        )


def test_ingested_record_bad_run_fk_raises():
    with pytest.raises(psycopg2.Error):
        IngestedRecordPostgresRepository().create(
            {"name": "r", "run_id": "no-such-run"}
        )


def test_ingested_record_out_of_enum_op_raises():
    with pytest.raises(psycopg2.Error):
        IngestedRecordPostgresRepository().create({"name": "r", "op": "teleport"})


def test_ingested_record_duplicate_key_raises(client, admin_headers):
    """UNIQUE(dataset_id, business_key) — the idempotent-replay guarantee."""
    did = client.post(
        "/api/datasets", json={"name": "ds-dup"}, headers=admin_headers
    ).json()["id"]
    repo = IngestedRecordPostgresRepository()
    repo.create({"name": "r1", "dataset_id": did, "business_key": "42", "op": "insert"})
    with pytest.raises(psycopg2.Error):
        repo.create(
            {"name": "r2", "dataset_id": did, "business_key": "42", "op": "insert"}
        )


def test_ingested_records_read_round_trip(client, admin_headers):
    """Read routes: the repository-seeded record reads back through get and list
    as an admin, and an unknown id answers 404."""
    repo = IngestedRecordPostgresRepository()
    seeded = repo.create(
        {
            "name": "rec:7",
            "business_key": "7",
            "op": "insert",
            "ingested_at": "2026-07-07T00:00:00+00:00",
        }
    )
    entity_id = seeded["id"]
    try:
        got = client.get(f"/api/ingested-records/{entity_id}", headers=admin_headers)
        assert got.status_code == 200, got.text
        body = got.json()
        assert body["id"] == entity_id
        assert body["name"] == "rec:7"
        assert body["business_key"] == "7"
        assert body["op"] == "insert"
        assert body["ingested_at"].startswith("2026-07-07T00:00:00")
        listing = client.get("/api/ingested-records", headers=admin_headers)
        assert listing.status_code == 200, listing.text
        assert any(x["id"] == entity_id for x in listing.json())
        assert (
            client.get("/api/ingested-records/nope", headers=admin_headers).status_code
            == 404
        )
    finally:
        repo.delete(entity_id)
