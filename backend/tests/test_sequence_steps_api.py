"""SequenceStep API CRUD tests (real Postgres)."""


def test_sequence_step_list_unauthenticated_returns_401(client):
    assert client.get("/api/sequence-steps").status_code == 401


def test_sequence_step_create_requires_name(client, admin_headers):
    r = client.post("/api/sequence-steps", json={}, headers=admin_headers)
    assert r.status_code in (400, 422)


def test_sequence_step_create_non_admin_returns_403(client, user_headers):
    assert (
        client.post(
            "/api/sequence-steps", json={"name": "x"}, headers=user_headers
        ).status_code
        == 403
    )


def test_sequence_step_update_non_admin_returns_403(client, user_headers):
    assert (
        client.put(
            "/api/sequence-steps/nope", json={"name": "x"}, headers=user_headers
        ).status_code
        == 403
    )


def test_sequence_step_delete_non_admin_returns_403(client, user_headers):
    assert (
        client.delete("/api/sequence-steps/nope", headers=user_headers).status_code
        == 403
    )


def test_sequence_steps_crud(client, admin_headers, user_headers):
    """Full create -> read -> update(PUT) -> list -> delete round-trip; every field persists."""
    seq_one = client.post(
        "/api/load-sequences", json={"name": "v1"}, headers=admin_headers
    )
    assert seq_one.status_code == 201
    seq_one_id = seq_one.json()["id"]
    pipeline = client.post("/api/pipelines", json={"name": "v1"}, headers=admin_headers)
    assert pipeline.status_code == 201
    pipeline_id = pipeline.json()["id"]
    r = client.post(
        "/api/sequence-steps",
        json={
            "name": "v1",
            "sequence_id": seq_one_id,
            "pipeline_id": pipeline_id,
            "label": "v1",
        },
        headers=admin_headers,
    )
    assert r.status_code == 201
    created = r.json()
    entity_id = created["id"]
    assert created["name"] == "v1"
    assert created["sequence_id"] == seq_one_id
    assert created["pipeline_id"] == pipeline_id
    assert created["label"] == "v1"
    got = client.get(f"/api/sequence-steps/{entity_id}", headers=user_headers)
    assert got.status_code == 200 and got.json()["id"] == entity_id
    seq_two = client.post(
        "/api/load-sequences", json={"name": "v2"}, headers=admin_headers
    )
    assert seq_two.status_code == 201
    seq_two_id = seq_two.json()["id"]
    upd = client.put(
        f"/api/sequence-steps/{entity_id}",
        json={"name": "n2", "sequence_id": seq_two_id},
        headers=admin_headers,
    )
    assert upd.status_code == 200
    updated = upd.json()
    assert updated["name"] == "n2" and updated["sequence_id"] == seq_two_id
    listing = client.get("/api/sequence-steps", headers=user_headers)
    assert any(x["id"] == entity_id for x in listing.json())
    dele = client.delete(f"/api/sequence-steps/{entity_id}", headers=admin_headers)
    assert dele.status_code == 204
    assert (
        client.get(
            f"/api/sequence-steps/{entity_id}", headers=admin_headers
        ).status_code
        == 404
    )
