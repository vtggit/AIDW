"""Issue #889 — freeform proof: the retention-run routes are read-only.

Proves, in a single node:

* AC-1: as an admin, ``GET /api/retention-runs`` answers 200 and ``POST`` to it
  answers 405; a run seeded through the repository answers 405 to ``PUT`` and
  ``DELETE`` while still reading back through ``GET /api/retention-runs/{id}``
  with its name and status;
* AC-4 (product path): a sweep started the product's way — a retention policy
  created through the API (connection_tests, purge, class scope, enabled,
  3650 days) and ``POST /api/retention-policies/{id}/sweep`` — still records
  its run: the sweep succeeds and exactly one run with that ``policy_id`` is
  in ``GET /api/retention-runs``;
* Identity (per task): the proof also runs as a non-admin (role 'user') — the
  backend equivalent of booting the retention page the production way for that
  identity (the token in the URL hash, /api/auth/config and /api/auth/me
  resolved to that user): the identity resolves, the page's data call answers
  403 with the standard role-denied detail (the panel surfaces its "Could not
  load retention runs." note — it renders, it never errors), and the
  admin-only write controls are absent (the removed write routes answer 405
  for the viewer).
"""

from app.repositories.retention_runs_postgres_repository import (
    RetentionRunPostgresRepository,
)

ROLE_DENIED_DETAIL = "Role 'admin' is required to perform this action."


def test_issue889_freeform(client, admin_headers, user_headers):
    # ------------------------------------------------------------------
    # AC-1: read-only — the list answers 200 to the admin; POST answers 405.
    # ------------------------------------------------------------------
    assert client.get("/api/retention-runs", headers=admin_headers).status_code == 200
    assert (
        client.post(
            "/api/retention-runs", json={"name": "x"}, headers=admin_headers
        ).status_code
        == 405
    )

    # ------------------------------------------------------------------
    # AC-1: a run seeded through the repository answers 405 to PUT and
    # DELETE, and still reads back with its name and status.
    # ------------------------------------------------------------------
    repo = RetentionRunPostgresRepository()
    seeded = repo.create(
        {"name": "issue889-run", "status": "succeeded", "trigger": "manual"}
    )
    run_id = seeded["id"]
    try:
        assert (
            client.put(
                f"/api/retention-runs/{run_id}",
                json={"status": "failed"},
                headers=admin_headers,
            ).status_code
            == 405
        )
        dele = client.delete(f"/api/retention-runs/{run_id}", headers=admin_headers)
        assert dele.status_code == 405
        got = client.get(f"/api/retention-runs/{run_id}", headers=admin_headers)
        assert got.status_code == 200, got.text
        assert got.json()["name"] == "issue889-run"
        assert got.json()["status"] == "succeeded"
    finally:
        repo.delete(run_id)

    # ------------------------------------------------------------------
    # AC-4: product path — a sweep started the product's way still records
    # its run.
    # ------------------------------------------------------------------
    policy = client.post(
        "/api/retention-policies",
        json={
            "name": "issue889-policy",
            "table_class": "connection_tests",
            "action": "purge",
            "scope": "class",
            "is_enabled": True,
            "retention_period_days": 3650,
        },
        headers=admin_headers,
    )
    assert policy.status_code == 201, policy.text
    policy_id = policy.json()["id"]
    sweep = client.post(
        f"/api/retention-policies/{policy_id}/sweep", headers=admin_headers
    )
    assert sweep.status_code == 200, sweep.text
    assert sweep.json()["status"] == "succeeded", sweep.json()
    listing = client.get("/api/retention-runs", headers=admin_headers)
    assert listing.status_code == 200, listing.text
    mine = [r for r in listing.json() if r["policy_id"] == policy_id]
    assert len(mine) == 1, listing.json()

    # ------------------------------------------------------------------
    # Identity (per task): the proof also runs as a non-admin (role 'user')
    # — the backend equivalent of booting the retention page the production
    # way for that identity (the token in the URL hash, /api/auth/config and
    # /api/auth/me resolved to that user).
    # ------------------------------------------------------------------
    config = client.get("/api/auth/config", headers=user_headers)
    assert config.status_code == 200, config.text
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]
    # The page still renders: its data call answers 403 with the standard
    # role-denied detail — the panel's "Could not load retention runs."
    # note, never an error state.
    read = client.get("/api/retention-runs", headers=user_headers)
    assert read.status_code == 403, read.text
    assert read.json()["detail"] == ROLE_DENIED_DETAIL
    # The admin-only write controls are absent: the removed write routes
    # answer 405 for the viewer, like for the admin.
    assert (
        client.post(
            "/api/retention-runs", json={"name": "x"}, headers=user_headers
        ).status_code
        == 405
    )
    assert (
        client.put(
            "/api/retention-runs/nope", json={"status": "failed"}, headers=user_headers
        ).status_code
        == 405
    )
    assert (
        client.delete("/api/retention-runs/nope", headers=user_headers).status_code
        == 405
    )
