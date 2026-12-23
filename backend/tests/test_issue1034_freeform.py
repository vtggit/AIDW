"""Proof for issue #1034 — a sequence run read carries its own steps.

GET /api/sequence-runs/{id} answers with the run's own fields plus ``steps``:
the run's sequence_run_steps rows in the order they were recorded, each exactly
as GET /api/sequence-run-steps/{id} returns it. Through the worker executor
(INGEST_EXECUTOR=worker) the run is visible while it advances — the step records
appear as the worker's claim (execute_scheduled_run_once) runs them — and the
202 of POST /api/sequence-runs/{run_id}/execute is that same read. The listing
and the create keep answering with the run's own fields alone, an unknown id
answers 404, and a path id holding a NUL byte answers 404 rather than 500.
"""

import uuid
from collections import defaultdict

import pytest
from fastapi import HTTPException

from app.api import sequence_runs as sequence_runs_api
from app.ingest import service as ingest_service
from app.worker.scheduled_execution import execute_scheduled_run_once
from tests.test_issue644_freeform import _create_fixture

# The run's own fields, as every sequence_run response carries them.
RUN_FIELDS = {
    "id",
    "name",
    "sequence_id",
    "status",
    "error_detail",
    "triggered_by",
    "started_at",
    "finished_at",
    "created_at",
    "updated_at",
}


def _read(client, headers, run_id: str) -> dict:
    resp = client.get(f"/api/sequence-runs/{run_id}", headers=headers)
    assert resp.status_code == 200, f"Read returned {resp.status_code}: {resp.text}"
    return resp.json()


def _capture_read(client, headers, run_id: str) -> tuple[int, object]:
    """A read that reports instead of asserting: inside a running pipeline step
    a raised assertion would be swallowed as a failed step."""
    resp = client.get(f"/api/sequence-runs/{run_id}", headers=headers)
    try:
        return resp.status_code, resp.json()
    except ValueError:
        return resp.status_code, resp.text


def _step_summaries(steps: list[dict]) -> list[tuple[str, str]]:
    return [(step["name"], step["status"]) for step in steps]


def test_issue1034_freeform(client, admin_headers, user_headers, monkeypatch):
    monkeypatch.setattr("app.api.sequence_runs.INGEST_EXECUTOR", "worker")

    calls: dict = defaultdict(int)
    in_flight: list = []
    failing_pipeline: dict = {"id": None}

    def _fake_start_run(pipeline_id: str) -> dict:
        calls[pipeline_id] += 1
        if pipeline_id == failing_pipeline["id"]:
            raise RuntimeError("ingest boom")
        if pipeline_id == pipeline_a and calls[pipeline_id] == 2:
            in_flight.append(_capture_read(client, user_headers, run_a))
        return {
            "id": "fake-run",
            "pipeline_id": pipeline_id,
            "status": "succeeded",
            "inserts": 1,
            "updates": 0,
            "skipped_no_key": 0,
        }

    monkeypatch.setattr(ingest_service, "start_run", _fake_start_run)

    # ------------------------------------------------------------------
    # A run that completes: read → execute → worker
    # ------------------------------------------------------------------
    pipeline_a, run_a = _create_fixture(client, admin_headers, "steps-ok")

    before = _read(client, user_headers, run_a)
    assert set(before) == RUN_FIELDS | {"steps"}
    assert before["id"] == run_a
    assert (before["status"] or "pending") == "pending"
    assert before["steps"] == []

    executed = client.post(f"/api/sequence-runs/{run_a}/execute", headers=admin_headers)
    assert executed.status_code == 202, f"Execute returned {executed.status_code}"
    # The 202 body is what the read answers.
    assert executed.json() == _read(client, user_headers, run_a)
    assert executed.json()["steps"] == []
    assert calls[pipeline_a] == 0

    assert execute_scheduled_run_once() == run_a

    # Read through the API while the second step's pipeline is running.
    assert len(in_flight) == 1
    status_code, midflight = in_flight[0]
    assert status_code == 200, f"In-flight read returned {status_code}: {midflight}"
    assert _step_summaries(midflight["steps"]) == [("s1", "success"), ("s2", "running")]

    final = _read(client, user_headers, run_a)
    assert final["status"] == "completed"
    steps_a = final["steps"]
    assert _step_summaries(steps_a) == [("s1", "success"), ("s2", "success")]
    # Recorded order: created_at, then id.
    assert [(s["created_at"], s["id"]) for s in steps_a] == sorted(
        (s["created_at"], s["id"]) for s in steps_a
    )
    # Every step of the read equals its own step record.
    for step in steps_a:
        each = client.get(f"/api/sequence-run-steps/{step['id']}", headers=user_headers)
        assert each.status_code == 200, each.text
        assert each.json() == step

    # ------------------------------------------------------------------
    # A second run whose first step fails
    # ------------------------------------------------------------------
    pipeline_b, run_b = _create_fixture(client, admin_headers, "steps-fail")
    failing_pipeline["id"] = pipeline_b

    executed_b = client.post(
        f"/api/sequence-runs/{run_b}/execute", headers=admin_headers
    )
    assert executed_b.status_code == 202, executed_b.text
    assert execute_scheduled_run_once() == run_b

    failed = _read(client, user_headers, run_b)
    assert failed["status"] == "failed"
    assert _step_summaries(failed["steps"]) == [("s1", "failed"), ("s2", "skipped")]

    # Each run lists its own steps only.
    own = _read(client, user_headers, run_a)["steps"]
    assert [step["run_id"] for step in own] == [run_a, run_a]
    assert _step_summaries(own) == [("s1", "success"), ("s2", "success")]

    # ------------------------------------------------------------------
    # The other answers carry no steps
    # ------------------------------------------------------------------
    listed = client.get(
        "/api/sequence-runs",
        params={"sequence_id": before["sequence_id"]},
        headers=user_headers,
    )
    assert listed.status_code == 200, listed.text
    rows = listed.json()
    assert [row["id"] for row in rows] == [run_a]
    for row in rows:
        assert set(row) == RUN_FIELDS

    created = client.post(
        "/api/sequence-runs", json={"name": "no-steps"}, headers=admin_headers
    )
    assert created.status_code == 201, created.text
    assert set(created.json()) == RUN_FIELDS

    # ------------------------------------------------------------------
    # Unknown and hostile ids
    # ------------------------------------------------------------------
    unknown = client.get(f"/api/sequence-runs/{uuid.uuid4()}", headers=user_headers)
    assert unknown.status_code == 404, unknown.text

    with pytest.raises(HTTPException) as nul:
        sequence_runs_api.get_sequence_run(entity_id="\x00")
    assert nul.value.status_code == 404
