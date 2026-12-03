"""Issue #887 — freeform proof: the runs and sequence-run-steps routers are read-only.

Proves, in a single node:

* AC-1/AC-4: as an admin, ``/api/runs`` and ``/api/sequence-run-steps`` answer 200 to the
  list, 405 to ``POST``, and a row seeded through the repository answers 405 to ``PUT`` and
  ``DELETE`` while still reading back through ``GET <list>/{id}`` with its name;
* AC-1/AC-4: ``POST /api/sequence-runs`` still creates a run (201) that answers 405 to
  ``PUT`` and ``DELETE`` with its name unchanged;
* AC-4: a run started the product's way — a discovered OData source, a pipeline, and
  ``POST /api/pipelines/{id}/runs`` with the fetch patched — still
  lands: it succeeds and reads back through ``GET /api/runs/{id}`` with its ``pipeline_id``;
* Identity (per task): the proof also runs as a non-admin (role 'user') — the backend
  equivalent of booting the runs page the production way for that identity (/api/auth/config
  and /api/auth/me resolve to that user): the identity resolves, the boot reads answer 200,
  and the admin-only write controls are absent (the removed write routes answer 405 for the
  viewer).
"""

import json

from app.repositories.runs_postgres_repository import RunPostgresRepository
from app.repositories.sequence_run_steps_postgres_repository import (
    SequenceRunStepPostgresRepository,
)
from app.repositories.sequence_runs_postgres_repository import (
    SequenceRunPostgresRepository,
)

_RICH_EDMX = b"""<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="NW" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Order">
        <Key><PropertyRef Name="OrderID"/></Key>
        <Property Name="OrderID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="OrderDate" Type="Edm.DateTimeOffset"/>
        <Property Name="Freight" Type="Edm.Decimal"/>
        <Property Name="ShipCountry" Type="Edm.String"/>
        <Property Name="CustomerID" Type="Edm.Int32"/>
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="Orders" EntityType="NW.Order"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>"""

_EMPTY_PAGE = json.dumps({"value": []}).encode()
_PAGE = json.dumps(
    {
        "value": [
            {"OrderID": 1, "OrderDate": "1998-05-01T00:00:00Z"},
            {"OrderID": 2, "OrderDate": "1998-05-02T00:00:00Z"},
        ]
    }
).encode()


def _make_odata_source(client, admin_headers, name):
    sid = client.post(
        "/api/sources", json={"name": name, "type": "odata"}, headers=admin_headers
    ).json()["id"]
    client.post(
        "/api/source-connections",
        json={
            "name": f"conn-{name}",
            "endpoint": "https://svc.example/odata",
            "protocol_version": "V4",
            "source_id": sid,
        },
        headers=admin_headers,
    )
    client.post(
        "/api/odata-service-configs",
        json={
            "name": f"cfg-{name}",
            "metadata_path": "$metadata",
            "default_entity_set": "Orders",
            "source_id": sid,
        },
        headers=admin_headers,
    )
    return sid


def _discovered(client, admin_headers, monkeypatch, name):
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.discovery.service._fetch_metadata", lambda url: _RICH_EDMX)
    sid = _make_odata_source(client, admin_headers, name)
    r = client.post(f"/api/sources/{sid}/discover", headers=admin_headers)
    assert r.status_code == 200, r.text
    return sid


def _dataset_for_source(client, admin_headers, sid):
    return next(
        d["id"]
        for d in client.get("/api/datasets", headers=admin_headers).json()
        if d["source_id"] == sid
    )


def _make_pipeline(client, admin_headers, did, name):
    return client.post(
        "/api/pipelines",
        json={"name": name, "dataset_id": did, "cdc_pattern": "cursor"},
        headers=admin_headers,
    ).json()["id"]


def _arm(client, admin_headers, monkeypatch, pages):
    """Enable in-API egress and queue the ingest fetch payloads; quiet the profiler egress."""
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)
    queue = list(pages)

    def fake_fetch(url):
        return queue.pop(0)

    monkeypatch.setattr("app.ingest.service._fetch_page", fake_fetch)
    monkeypatch.setattr("app.profiling.service._fetch_rows", lambda url: _EMPTY_PAGE)


def test_issue887_freeform(client, admin_headers, user_headers, monkeypatch):
    # ------------------------------------------------------------------
    # AC-1/AC-4: read-only list — /api/runs.
    # ------------------------------------------------------------------
    assert client.get("/api/runs", headers=admin_headers).status_code == 200
    assert (
        client.post("/api/runs", json={"name": "x"}, headers=admin_headers).status_code
        == 405
    )
    run_repo = RunPostgresRepository()
    run_id = run_repo.create({"name": "read-only-run"})["id"]
    try:
        assert (
            client.put(
                f"/api/runs/{run_id}", json={"name": "n"}, headers=admin_headers
            ).status_code
            == 405
        )
        assert (
            client.delete(f"/api/runs/{run_id}", headers=admin_headers).status_code
            == 405
        )
        got = client.get(f"/api/runs/{run_id}", headers=admin_headers)
        assert got.status_code == 200, got.text
        assert got.json()["name"] == "read-only-run"
    finally:
        run_repo.delete(run_id)

    # ------------------------------------------------------------------
    # AC-1/AC-4: read-only list — /api/sequence-run-steps.
    # ------------------------------------------------------------------
    assert (
        client.get("/api/sequence-run-steps", headers=admin_headers).status_code == 200
    )
    assert (
        client.post(
            "/api/sequence-run-steps", json={"name": "x"}, headers=admin_headers
        ).status_code
        == 405
    )
    step_repo = SequenceRunStepPostgresRepository()
    parent_run = SequenceRunPostgresRepository().create({"name": "read-only-parent"})
    step_id = step_repo.create(
        {"name": "read-only-step", "run_id": parent_run["id"], "step_id": None}
    )["id"]
    try:
        assert (
            client.put(
                f"/api/sequence-run-steps/{step_id}",
                json={"name": "n"},
                headers=admin_headers,
            ).status_code
            == 405
        )
        assert (
            client.delete(
                f"/api/sequence-run-steps/{step_id}", headers=admin_headers
            ).status_code
            == 405
        )
        got = client.get(f"/api/sequence-run-steps/{step_id}", headers=admin_headers)
        assert got.status_code == 200, got.text
        assert got.json()["name"] == "read-only-step"
    finally:
        step_repo.delete(step_id)
        SequenceRunPostgresRepository().delete(parent_run["id"])

    # ------------------------------------------------------------------
    # AC-1/AC-4: sequence runs — create stays, update/delete answer 405.
    # ------------------------------------------------------------------
    created = client.post(
        "/api/sequence-runs", json={"name": "seq-run"}, headers=admin_headers
    )
    assert created.status_code == 201, created.text
    seq_id = created.json()["id"]
    try:
        assert (
            client.put(
                f"/api/sequence-runs/{seq_id}",
                json={"name": "n"},
                headers=admin_headers,
            ).status_code
            == 405
        )
        assert (
            client.delete(
                f"/api/sequence-runs/{seq_id}", headers=admin_headers
            ).status_code
            == 405
        )
        got = client.get(f"/api/sequence-runs/{seq_id}", headers=admin_headers)
        assert got.status_code == 200, got.text
        assert got.json()["name"] == "seq-run"  # unchanged
    finally:
        SequenceRunPostgresRepository().delete(seq_id)

    # ------------------------------------------------------------------
    # AC-4: product path — a run started the product's way still lands.
    # ------------------------------------------------------------------
    sid = _discovered(client, admin_headers, monkeypatch, "iss887-src")
    did = _dataset_for_source(client, admin_headers, sid)
    pid = _make_pipeline(client, admin_headers, did, "iss887-pipe")
    _arm(client, admin_headers, monkeypatch, [_PAGE])
    r = client.post(f"/api/pipelines/{pid}/runs", headers=admin_headers)
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["status"] == "succeeded", body
    got = client.get(f"/api/runs/{body['id']}", headers=admin_headers)
    assert got.status_code == 200, got.text
    assert got.json()["pipeline_id"] == pid
    run_repo.delete(
        body["id"]
    )  # the run row is the ingest executor's, not the router's

    # ------------------------------------------------------------------
    # Identity (per task): the proof also runs as a non-admin (role 'user')
    # — the backend equivalent of booting the runs page the production way
    # for that identity (/api/auth/config and /api/auth/me resolve to that
    # user): the identity resolves, the boot reads answer 200, and the
    # admin-only write controls are absent (the removed write routes
    # answer 405 for the viewer).
    # ------------------------------------------------------------------
    config = client.get("/api/auth/config", headers=user_headers)
    assert config.status_code == 200, config.text
    me = client.get("/api/auth/me", headers=user_headers)
    assert me.status_code == 200, me.text
    assert me.json()["user"]["roles"] == ["user"]
    for method, path, payload in (
        ("POST", "/api/runs", {"name": "viewer"}),
        ("PUT", "/api/runs/nope", {"name": "viewer"}),
        ("DELETE", "/api/runs/nope", None),
        ("POST", "/api/sequence-run-steps", {"name": "viewer"}),
        ("PUT", "/api/sequence-run-steps/nope", {"name": "viewer"}),
        ("DELETE", "/api/sequence-run-steps/nope", None),
        ("PUT", "/api/sequence-runs/nope", {"name": "viewer"}),
        ("DELETE", "/api/sequence-runs/nope", None),
    ):
        response = client.request(method, path, json=payload, headers=user_headers)
        assert response.status_code == 405, (method, path, response.text)
