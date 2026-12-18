"""Proof for issue #1162 — the executor keeps the reaper's heartbeat honest.

Runs execute in the API (POST /api/sequence-runs/{id}/execute with
INGEST_EXECUTOR=inline); each scenario's pipeline is played by a stand-in
for start_run that can move the run's updated_at three hours back, as a
three-hour step would leave it, and can pass the reaper while a step runs,
as another worker would (reap_stale_sequence_runs(max_age_seconds=3600),
repeated until it finds nothing):

* a run that waited three hours as pending — the claim stamps the
  heartbeat, so a reaper pass during the first step leaves it running, and
  the run ends completed with three success steps;
* a first step that took three hours — the end-of-step refresh makes the
  heartbeat fresh, so a reaper pass during the second step leaves the run
  running, and the run ends completed with three success steps;
* a step that outran the cutoff — the reaper fails the run and its running
  step and the stand-in then returns success: the executor's refresh
  changes no row, so it logs one warning naming the run, starts no further
  step, and writes nothing more — the run and its steps read exactly as
  the reaper left them, and the response reads failed with that one step;
* the same, with a step that fails as well — the stand-in raises after
  passing the reaper: no further step, no skipped step is added, and the
  run and its steps read as the reaper left them.
"""

import logging
from datetime import datetime

from app.db.connection import get_cursor
from app.ingest import service as ingest_service
from app.worker.loop import reap_stale_sequence_runs

SERVICE_LOGGER = "app.services.sequence_execution_service"


def _succeeded(pipeline_id: str) -> dict:
    return {
        "id": f"fake-run-{pipeline_id}",
        "pipeline_id": pipeline_id,
        "status": "succeeded",
    }


def _age_heartbeat(run_id: str) -> None:
    """Move the run's updated_at back three hours, as a three-hour step would."""
    with get_cursor() as cur:
        cur.execute(
            "UPDATE sequence_runs SET updated_at = NOW() - INTERVAL '3 hours' "
            "WHERE id = %s",
            (run_id,),
        )


def _reap_until_quiet() -> int:
    """Pass the reaper as another worker would, until a pass finalises nothing."""
    total = 0
    while True:
        finalised = reap_stale_sequence_runs(max_age_seconds=3600)
        total += finalised
        if finalised == 0:
            return total


def _run_status(run_id: str) -> str | None:
    with get_cursor() as cur:
        cur.execute("SELECT status FROM sequence_runs WHERE id = %s", (run_id,))
        row = cur.fetchone()
    return row["status"] if row else None


def _iso(row: dict) -> dict:
    for key, value in row.items():
        if isinstance(value, datetime):
            row[key] = value.isoformat()
    return row


def _run_row(run_id: str) -> dict:
    with get_cursor() as cur:
        cur.execute("SELECT * FROM sequence_runs WHERE id = %s", (run_id,))
        return _iso(dict(cur.fetchone()))


def _step_rows(run_id: str) -> list[dict]:
    with get_cursor() as cur:
        cur.execute(
            "SELECT * FROM sequence_run_steps WHERE run_id = %s "
            "ORDER BY created_at ASC",
            (run_id,),
        )
        return [_iso(dict(r)) for r in cur.fetchall()]


def _create_fixture(client, admin_headers, label: str) -> tuple[str, str]:
    """Create a pipeline, a sequence of three steps on it, and a pending run.

    Returns (pipeline_id, run_id).
    """
    pipeline_resp = client.post(
        "/api/pipelines", json={"name": f"p-{label}"}, headers=admin_headers
    )
    assert pipeline_resp.status_code == 201, pipeline_resp.text
    pipeline_id = pipeline_resp.json()["id"]

    seq_resp = client.post(
        "/api/load-sequences", json={"name": f"seq-{label}"}, headers=admin_headers
    )
    assert seq_resp.status_code == 201, seq_resp.text
    sequence_id = seq_resp.json()["id"]

    for order_index in range(3):
        step_resp = client.post(
            "/api/sequence-steps",
            json={
                "name": f"s{order_index + 1}",
                "sequence_id": sequence_id,
                "pipeline_id": pipeline_id,
                "order_index": order_index,
                "label": f"step {order_index + 1}",
            },
            headers=admin_headers,
        )
        assert step_resp.status_code == 201, step_resp.text

    run_resp = client.post(
        "/api/sequence-runs",
        json={"name": f"r-{label}", "sequence_id": sequence_id},
        headers=admin_headers,
    )
    assert run_resp.status_code == 201, run_resp.text
    return pipeline_id, run_resp.json()["id"]


def _execute(client, admin_headers, run_id: str) -> dict:
    resp = client.post(f"/api/sequence-runs/{run_id}/execute", headers=admin_headers)
    assert resp.status_code == 200, f"Execute returned {resp.status_code}: {resp.text}"
    return resp.json()


def test_issue1162_freeform(client, admin_headers, monkeypatch, caplog):
    monkeypatch.setattr("app.api.sequence_runs.INGEST_EXECUTOR", "inline")
    monkeypatch.setattr("app.api.sequence_runs.ENABLE_INAPI_EGRESS", True)

    # ------------------------------------------------------------------
    # A run that waited three hours as pending: the claim stamps the
    # heartbeat, so a reaper pass during the first step leaves it running.
    # ------------------------------------------------------------------
    pipeline_id, run_id = _create_fixture(client, admin_headers, "aged-pending")
    _age_heartbeat(run_id)

    calls: list[str] = []
    reaped: list[int] = []
    mid_step_status: list[str | None] = []

    def start_run_waited(pipeline, trigger="manual"):
        calls.append(pipeline)
        if len(calls) == 1:
            reaped.append(_reap_until_quiet())
            mid_step_status.append(_run_status(run_id))
        return _succeeded(pipeline)

    monkeypatch.setattr(ingest_service, "start_run", start_run_waited)
    body = _execute(client, admin_headers, run_id)
    assert calls == [pipeline_id] * 3
    assert reaped == [0]
    assert mid_step_status == ["running"]
    assert body["status"] == "completed"
    assert [step["status"] for step in body["steps"]] == ["success"] * 3

    # ------------------------------------------------------------------
    # A first step that took three hours: the end-of-step refresh makes
    # the heartbeat fresh, so a reaper pass during the second step leaves
    # the run running.
    # ------------------------------------------------------------------
    pipeline_id, run_id = _create_fixture(client, admin_headers, "aged-step")

    calls = []
    reaped = []
    mid_step_status = []

    def start_run_aged_step(pipeline, trigger="manual"):
        calls.append(pipeline)
        if len(calls) == 1:
            _age_heartbeat(run_id)
        elif len(calls) == 2:
            reaped.append(_reap_until_quiet())
            mid_step_status.append(_run_status(run_id))
        return _succeeded(pipeline)

    monkeypatch.setattr(ingest_service, "start_run", start_run_aged_step)
    body = _execute(client, admin_headers, run_id)
    assert calls == [pipeline_id] * 3
    assert reaped == [0]
    assert mid_step_status == ["running"]
    assert body["status"] == "completed"
    assert [step["status"] for step in body["steps"]] == ["success"] * 3

    # ------------------------------------------------------------------
    # A step that outran the cutoff: the reaper fails the run and its
    # running step; the stand-in then returns success — the executor's
    # refresh changes no row, so it stops and writes nothing more.
    # ------------------------------------------------------------------
    pipeline_id, run_id = _create_fixture(client, admin_headers, "outran")

    calls = []
    reaped = []
    left_behind: dict = {}

    def start_run_outran(pipeline, trigger="manual"):
        calls.append(pipeline)
        _age_heartbeat(run_id)
        reaped.append(_reap_until_quiet())
        left_behind["run"] = _run_row(run_id)
        left_behind["steps"] = _step_rows(run_id)
        return _succeeded(pipeline)

    monkeypatch.setattr(ingest_service, "start_run", start_run_outran)
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger=SERVICE_LOGGER):
        body = _execute(client, admin_headers, run_id)

    # No further step started.
    assert calls == [pipeline_id]
    assert reaped == [1]

    # The run and its steps read exactly as the reaper left them: status,
    # finished_at, updated_at, and the one failed step.
    assert body["status"] == "failed"
    assert {key: value for key, value in body.items() if key != "steps"} == left_behind[
        "run"
    ]
    assert body["steps"] == left_behind["steps"]
    assert [step["status"] for step in body["steps"]] == ["failed"]

    # One warning naming the run, on the service's own logger.
    warnings = [
        record
        for record in caplog.records
        if record.name == SERVICE_LOGGER and record.levelno == logging.WARNING
    ]
    assert len(warnings) == 1
    assert run_id in warnings[0].getMessage()

    # ------------------------------------------------------------------
    # The same, with a step that fails as well: the stand-in raises after
    # passing the reaper — no further step, no skipped step, and the run
    # and its steps read as the reaper left them.
    # ------------------------------------------------------------------
    pipeline_id, run_id = _create_fixture(client, admin_headers, "outran-raised")

    calls = []
    reaped = []
    left_behind = {}

    def start_run_outran_raised(pipeline, trigger="manual"):
        calls.append(pipeline)
        _age_heartbeat(run_id)
        reaped.append(_reap_until_quiet())
        left_behind["run"] = _run_row(run_id)
        left_behind["steps"] = _step_rows(run_id)
        raise RuntimeError("ingest boom")

    monkeypatch.setattr(ingest_service, "start_run", start_run_outran_raised)
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger=SERVICE_LOGGER):
        body = _execute(client, admin_headers, run_id)

    assert calls == [pipeline_id]
    assert reaped == [1]
    assert body["status"] == "failed"
    assert {key: value for key, value in body.items() if key != "steps"} == left_behind[
        "run"
    ]
    assert body["steps"] == left_behind["steps"]
    assert [step["status"] for step in body["steps"]] == ["failed"]

    warnings = [
        record
        for record in caplog.records
        if record.name == SERVICE_LOGGER and record.levelno == logging.WARNING
    ]
    assert len(warnings) == 1
    assert run_id in warnings[0].getMessage()
