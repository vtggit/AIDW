"""Issue #906 — freeform proof: the ingested-records routes are read-only and
admin-only.

Proves, in a single node, against the test database:

* AC-1: as an admin, ``GET /api/ingested-records`` answers 200 and ``POST``
  to it answers 405;
* AC-3: a record seeded through the repository answers 405 to ``PUT``
  (``{"op": "delete"}``) and to ``DELETE``, and still reads back as an admin
  with its business key and its op;
* Identity (per task): the proof also runs as a non-admin (role 'user') —
  the backend equivalent of booting the page the production way for that
  identity (the token in the URL hash, /api/auth/config and /api/auth/me
  resolving to that user): the identity resolves, the admin-only reads (the
  list and the record's get) answer 403, the removed write controls are
  absent (the write routes answer 405 for the viewer), and the page still
  renders (the datasets list the op-log is browsed through still answers
  200 for the viewer).
"""

from app.repositories.ingested_records_postgres_repository import (
    IngestedRecordPostgresRepository,
)


def test_issue906_freeform(client, admin_headers, user_headers):
    # AC-1: the read routes stay — the list answers 200 — and the removed
    # create route answers 405 for its method on the list path.
    assert client.get("/api/ingested-records", headers=admin_headers).status_code == 200
    assert (
        client.post(
            "/api/ingested-records", json={"name": "x"}, headers=admin_headers
        ).status_code
        == 405
    )

    # AC-3: a record seeded through the repository is unreachable through PUT
    # and DELETE (405) and still reads back with its business key and op.
    repository = IngestedRecordPostgresRepository()
    record_id = repository.create(
        {"name": "issue906-rec", "business_key": "7", "op": "insert"}
    )["id"]
    try:
        assert (
            client.put(
                f"/api/ingested-records/{record_id}",
                json={"op": "delete"},
                headers=admin_headers,
            ).status_code
            == 405
        )
        assert (
            client.delete(
                f"/api/ingested-records/{record_id}", headers=admin_headers
            ).status_code
            == 405
        )
        got = client.get(f"/api/ingested-records/{record_id}", headers=admin_headers)
        assert got.status_code == 200, got.text
        assert got.json()["business_key"] == "7"
        assert got.json()["op"] == "insert"

        # Identity (per task): non-admin (role 'user') pass — the boot calls
        # resolve for that user; the admin-only reads answer 403 (the viewer
        # is granted no admin-only read access) while the page still renders
        # (the datasets list answers 200), and the removed write controls are
        # absent (405 for the viewer).
        config = client.get("/api/auth/config", headers=user_headers)
        assert config.status_code == 200, config.text
        me = client.get("/api/auth/me", headers=user_headers)
        assert me.status_code == 200, me.text
        assert me.json()["user"]["roles"] == ["user"]
        assert (
            client.get("/api/ingested-records", headers=user_headers).status_code == 403
        )
        assert (
            client.get(
                f"/api/ingested-records/{record_id}", headers=user_headers
            ).status_code
            == 403
        )
        assert client.get("/api/datasets", headers=user_headers).status_code == 200
        for method, path, payload in (
            ("POST", "/api/ingested-records", {"name": "viewer"}),
            ("PUT", f"/api/ingested-records/{record_id}", {"op": "delete"}),
            ("DELETE", f"/api/ingested-records/{record_id}", None),
        ):
            response = client.request(method, path, json=payload, headers=user_headers)
            assert response.status_code == 405, (method, path, response.text)
    finally:
        repository.delete(record_id)
