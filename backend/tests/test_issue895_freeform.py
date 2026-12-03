"""Issue #895 — freeform proof: the discovery-runs routes are read-only.

Proves, in a single node, against the test database:

* AC-1: as an admin, ``GET /api/discovery-runs`` answers 200 and ``POST`` to it
  answers 405;
* AC-4: a run seeded through the repository answers 405 to ``PUT``
  (``{"status": "failed"}``) and to ``DELETE``, and still reads back through
  ``GET /api/discovery-runs/{id}`` with its name and its status ``running``;
* Identity (per task): the proof also runs as a non-admin (role 'user') — the
  backend equivalent of booting the Sources page the production way for that
  identity (the token in the URL hash, /api/auth/config and /api/auth/me
  resolving to that user): the identity resolves, the boot read answers 200,
  and the admin-only write controls are absent (the removed write routes
  answer 405 for the viewer).
"""

from app.repositories.discovery_runs_postgres_repository import (
    DiscoveryRunPostgresRepository,
)


def test_issue895_freeform(client, admin_headers, user_headers):
    # AC-1: the read routes stay — the list answers 200 — and the removed
    # create route answers 405 for its method on the list path.
    assert client.get("/api/discovery-runs", headers=admin_headers).status_code == 200
    assert (
        client.post(
            "/api/discovery-runs", json={"name": "x"}, headers=admin_headers
        ).status_code
        == 405
    )

    # AC-4: a run seeded through the repository is unreachable through PUT and
    # DELETE (405) and still reads back unchanged.
    repository = DiscoveryRunPostgresRepository()
    run_id = repository.create(
        {"name": "issue895-run", "status": "running", "trigger": "manual"}
    )["id"]
    try:
        assert (
            client.put(
                f"/api/discovery-runs/{run_id}",
                json={"status": "failed"},
                headers=admin_headers,
            ).status_code
            == 405
        )
        assert (
            client.delete(
                f"/api/discovery-runs/{run_id}", headers=admin_headers
            ).status_code
            == 405
        )
        got = client.get(f"/api/discovery-runs/{run_id}", headers=admin_headers)
        assert got.status_code == 200, got.text
        assert got.json()["name"] == "issue895-run"
        assert got.json()["status"] == "running"
    finally:
        repository.delete(run_id)

    # Identity (per task): non-admin (role 'user') pass — the boot calls
    # resolve for that user and the boot read answers 200, while the
    # admin-only write controls are absent (405 for the viewer).
    config = client.get("/api/auth/config", headers=user_headers)
    assert config.status_code == 200, config.text
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]
    assert client.get("/api/discovery-runs", headers=user_headers).status_code == 200
    for method, path, payload in (
        ("POST", "/api/discovery-runs", {"name": "viewer"}),
        ("PUT", "/api/discovery-runs/nope", {"status": "failed"}),
        ("DELETE", "/api/discovery-runs/nope", None),
    ):
        response = client.request(method, path, json=payload, headers=user_headers)
        assert response.status_code == 405, (method, path, response.text)
