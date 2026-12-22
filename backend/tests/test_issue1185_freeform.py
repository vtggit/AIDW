"""Issue #1185 — freeform proof: the pipeline's admin switch is counted before a run exists.

One-dataset OData source with stand-ins for the metadata, page and profile fetches:
a pipeline nobody switched has no is_enabled and loads; one switched off answers 409
with the disable text in both executor modes and leaves no run — off beats even a
missing dataset; a run queued in worker mode is still executed by execute_run after
its pipeline is switched off, and a run id that carries NUL bytes is unknown to
execute_run, which answers None for it; a four-step sequence — off, unswitched,
off-and-broken, on — ends skipped/success/skipped/success and completed, its skipped
steps carrying no times and their pipelines no runs; with both off pipelines on again
it ends success/success/failed/skipped and failed.
"""

import json
from uuid import uuid4

from app.ingest.service import execute_run

DISABLED_DETAIL = "this pipeline is disabled; enable it to load it"

_EDMX = b"""<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="NW" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Order">
        <Key><PropertyRef Name="OrderID"/></Key>
        <Property Name="OrderID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="OrderDate" Type="Edm.DateTimeOffset"/>
        <Property Name="Freight" Type="Edm.Decimal"/>
        <Property Name="ShipCountry" Type="Edm.String"/>
      </EntityType>
      <EntityContainer Name="C">
        <EntitySet Name="Orders" EntityType="NW.Order"/>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>"""

_ROWS = [
    {
        "OrderID": 1,
        "OrderDate": "1998-05-01T00:00:00Z",
        "Freight": 1.5,
        "ShipCountry": "USA",
    },
    {
        "OrderID": 2,
        "OrderDate": "1998-05-02T00:00:00Z",
        "Freight": 2.5,
        "ShipCountry": "UK",
    },
]


def _page(url, timeout=30):
    """The source's one dataset, whole and unchanged — the stand-in never egresses."""
    return json.dumps({"value": [dict(row) for row in _ROWS]}).encode("utf-8")


def _run_count(client, admin_headers, pipeline_id) -> int:
    """How many runs rows one pipeline owns, through the runs listing."""
    body = client.get(
        "/api/runs", params={"pipeline_id": pipeline_id}, headers=admin_headers
    )
    assert body.status_code == 200, body.text
    return len(body.json())


def _set_enabled(client, admin_headers, pipeline_id, enabled: bool) -> None:
    """The admin's switch: one field of the pipeline update."""
    resp = client.put(
        f"/api/pipelines/{pipeline_id}",
        json={"is_enabled": enabled},
        headers=admin_headers,
    )
    assert resp.status_code == 200, resp.text


def test_issue1185_freeform(client, admin_headers, monkeypatch):
    # ------------------------------------------------------------------
    # The source: one dataset; metadata, page and profile fetches stood in for.
    # ------------------------------------------------------------------
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr(
        "app.discovery.service._fetch_metadata", lambda url, timeout=30: _EDMX
    )
    monkeypatch.setattr("app.ingest.service._fetch_page", _page)
    monkeypatch.setattr(
        "app.profiling.service._fetch_rows", lambda url: b'{"value": []}'
    )

    source_id = client.post(
        "/api/sources", json={"name": "r1185", "type": "odata"}, headers=admin_headers
    ).json()["id"]
    assert (
        client.post(
            "/api/source-connections",
            json={
                "name": "r1185-conn",
                "endpoint": "https://crm.example/odata",
                "protocol_version": "V4",
                "source_id": source_id,
            },
            headers=admin_headers,
        ).status_code
        == 201
    )
    assert (
        client.post(
            "/api/odata-service-configs",
            json={
                "name": "r1185-cfg",
                "metadata_path": "$metadata",
                "default_entity_set": "Orders",
                "source_id": source_id,
            },
            headers=admin_headers,
        ).status_code
        == 201
    )
    assert (
        client.post(
            f"/api/sources/{source_id}/discover", headers=admin_headers
        ).status_code
        == 200
    )
    dataset_id = next(
        d["id"] for d in client.get("/api/datasets", headers=admin_headers).json()
    )

    def make_pipeline(label: str, dataset=None, enabled=None) -> str:
        body = {"name": f"pipe-{label}", "dataset_id": dataset, "cdc_pattern": "cursor"}
        if enabled is not None:  # omitted: nobody switches this pipeline
            body["is_enabled"] = enabled
        created = client.post("/api/pipelines", json=body, headers=admin_headers)
        assert created.status_code == 201, created.text
        return created.json()["id"]

    pipe_unswitched = make_pipeline("unswitched", dataset_id)
    pipe_off = make_pipeline("off", dataset_id, enabled=False)
    pipe_off_broken = make_pipeline("off-broken", None, enabled=False)
    pipe_on = make_pipeline("on", dataset_id, enabled=True)
    pipe_broken = make_pipeline("broken")  # unswitched, but no dataset

    # ------------------------------------------------------------------
    # Inline mode: the switch counts before a run exists.
    # ------------------------------------------------------------------
    monkeypatch.setattr("app.api.ingest.INGEST_EXECUTOR", "inline")
    monkeypatch.setattr("app.api.ingest.ENABLE_INAPI_EGRESS", True)

    # A pipeline nobody switched has no is_enabled and loads.
    body = client.post(f"/api/pipelines/{pipe_unswitched}/runs", headers=admin_headers)
    assert body.status_code == 201, body.text
    assert body.json()["status"] == "succeeded"

    # Unknown stays a 404; one that is not ready stays a 422.
    assert (
        client.post(
            "/api/pipelines/no-such-pipeline/runs", headers=admin_headers
        ).status_code
        == 404
    )
    assert (
        client.post(
            f"/api/pipelines/{pipe_broken}/runs", headers=admin_headers
        ).status_code
        == 422
    )

    # A switched-off pipeline answers 409 with the disable text — off beats
    # even a missing dataset — and no run row is made.
    for disabled in (pipe_off, pipe_off_broken):
        body = client.post(f"/api/pipelines/{disabled}/runs", headers=admin_headers)
        assert body.status_code == 409, body.text
        assert body.json()["detail"] == DISABLED_DETAIL
        assert _run_count(client, admin_headers, disabled) == 0

    # ------------------------------------------------------------------
    # Worker mode: the same 409 — and a queued run survives a switch-off.
    # ------------------------------------------------------------------
    monkeypatch.setattr("app.api.ingest.INGEST_EXECUTOR", "worker")

    body = client.post(f"/api/pipelines/{pipe_off}/runs", headers=admin_headers)
    assert body.status_code == 409, body.text
    assert body.json()["detail"] == DISABLED_DETAIL
    assert _run_count(client, admin_headers, pipe_off) == 0

    # A run queued while its pipeline is on ...
    body = client.post(f"/api/pipelines/{pipe_on}/runs", headers=admin_headers)
    assert body.status_code == 202, body.text
    assert body.json()["status"] == "pending"
    queued_run_id = body.json()["id"]

    # ... is switched off meanwhile — execute_run does not look at the switch.
    _set_enabled(client, admin_headers, pipe_on, False)
    executed = execute_run(queued_run_id)
    assert executed is not None
    assert executed["status"] == "succeeded", executed
    _set_enabled(client, admin_headers, pipe_on, True)

    # A run id that carries NUL bytes can never exist (Postgres text cannot
    # store them): execute_run answers None for it, like any other unknown id.
    assert execute_run(f"{queued_run_id}\x00") is None
    assert execute_run(f"\x00{queued_run_id}", claimed=True) is None

    # ------------------------------------------------------------------
    # The sequence: off, unswitched, off-and-broken, on.
    # ------------------------------------------------------------------
    monkeypatch.setattr("app.api.sequence_runs.INGEST_EXECUTOR", "inline")
    monkeypatch.setattr("app.api.sequence_runs.ENABLE_INAPI_EGRESS", True)

    sequence_id = client.post(
        "/api/load-sequences", json={"name": "r1185-seq"}, headers=admin_headers
    ).json()["id"]
    for order, pipeline_id in enumerate(
        (pipe_off, pipe_unswitched, pipe_off_broken, pipe_on)
    ):
        resp = client.post(
            "/api/sequence-steps",
            json={
                "name": f"s{order + 1}",
                "sequence_id": sequence_id,
                "pipeline_id": pipeline_id,
                "order_index": order,
            },
            headers=admin_headers,
        )
        assert resp.status_code == 201, resp.text

    def execute_sequence() -> dict:
        run_id = client.post(
            "/api/sequence-runs",
            json={"name": f"r1185-run-{uuid4().hex[:8]}", "sequence_id": sequence_id},
            headers=admin_headers,
        ).json()["id"]
        resp = client.post(
            f"/api/sequence-runs/{run_id}/execute", headers=admin_headers
        )
        assert resp.status_code == 200, resp.text
        return resp.json()

    # The off steps are skipped — with no times, and no runs behind them —
    # and a run whose steps all load or are skipped ends completed.
    result = execute_sequence()
    assert result["status"] == "completed", result
    assert [step["status"] for step in result["steps"]] == [
        "skipped",
        "success",
        "skipped",
        "success",
    ]
    for skipped in (result["steps"][0], result["steps"][2]):
        assert skipped["started_at"] is None
        assert skipped["finished_at"] is None
    for loaded in (result["steps"][1], result["steps"][3]):
        assert loaded["started_at"] is not None
        assert loaded["finished_at"] is not None
    assert _run_count(client, admin_headers, pipe_off) == 0
    assert _run_count(client, admin_headers, pipe_off_broken) == 0
    assert _run_count(client, admin_headers, pipe_unswitched) >= 1
    assert _run_count(client, admin_headers, pipe_on) >= 1

    # With both switched-off pipelines on again: the broken one fails the
    # step and the run, the last step is skipped after it.
    _set_enabled(client, admin_headers, pipe_off, True)
    _set_enabled(client, admin_headers, pipe_off_broken, True)
    result = execute_sequence()
    assert result["status"] == "failed", result
    assert [step["status"] for step in result["steps"]] == [
        "success",
        "success",
        "failed",
        "skipped",
    ]
