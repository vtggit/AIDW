"""Proof for issue #1198 — sequence runs and steps keep why they ended.

Runs execute in the API with a stand-in for ``start_run`` playing the loads
that need a source. After each run, the reasons are the same in the
execution answer, in the run read by id, in the list of runs, and in each
step read by id — all as a non-admin user.

Scenarios: a four-step run (success, switched off, a load's own failure
words, a step behind the failure); a run where nothing failed but a
pipeline was switched off; a pipeline without a dataset and a step
without a pipeline played by the real ``start_run``; a load whose run was
deleted and one whose run ended with no reason of its own; ``ValueError``
and ``KeyError`` carrying a value, which keep only fixed words but log
the value; a 3,000-character reason cut to 1,024 in both columns; a
second step outliving the time limit so the reaper ends the run while it
loads, writing nothing afterwards; a run reaped before its first step;
several non-terminal steps reaped, naming the earliest; and the migration
going back and forth while the runs stay.
"""

import logging

from app.db.connection import get_cursor
from app.ingest import service as ingest_service
from app.ingest.service import PipelineDisabled
from app.worker.loop import reap_stale_sequence_runs
from tests.test_issue885_freeform import _alembic

GENERIC = "an unexpected error; the server log has the details"
DISABLED = "this pipeline is disabled; enable it to load it"
SERVICE_LOGGER = "app.services.sequence_execution_service"


def _succeeded(pipeline_id: str) -> dict:
    return {
        "id": f"fake-run-{pipeline_id}",
        "pipeline_id": pipeline_id,
        "status": "succeeded",
    }


def _make_pipeline(client, admin_headers, label: str) -> str:
    resp = client.post(
        "/api/pipelines", json={"name": f"p-{label}"}, headers=admin_headers
    )
    assert resp.status_code == 201, resp.text
    return resp.json()["id"]


def _make_sequence(client, admin_headers, label: str, steps) -> tuple[str, str]:
    """Create a sequence with ``steps`` as (name, pipeline_id) pairs and a run."""
    seq_resp = client.post(
        "/api/load-sequences",
        json={"name": f"seq-{label}"},
        headers=admin_headers,
    )
    assert seq_resp.status_code == 201, seq_resp.text
    sequence_id = seq_resp.json()["id"]
    for order_index, (name, pipeline_id) in enumerate(steps):
        step_resp = client.post(
            "/api/sequence-steps",
            json={
                "name": name,
                "sequence_id": sequence_id,
                "pipeline_id": pipeline_id,
                "order_index": order_index,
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
    return sequence_id, run_resp.json()["id"]


def _execute(client, admin_headers, run_id: str) -> dict:
    resp = client.post(f"/api/sequence-runs/{run_id}/execute", headers=admin_headers)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _get_run(client, headers, run_id: str) -> dict:
    resp = client.get(f"/api/sequence-runs/{run_id}", headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _summaries(body: dict) -> list[tuple[str, str, str | None]]:
    return [
        (step["name"], step["status"], step["error_detail"]) for step in body["steps"]
    ]


def _assert_reasons_agree(
    client, user_headers, executed, run_id, expected_steps, expected_run_detail
):
    """The reasons agree across the execution answer, the run read, the
    list, and every step read — as a non-admin user."""
    assert executed["id"] == run_id
    assert executed["error_detail"] == expected_run_detail
    assert _summaries(executed) == expected_steps

    by_id = _get_run(client, user_headers, run_id)
    assert by_id["error_detail"] == expected_run_detail
    assert _summaries(by_id) == expected_steps

    listed = client.get(
        "/api/sequence-runs",
        params={"sequence_id": by_id["sequence_id"]},
        headers=user_headers,
    )
    assert listed.status_code == 200, listed.text
    row = next(r for r in listed.json() if r["id"] == run_id)
    assert row["status"] == by_id["status"]
    assert row["error_detail"] == expected_run_detail

    for step in by_id["steps"]:
        each = client.get(f"/api/sequence-run-steps/{step['id']}", headers=user_headers)
        assert each.status_code == 200, each.text
        assert each.json() == step


def _age_heartbeat(run_id: str) -> None:
    with get_cursor() as cur:
        cur.execute(
            "UPDATE sequence_runs SET updated_at = NOW() - INTERVAL '3 hours' "
            "WHERE id = %s",
            (run_id,),
        )


def _reap_until_quiet() -> int:
    total = 0
    while True:
        finalised = reap_stale_sequence_runs(max_age_seconds=3600)
        total += finalised
        if finalised == 0:
            return total


def _iso(row: dict) -> dict:
    from datetime import datetime

    return {
        key: (value.isoformat() if isinstance(value, datetime) else value)
        for key, value in row.items()
    }


def _run_row(run_id: str) -> dict:
    with get_cursor() as cur:
        cur.execute("SELECT * FROM sequence_runs WHERE id = %s", (run_id,))
        return _iso(dict(cur.fetchone()))


def _step_rows(run_id: str) -> list[dict]:
    with get_cursor() as cur:
        cur.execute(
            "SELECT * FROM sequence_run_steps WHERE run_id = %s "
            "ORDER BY created_at ASC, id ASC",
            (run_id,),
        )
        return [_iso(dict(r)) for r in cur.fetchall()]


def _assert_logged_with_traceback(caplog, secret: str) -> None:
    for record in caplog.records:
        if (
            record.name == SERVICE_LOGGER
            and record.exc_info is not None
            and secret in str(record.exc_info[1])
        ):
            return
    raise AssertionError(f"{secret!r} was not logged with a traceback")


def _error_detail_columns() -> dict:
    with get_cursor() as cur:
        cur.execute(
            "SELECT table_name, character_maximum_length, column_default "
            "FROM information_schema.columns "
            "WHERE column_name = 'error_detail' "
            "AND table_name IN ('sequence_runs', 'sequence_run_steps')"
        )
        return {
            row["table_name"]: (row["character_maximum_length"], row["column_default"])
            for row in cur.fetchall()
        }


def test_issue1198_freeform(client, admin_headers, user_headers, monkeypatch, caplog):
    monkeypatch.setattr("app.api.sequence_runs.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.api.sequence_runs.INGEST_EXECUTOR", "inline")
    real_start_run = ingest_service.start_run
    monkeypatch.setattr(ingest_service, "start_run", _succeeded)

    # ------------------------------------------------------------------
    # Non-admin identity: admin-only routes refuse, reads answer, and
    # no token is unauthenticated.
    # ------------------------------------------------------------------
    pipeline_auth = _make_pipeline(client, admin_headers, "auth")
    sequence_auth, run_auth = _make_sequence(
        client, admin_headers, "auth", [("auth-step", pipeline_auth)]
    )
    assert (
        client.post(
            "/api/pipelines", json={"name": "nope"}, headers=user_headers
        ).status_code
        == 403
    )
    assert client.post("/api/pipelines", json={"name": "nope"}).status_code == 401
    assert (
        client.post(
            "/api/load-sequences", json={"name": "nope"}, headers=user_headers
        ).status_code
        == 403
    )
    assert client.post("/api/load-sequences", json={"name": "nope"}).status_code == 401
    assert (
        client.post(
            "/api/sequence-steps",
            json={
                "name": "nope",
                "sequence_id": sequence_auth,
                "pipeline_id": pipeline_auth,
                "order_index": 99,
            },
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/sequence-runs",
            json={"name": "nope", "sequence_id": sequence_auth},
            headers=user_headers,
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/sequence-runs",
            json={"name": "nope", "sequence_id": sequence_auth},
        ).status_code
        == 401
    )
    assert (
        client.post(
            f"/api/sequence-runs/{run_auth}/execute", headers=user_headers
        ).status_code
        == 403
    )
    assert client.post(f"/api/sequence-runs/{run_auth}/execute").status_code == 401

    # A new run cannot be sent a reason: the field stays unset.
    sent = client.post(
        "/api/sequence-runs",
        json={"name": "no-reason-sent", "error_detail": "hacked"},
        headers=admin_headers,
    )
    assert sent.status_code == 201, sent.text
    assert sent.json()["error_detail"] is None

    executed = _execute(client, admin_headers, run_auth)
    _assert_reasons_agree(
        client,
        user_headers,
        executed,
        run_auth,
        [("auth-step", "success", None)],
        None,
    )

    # ------------------------------------------------------------------
    # Four steps: success, switched off, the load's own words, behind it.
    # ------------------------------------------------------------------
    pipeline_ok = _make_pipeline(client, admin_headers, "four-ok")
    pipeline_off = _make_pipeline(client, admin_headers, "four-off")
    pipeline_fail = _make_pipeline(client, admin_headers, "four-fail")
    pipeline_behind = _make_pipeline(client, admin_headers, "four-behind")
    _, run_four = _make_sequence(
        client,
        admin_headers,
        "four",
        [
            ("Alpha", pipeline_ok),
            ("Beta", pipeline_off),
            ("Stock items", pipeline_fail),
            ("Gamma", pipeline_behind),
        ],
    )
    calls: list[str] = []

    def start_run_four(pipeline_id, trigger="manual"):
        calls.append(pipeline_id)
        if pipeline_id == pipeline_off:
            raise PipelineDisabled(DISABLED)
        if pipeline_id == pipeline_fail:
            return {
                "id": "load-1",
                "pipeline_id": pipeline_id,
                "status": "failed",
                "error_detail": "HTTP Error 503: busy",
            }
        return _succeeded(pipeline_id)

    monkeypatch.setattr(ingest_service, "start_run", start_run_four)
    executed = _execute(client, admin_headers, run_four)
    assert calls == [pipeline_ok, pipeline_off, pipeline_fail]
    assert executed["status"] == "failed"
    _assert_reasons_agree(
        client,
        user_headers,
        executed,
        run_four,
        [
            ("Alpha", "success", None),
            ("Beta", "skipped", DISABLED),
            ("Stock items", "failed", "HTTP Error 503: busy"),
            ("Gamma", "skipped", "an earlier step failed"),
        ],
        "Stock items: HTTP Error 503: busy",
    )

    # ------------------------------------------------------------------
    # Nothing failed: no reason on the run or the worked step, only the
    # switched-off step keeps one.
    # ------------------------------------------------------------------
    _, run_quiet = _make_sequence(
        client,
        admin_headers,
        "quiet",
        [("Quiet ok", pipeline_ok), ("Quiet off", pipeline_off)],
    )
    executed = _execute(client, admin_headers, run_quiet)
    assert executed["status"] == "completed"
    _assert_reasons_agree(
        client,
        user_headers,
        executed,
        run_quiet,
        [("Quiet ok", "success", None), ("Quiet off", "skipped", DISABLED)],
        None,
    )

    # ------------------------------------------------------------------
    # The real start_run: a pipeline without a dataset, and a step
    # without a pipeline.
    # ------------------------------------------------------------------
    pipeline_bare = _make_pipeline(client, admin_headers, "bare")
    monkeypatch.setattr(ingest_service, "start_run", real_start_run)
    _, run_bare = _make_sequence(
        client, admin_headers, "bare", [("No dataset", pipeline_bare)]
    )
    executed = _execute(client, admin_headers, run_bare)
    _assert_reasons_agree(
        client,
        user_headers,
        executed,
        run_bare,
        [("No dataset", "failed", "pipeline has no dataset_id to ingest")],
        "No dataset: pipeline has no dataset_id to ingest",
    )

    _, run_no_pipeline = _make_sequence(
        client, admin_headers, "no-pipeline", [("No pipeline", None)]
    )
    executed = _execute(client, admin_headers, run_no_pipeline)
    _assert_reasons_agree(
        client,
        user_headers,
        executed,
        run_no_pipeline,
        [("No pipeline", "failed", "pipeline not found")],
        "No pipeline: pipeline not found",
    )

    # ------------------------------------------------------------------
    # Loads that ended without a reason of their own.
    # ------------------------------------------------------------------
    def start_run_deleted(pipeline_id, trigger="manual"):
        return {"id": "gone", "pipeline_id": pipeline_id, "status": "deleted"}

    monkeypatch.setattr(ingest_service, "start_run", start_run_deleted)
    _, run_deleted = _make_sequence(
        client, admin_headers, "deleted", [("Deleted load", pipeline_ok)]
    )
    executed = _execute(client, admin_headers, run_deleted)
    _assert_reasons_agree(
        client,
        user_headers,
        executed,
        run_deleted,
        [("Deleted load", "failed", "the load ended as deleted")],
        "Deleted load: the load ended as deleted",
    )

    def start_run_failed_plain(pipeline_id, trigger="manual"):
        return {"id": "ended", "pipeline_id": pipeline_id, "status": "failed"}

    monkeypatch.setattr(ingest_service, "start_run", start_run_failed_plain)
    _, run_plain = _make_sequence(
        client, admin_headers, "plain", [("Plain end", pipeline_ok)]
    )
    executed = _execute(client, admin_headers, run_plain)
    _assert_reasons_agree(
        client,
        user_headers,
        executed,
        run_plain,
        [("Plain end", "failed", "the load ended as failed")],
        "Plain end: the load ended as failed",
    )

    # ------------------------------------------------------------------
    # Unclassified errors: fixed words in both columns, the value only
    # in the log, with a traceback.
    # ------------------------------------------------------------------
    def start_run_value_error(pipeline_id, trigger="manual"):
        raise ValueError("boom SECRET-VALUE-42")

    monkeypatch.setattr(ingest_service, "start_run", start_run_value_error)
    _, run_value = _make_sequence(
        client, admin_headers, "value", [("Value step", pipeline_ok)]
    )
    caplog.clear()
    with caplog.at_level(logging.ERROR, logger=SERVICE_LOGGER):
        executed = _execute(client, admin_headers, run_value)
    assert "SECRET-VALUE-42" not in executed["error_detail"]
    assert all(
        "SECRET-VALUE-42" not in (step["error_detail"] or "")
        for step in executed["steps"]
    )
    _assert_reasons_agree(
        client,
        user_headers,
        executed,
        run_value,
        [("Value step", "failed", GENERIC)],
        f"Value step: {GENERIC}",
    )
    _assert_logged_with_traceback(caplog, "SECRET-VALUE-42")

    def start_run_key_error(pipeline_id, trigger="manual"):
        raise KeyError("SECRET-KEY-99")

    monkeypatch.setattr(ingest_service, "start_run", start_run_key_error)
    _, run_key = _make_sequence(
        client, admin_headers, "key", [("Key step", pipeline_ok)]
    )
    caplog.clear()
    with caplog.at_level(logging.ERROR, logger=SERVICE_LOGGER):
        executed = _execute(client, admin_headers, run_key)
    assert "SECRET-KEY-99" not in executed["error_detail"]
    assert all(
        "SECRET-KEY-99" not in (step["error_detail"] or "")
        for step in executed["steps"]
    )
    _assert_reasons_agree(
        client,
        user_headers,
        executed,
        run_key,
        [("Key step", "failed", GENERIC)],
        f"Key step: {GENERIC}",
    )
    _assert_logged_with_traceback(caplog, "SECRET-KEY-99")

    # ------------------------------------------------------------------
    # A 3,000-character reason holds 1,024 in both columns and the run
    # has ended.
    # ------------------------------------------------------------------
    def start_run_long(pipeline_id, trigger="manual"):
        return {
            "id": "long",
            "pipeline_id": pipeline_id,
            "status": "failed",
            "error_detail": "x" * 3000,
        }

    monkeypatch.setattr(ingest_service, "start_run", start_run_long)
    _, run_long = _make_sequence(
        client, admin_headers, "long", [("Long reason", pipeline_ok)]
    )
    executed = _execute(client, admin_headers, run_long)
    assert executed["status"] == "failed"
    assert executed["finished_at"] is not None
    _assert_reasons_agree(
        client,
        user_headers,
        executed,
        run_long,
        [("Long reason", "failed", "x" * 1023 + "…")],
        ("Long reason: " + "x" * 3000)[:1023] + "…",
    )
    assert len(executed["error_detail"]) == 1024
    assert len(executed["steps"][0]["error_detail"]) == 1024

    # ------------------------------------------------------------------
    # A reason holding a NUL byte, which a text column cannot hold, is
    # kept without it, and the run has ended.
    # ------------------------------------------------------------------
    def start_run_nul(pipeline_id, trigger="manual"):
        return {
            "id": "nul",
            "pipeline_id": pipeline_id,
            "status": "failed",
            "error_detail": "bad\x00byte",
        }

    monkeypatch.setattr(ingest_service, "start_run", start_run_nul)
    _, run_nul = _make_sequence(
        client, admin_headers, "nul", [("Nul reason", pipeline_ok)]
    )
    executed = _execute(client, admin_headers, run_nul)
    assert executed["status"] == "failed"
    assert executed["finished_at"] is not None
    _assert_reasons_agree(
        client,
        user_headers,
        executed,
        run_nul,
        [("Nul reason", "failed", "badbyte")],
        "Nul reason: badbyte",
    )

    # ------------------------------------------------------------------
    # The second of three steps outlives the time limit: the clean-up
    # ends the run while it loads, and nothing is written afterwards.
    # ------------------------------------------------------------------
    _, run_reaped = _make_sequence(
        client,
        admin_headers,
        "reaped",
        [("s1", pipeline_ok), ("s2", pipeline_ok), ("s3", pipeline_ok)],
    )
    calls = []
    reaped: list[int] = []
    left_behind: dict = {}

    def start_run_outran(pipeline_id, trigger="manual"):
        calls.append(pipeline_id)
        if len(calls) == 2:
            _age_heartbeat(run_reaped)
            reaped.append(_reap_until_quiet())
            left_behind["run"] = _run_row(run_reaped)
            left_behind["steps"] = _step_rows(run_reaped)
        return _succeeded(pipeline_id)

    monkeypatch.setattr(ingest_service, "start_run", start_run_outran)
    executed = _execute(client, admin_headers, run_reaped)
    assert calls == [pipeline_ok, pipeline_ok]
    assert reaped == [1]
    assert {
        key: value for key, value in executed.items() if key != "steps"
    } == left_behind["run"]
    assert executed["steps"] == left_behind["steps"]
    _assert_reasons_agree(
        client,
        user_headers,
        executed,
        run_reaped,
        [
            ("s1", "success", None),
            ("s2", "failed", "cut off before it ended"),
        ],
        "s2: cut off before it ended",
    )

    # ------------------------------------------------------------------
    # A run reaped before its first step keeps the reason alone.
    # ------------------------------------------------------------------
    _, run_died = _make_sequence(
        client, admin_headers, "died", [("never reached", pipeline_ok)]
    )
    with get_cursor() as cur:
        cur.execute(
            "UPDATE sequence_runs SET status = 'running', "
            "updated_at = NOW() - INTERVAL '3 hours' WHERE id = %s",
            (run_died,),
        )
    assert reap_stale_sequence_runs(max_age_seconds=3600) == 1
    died = _get_run(client, user_headers, run_died)
    assert died["status"] == "failed"
    assert died["error_detail"] == "cut off before it ended"
    assert died["steps"] == []

    # ------------------------------------------------------------------
    # Several non-terminal steps: the run names the earliest, by
    # created_at with id as the tie-breaker.
    # ------------------------------------------------------------------
    _, run_tie = _make_sequence(
        client, admin_headers, "tie", [("tie step", pipeline_ok)]
    )
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO sequence_run_steps "
            "(id, name, run_id, step_id, status, started_at, finished_at, "
            "created_at, updated_at) VALUES (%s, %s, %s, NULL, 'running', "
            "NULL, NULL, '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00')",
            ("1198-zzz", "tie-zzz", run_tie),
        )
        cur.execute(
            "INSERT INTO sequence_run_steps "
            "(id, name, run_id, step_id, status, started_at, finished_at, "
            "created_at, updated_at) VALUES (%s, %s, %s, NULL, 'pending', "
            "NULL, NULL, '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00')",
            ("1198-aaa", "tie-aaa", run_tie),
        )
        cur.execute(
            "UPDATE sequence_runs SET status = 'running', "
            "updated_at = NOW() - INTERVAL '3 hours' WHERE id = %s",
            (run_tie,),
        )
    assert reap_stale_sequence_runs(max_age_seconds=3600) == 1
    tie = _get_run(client, user_headers, run_tie)
    assert tie["error_detail"] == "tie-aaa: cut off before it ended"
    assert [(s["name"], s["status"], s["error_detail"]) for s in tie["steps"]] == [
        ("tie-aaa", "failed", "cut off before it ended"),
        ("tie-zzz", "failed", "cut off before it ended"),
    ]

    # ------------------------------------------------------------------
    # The migration goes back and forth; the runs stay.
    # ------------------------------------------------------------------
    _, run_migration = _make_sequence(
        client, admin_headers, "migration", [("kept", pipeline_ok)]
    )
    assert _error_detail_columns() == {
        "sequence_runs": (1024, None),
        "sequence_run_steps": (1024, None),
    }
    _alembic("downgrade", "0118_discovery_run_error_detail")
    assert _error_detail_columns() == {}
    _alembic("upgrade", "head")
    assert _error_detail_columns() == {
        "sequence_runs": (1024, None),
        "sequence_run_steps": (1024, None),
    }
    kept = _get_run(client, user_headers, run_migration)
    assert kept["id"] == run_migration
    assert kept["error_detail"] is None
