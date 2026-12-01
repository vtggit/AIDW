"""DeletionRequest API tests (real Postgres)."""


def test_deletion_request_list_unauthenticated_returns_401(client):
    assert client.get("/api/deletion-requests").status_code == 401


def test_deletion_request_create_requires_name(client, admin_headers):
    r = client.post("/api/deletion-requests", json={}, headers=admin_headers)
    assert r.status_code in (400, 422)


def test_deletion_request_create_non_admin_returns_403(client, user_headers):
    assert (
        client.post(
            "/api/deletion-requests", json={"name": "x"}, headers=user_headers
        ).status_code
        == 403
    )


def test_deletion_request_update_non_admin_returns_405(client, user_headers):
    assert (
        client.put(
            "/api/deletion-requests/nope", json={"name": "x"}, headers=user_headers
        ).status_code
        == 405
    )


def test_deletion_request_delete_non_admin_returns_405(client, user_headers):
    assert (
        client.delete("/api/deletion-requests/nope", headers=user_headers).status_code
        == 405
    )


def test_deletion_requests_crud(client, admin_headers, user_headers):
    """Intake create -> read -> list; PUT and DELETE answer 405 and the
    request still reads the same."""
    r = client.post(
        "/api/deletion-requests",
        json={
            "name": "v1",
            "subject_key": "v1",
            "status": "received",
            "reason": "v1",
        },
        headers=admin_headers,
    )
    assert r.status_code == 201
    created = r.json()
    entity_id = created["id"]
    assert created["name"] == "v1"
    assert created["subject_key"] == "v1"
    assert created["status"] == "received"
    assert created["reason"] == "v1"
    assert created["subject_key_hash"] is None
    assert created["error_detail"] is None
    assert created["attempts"] is None
    assert created["records_deleted"] is None
    assert created["profiles_cleared"] is None
    assert created["verified_by"] is None
    assert created["verified_at"] is None
    assert created["completed_at"] is None
    # reads are ADMIN-ONLY since the lifecycle slice: subject_key is PII (#76)
    denied = client.get(f"/api/deletion-requests/{entity_id}", headers=user_headers)
    assert denied.status_code == 403
    got = client.get(f"/api/deletion-requests/{entity_id}", headers=admin_headers)
    assert got.status_code == 200 and got.json()["id"] == entity_id
    upd = client.put(
        f"/api/deletion-requests/{entity_id}",
        json={"name": "n2", "subject_key": "v2"},
        headers=admin_headers,
    )
    assert upd.status_code == 405
    assert client.get("/api/deletion-requests", headers=user_headers).status_code == 403
    listing = client.get("/api/deletion-requests", headers=admin_headers)
    assert any(x["id"] == entity_id for x in listing.json())
    dele = client.delete(f"/api/deletion-requests/{entity_id}", headers=admin_headers)
    assert dele.status_code == 405
    same = client.get(f"/api/deletion-requests/{entity_id}", headers=admin_headers)
    assert same.status_code == 200
    assert same.json() == created


def test_deletion_request_out_of_enum_status_rejected(client, admin_headers):
    """status is CHECK-constrained — an out-of-enum value must not persist."""
    r = client.post(
        "/api/deletion-requests",
        json={"name": "bad-enum", "status": "invalid-value"},
        headers=admin_headers,
    )
    assert r.status_code >= 400
    listing = client.get("/api/deletion-requests", headers=admin_headers)
    assert all(x.get("status") != "invalid-value" for x in listing.json())
