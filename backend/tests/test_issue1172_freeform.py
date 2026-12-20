"""Proving test for issue #1172 — the reaper and the scheduler name their runs.

``reap_stale_sequence_runs`` (app/worker/loop.py) finalises each stale
``running`` sequence run in one transaction and, only after the pass's
transaction commits, logs one WARNING per finalised run — naming the run,
its sequence (``none`` for a run with none) and how many of its steps the
pass failed — in finalisation order, then the count line. A pass whose
transaction fails logs none of those lines, and the next pass logs.

``fire_due_sequences_once`` (app/worker/scheduling.py) skips a due sequence
that still has an open run and logs one WARNING naming that run; the skip is
deduplicated per held-back run, so repeated due checks for the same run stay
silent while a different run logs again, and a sequence that is not due is
named nowhere.
"""

import logging
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

import pytest

from app.db.connection import get_cursor
from app.worker import loop
from app.worker.scheduling import fire_due_sequences_once

LOOP_LOGGER = "app.worker.loop"
SCHED_LOGGER = "app.worker.scheduling"


def _uid(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex}"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(ts: datetime) -> str:
    return ts.isoformat()


def _insert_run(
    sequence_id, status, updated_at, started_at=None, triggered_by="manual"
):
    run_id = _uid("run")
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO sequence_runs "
            "(id, name, sequence_id, status, started_at, finished_at, triggered_by, "
            " created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s, NULL, %s, %s, %s)",
            (
                run_id,
                f"seed {run_id[:16]}",
                sequence_id,
                status,
                started_at,
                triggered_by,
                updated_at,
                updated_at,
            ),
        )
    return run_id


def _insert_step(run_id, status, updated_at, started_at=None, finished_at=None):
    step_id = _uid("step")
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO sequence_run_steps "
            "(id, name, run_id, step_id, status, started_at, finished_at, "
            " created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
            (
                step_id,
                f"step {step_id[:16]}",
                run_id,
                None,
                status,
                started_at,
                finished_at,
                updated_at,
                updated_at,
            ),
        )
    return step_id


def _insert_sequence(name, last_fired_at=None):
    """An enabled hourly sequence; ``last_fired_at=None`` means never fired (due)."""
    seq_id = _uid("seq")
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO load_sequences "
            "(id, name, schedule_cadence, schedule_enabled, last_fired_at, "
            " created_at, updated_at) "
            "VALUES (%s, %s, 'hourly', TRUE, %s, NOW(), NOW())",
            (seq_id, name, last_fired_at),
        )
    return seq_id


def _set_run_status(run_id, status):
    with get_cursor() as cur:
        cur.execute(
            "UPDATE sequence_runs SET status = %s, finished_at = %s, updated_at = %s "
            "WHERE id = %s",
            (status, _iso(_now()), _now(), run_id),
        )


def _run_row(run_id):
    with get_cursor() as cur:
        cur.execute(
            "SELECT status, finished_at, updated_at FROM sequence_runs WHERE id = %s",
            (run_id,),
        )
        return dict(cur.fetchone())


def _runs_for_sequence(sequence_id):
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, status, triggered_by FROM sequence_runs "
            "WHERE sequence_id = %s ORDER BY created_at, id",
            (sequence_id,),
        )
        return [dict(r) for r in cur.fetchall()]


def _warnings(records, logger_name):
    return [
        r for r in records if r.name == logger_name and r.levelno == logging.WARNING
    ]


def test_issue1172_freeform(monkeypatch, caplog):
    now = _now()

    # ------------------------------------------------------------------ #
    # 1. one pass, three stale runs: each finalised run is named          #
    # ------------------------------------------------------------------ #
    # Two sequences fired just now (not due), each with a running run,
    # three and two hours old: the first with a success and a running
    # step, the second with a success, a running and a pending step.
    seq_a = _insert_sequence("seq-a", last_fired_at=now)
    run_a = _insert_run(
        seq_a,
        "running",
        now - timedelta(hours=3),
        started_at=_iso(now - timedelta(hours=3)),
    )
    _insert_step(
        run_a,
        "success",
        now - timedelta(hours=3),
        started_at=_iso(now - timedelta(hours=3) + timedelta(seconds=1)),
        finished_at=_iso(now - timedelta(hours=3) + timedelta(seconds=2)),
    )
    _insert_step(
        run_a,
        "running",
        now - timedelta(hours=3),
        started_at=_iso(now - timedelta(hours=3) + timedelta(seconds=3)),
    )
    seq_b = _insert_sequence("seq-b", last_fired_at=now)
    run_b = _insert_run(
        seq_b,
        "running",
        now - timedelta(hours=2),
        started_at=_iso(now - timedelta(hours=2)),
    )
    _insert_step(
        run_b,
        "success",
        now - timedelta(hours=2),
        started_at=_iso(now - timedelta(hours=2) + timedelta(seconds=1)),
        finished_at=_iso(now - timedelta(hours=2) + timedelta(seconds=2)),
    )
    _insert_step(
        run_b,
        "running",
        now - timedelta(hours=2),
        started_at=_iso(now - timedelta(hours=2) + timedelta(seconds=3)),
    )
    _insert_step(run_b, "pending", now - timedelta(hours=2))
    # A running run with no sequence and no steps, ninety minutes old.
    run_c = _insert_run(None, "running", now - timedelta(minutes=90))
    # A third sequence fired just now, with a running run ten minutes old.
    seq_young = _insert_sequence("seq-young", last_fired_at=now)
    run_young = _insert_run(seq_young, "running", now - timedelta(minutes=10))

    caplog.clear()
    with caplog.at_level(logging.WARNING, logger=LOOP_LOGGER):
        reaped = loop.reap_stale_sequence_runs(max_age_seconds=3600)

    # The pass finalises the three stale runs (as many as it returns) and
    # leaves the young one running.
    assert reaped == 3
    assert _run_row(run_a)["status"] == "failed"
    assert _run_row(run_b)["status"] == "failed"
    assert _run_row(run_c)["status"] == "failed"
    assert _run_row(run_young)["status"] == "running"

    # One "sequence run reaped:" line per finalised run, in the order the
    # pass finalised them, the count line last.
    warnings = _warnings(caplog.records, LOOP_LOGGER)
    assert [r.getMessage() for r in warnings] == [
        f"sequence run reaped: run_id={run_a} sequence_id={seq_a} "
        f"reason=stale_running cutoff_seconds=3600 steps_failed=1",
        f"sequence run reaped: run_id={run_b} sequence_id={seq_b} "
        f"reason=stale_running cutoff_seconds=3600 steps_failed=2",
        f"sequence run reaped: run_id={run_c} sequence_id=none "
        f"reason=stale_running cutoff_seconds=3600 steps_failed=0",
        "finalised 3 stale sequence run(s)",
    ]
    # The first line's record carries the six structured attributes.
    assert warnings[0].event == "sequence_run_reaped"
    assert warnings[0].run_id == run_a
    assert warnings[0].sequence_id == seq_a
    assert warnings[0].reason == "stale_running"
    assert warnings[0].cutoff_seconds == 3600
    assert warnings[0].steps_failed == 1
    # The third line's sequence_id attribute is None (a run with no sequence).
    assert warnings[2].sequence_id is None
    assert warnings[2].run_id == run_c
    assert warnings[2].steps_failed == 0
    # The young run is named nowhere.
    assert not any(run_young in r.getMessage() for r in caplog.records)

    # ------------------------------------------------------------------ #
    # 2. a pass that does not commit: no line, and the next pass logs     #
    # ------------------------------------------------------------------ #
    stale_seq = _insert_sequence("stale-seq", last_fired_at=now)
    stale_run = _insert_run(
        stale_seq,
        "running",
        now - timedelta(hours=4),
        started_at=_iso(now - timedelta(hours=4)),
    )
    _insert_step(
        stale_run,
        "running",
        now - timedelta(hours=4),
        started_at=_iso(now - timedelta(hours=4) + timedelta(seconds=1)),
    )

    real_get_cursor = loop.get_cursor

    @contextmanager
    def failing_get_cursor():
        # Let the reaper's block end, then raise inside the real context
        # manager's exit, so the pass's transaction rolls back.
        with real_get_cursor() as cur:
            yield cur
            raise RuntimeError("simulated failure after the reaper's block")

    monkeypatch.setattr(loop, "get_cursor", failing_get_cursor)
    caplog.clear()
    with (
        caplog.at_level(logging.WARNING, logger=LOOP_LOGGER),
        pytest.raises(RuntimeError),
    ):
        loop.reap_stale_sequence_runs(max_age_seconds=3600)

    # The transaction rolled back: the run is still running...
    assert _run_row(stale_run)["status"] == "running"
    # ...and no warning was logged from the loop logger.
    assert _warnings(caplog.records, LOOP_LOGGER) == []

    # Without the wrapper, the next pass fails the run and logs its line.
    monkeypatch.setattr(loop, "get_cursor", real_get_cursor)
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger=LOOP_LOGGER):
        reaped = loop.reap_stale_sequence_runs(max_age_seconds=3600)
    assert reaped == 1
    assert _run_row(stale_run)["status"] == "failed"
    assert [r.getMessage() for r in _warnings(caplog.records, LOOP_LOGGER)] == [
        f"sequence run reaped: run_id={stale_run} sequence_id={stale_seq} "
        f"reason=stale_running cutoff_seconds=3600 steps_failed=1",
        "finalised 1 stale sequence run(s)",
    ]

    # ------------------------------------------------------------------ #
    # 3. a due sequence held back: the scheduler names the open run       #
    # ------------------------------------------------------------------ #
    # A sequence never fired (so due) with a pending run twenty minutes
    # old; a sequence fired just now (so not due) with a running run.
    due_seq = _insert_sequence("due-held")
    due_run = _insert_run(due_seq, "pending", _now() - timedelta(minutes=20))
    notdue_seq = _insert_sequence("notdue-held", last_fired_at=_now())
    _insert_run(notdue_seq, "running", _now() - timedelta(minutes=1))

    caplog.clear()
    with caplog.at_level(logging.WARNING, logger=SCHED_LOGGER):
        created = fire_due_sequences_once()

    # Nothing fires for the due sequence; one skip line names its pending run.
    assert created == []
    skips = _warnings(caplog.records, SCHED_LOGGER)
    assert [r.getMessage() for r in skips] == [
        f"sequence schedule skipped: sequence_id={due_seq} run_id={due_run} "
        f"run_status=pending reason=open_run"
    ]
    assert skips[0].event == "sequence_schedule_skipped"
    assert skips[0].sequence_id == due_seq
    assert skips[0].run_id == due_run
    assert skips[0].run_status == "pending"
    assert skips[0].reason == "open_run"
    # The sequence that is not due is named nowhere.
    assert not any(notdue_seq in r.getMessage() for r in caplog.records)

    # A second call logs nothing for the same held-back run.
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger=SCHED_LOGGER):
        assert fire_due_sequences_once() == []
    assert _warnings(caplog.records, SCHED_LOGGER) == []

    # The pending run completes and a running run takes its place: a
    # different run, so it is named again...
    _set_run_status(due_run, "completed")
    due_running = _insert_run(due_seq, "running", _now() - timedelta(minutes=1))
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger=SCHED_LOGGER):
        assert fire_due_sequences_once() == []
    assert [r.getMessage() for r in _warnings(caplog.records, SCHED_LOGGER)] == [
        f"sequence schedule skipped: sequence_id={due_seq} run_id={due_running} "
        f"run_status=running reason=open_run"
    ]
    # ...and the call after it logs nothing.
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger=SCHED_LOGGER):
        assert fire_due_sequences_once() == []
    assert _warnings(caplog.records, SCHED_LOGGER) == []

    # The running run fails: the next call fires the sequence and logs no
    # skip.
    _set_run_status(due_running, "failed")
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger=SCHED_LOGGER):
        created = fire_due_sequences_once()
    assert len(created) == 1
    pending_rows = [r for r in _runs_for_sequence(due_seq) if r["status"] == "pending"]
    assert len(pending_rows) == 1
    assert pending_rows[0]["id"] == created[0]
    assert pending_rows[0]["triggered_by"] == "schedule"
    assert _warnings(caplog.records, SCHED_LOGGER) == []
