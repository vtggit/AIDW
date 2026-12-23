"""Service for executing sequence runs step-by-step."""

import logging
from datetime import datetime, timezone

import psycopg2

from app.db.connection import get_cursor
from app.repositories.sequence_run_steps_postgres_repository import (
    SequenceRunStepPostgresRepository,
)
from app.repositories.sequence_runs_postgres_repository import (
    SequenceRunPostgresRepository,
)

logger = logging.getLogger(__name__)

_run_repo = SequenceRunPostgresRepository()
_run_step_repo = SequenceRunStepPostgresRepository()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


_GENERIC_FAILURE_DETAIL = "an unexpected error; the server log has the details"
_SKIPPED_AFTER_FAILURE_DETAIL = "an earlier step failed"
_ERROR_DETAIL_MAX_LENGTH = 1024


def _bounded_detail(text: str | None) -> str | None:
    """Bound a stored reason to the column width, dropping NUL bytes.

    A reason longer than the column cannot be written and would leave the
    run running, so the excess is replaced by a single ellipsis.
    """
    if text is None:
        return None
    if not isinstance(text, str):
        text = str(text)
    text = text.replace("\x00", "")
    if len(text) > _ERROR_DETAIL_MAX_LENGTH:
        return text[: _ERROR_DETAIL_MAX_LENGTH - 1] + "…"
    return text


def _detail_from_run_body(run_body: object) -> str:
    """The reason for a step whose load returned a non-succeeded run body."""
    if isinstance(run_body, dict):
        detail = _bounded_detail(run_body.get("error_detail"))
        if detail:
            return detail
        status = run_body.get("status")
        if isinstance(status, str) and status.replace("\x00", ""):
            return (
                _bounded_detail(f"the load ended as {status}")
                or _GENERIC_FAILURE_DETAIL
            )
    return _GENERIC_FAILURE_DETAIL


def _detail_from_exception(exc: Exception) -> str:
    """The reason stored for a raised failure.

    Classified domain errors keep their text; anything else degrades to a
    fixed phrase so no part of an unclassified message is stored. A
    ``KeyError`` is a ``LookupError`` but not the plain one raised for a
    missing pipeline, so it degrades too.
    """
    from app.ingest.service import IngestError

    if isinstance(exc, IngestError) or type(exc) is LookupError:
        detail = _bounded_detail(str(exc))
        if detail:
            return detail
    return _GENERIC_FAILURE_DETAIL


def _touch_running_run(run_id: str) -> bool:
    """Refresh the run's updated_at heartbeat while it is still running.

    The worker's reaper reads updated_at to decide whether the executor is
    alive, so the executor refreshes it at the end of every step. Answers
    whether a row changed: no row means the run stopped being running while
    the step ran (the worker failed it, or it was deleted) and the executor
    must stop.
    """
    with get_cursor() as cur:
        cur.execute(
            "UPDATE sequence_runs SET updated_at = %s "
            "WHERE id = %s AND status = 'running'",
            (_now_iso(), run_id),
        )
        return cur.rowcount > 0


def _finish_run(
    run_id: str, final_status: str, error_detail: str | None = None
) -> None:
    """Write the run's final status with finished_at and the heartbeat, fenced
    on the run still being running: a run the reaper already failed (or that
    was deleted) is left exactly as it stands. A failed run's reason is
    written together with its status; any other final status keeps none."""
    now = _now_iso()
    with get_cursor() as cur:
        cur.execute(
            "UPDATE sequence_runs "
            "SET status = %s, error_detail = %s, finished_at = %s, updated_at = %s "
            "WHERE id = %s AND status = 'running'",
            (final_status, _bounded_detail(error_detail), now, now, run_id),
        )


def _require_final_run(final_run: dict | None, run_id: str) -> dict:
    """Return the final run state, or raise 5xx if the row vanished mid-execution."""
    from fastapi import HTTPException, status

    if final_run is None:
        # The run existed at claim time but is gone now: an internal invariant
        # broke, so report a 5xx rather than guessing 404 or fabricating state.
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"SequenceRun '{run_id}' disappeared during execution.",
        )
    return final_run


def execute_sequence_run(run_id: str) -> dict:
    """Execute a pending sequence run.

    1. Verify the run exists and is in 'pending' status (409 otherwise).
    2. Mark the run as 'running' with started_at, stamping updated_at as the
       claim time — the worker's reaper reads updated_at as the executor's
       heartbeat, so a run that waited long as pending must not look stale
       the moment it starts.
    3. Fetch all steps for the run's sequence, ordered by order_index.
    4. For each step:
       a. Create a sequence_run_steps row with status='pending'.
       b. Attempt to trigger the pipeline via the ingest service directly.
       c. When the pipeline returns or raises, refresh the run's updated_at
          before writing anything about the step.
       d. On success: mark step 'success' with finished_at.
       e. On a switched-off pipeline (PipelineDisabled): refresh the run's
          updated_at first, as at the end of every step — and stop in the
          same way when the run is no longer running — then mark the step
          'skipped' with neither started_at nor finished_at, like the steps
          skipped after a failure, and go on with the next step; a run whose
          steps all load or are skipped this way ends 'completed'.
       f. On any other failure: mark step 'failed' with finished_at, then
          mark all remaining steps as 'skipped', mark run as 'failed', and
          return immediately.
    5. A refresh that changes no row — the worker failed the run while the
       step ran, or the run was deleted — stops the executor: one warning
       naming the run and the step, no further step, and nothing more
       written to the run or its steps.
    6. If all steps succeed: mark run as 'completed' with finished_at.
    7. Return the final run state including its steps.

    Returns a dict representing the run (with an added 'steps' key) even when steps failed.

    When the atomic claim UPDATE affects 0 rows (the row changed or disappeared
    after the initial read), the run is re-read on a fresh connection: 404 if it
    was deleted, 409 if it is no longer pending, 5xx if the re-read fails with a
    database error.
    """
    from fastapi import HTTPException, status

    # Postgres text cannot store NUL, so a run id containing NUL bytes can never
    # match a row — but psycopg2 refuses to quote such a parameter (ValueError,
    # which would surface as a 500). Answer 404 like any other unknown id.
    if isinstance(run_id, str) and "\x00" in run_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"SequenceRun '{run_id}' not found.",
        )

    # 1. Fetch and validate run status
    run = _run_repo.get_by_id(run_id)
    if run is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"SequenceRun '{run_id}' not found.",
        )

    # The database defaults status to 'pending' on create. It may be None in the dict
    # if the column was NULL (though the constraint should prevent that). Treat None as pending.
    current_status = run.get("status") or "pending"

    if current_status != "pending":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"SequenceRun '{run_id}' is not pending (current status: {current_status}).",
        )

    # 2. Atomically claim the run: pending → running.
    # The status column is nullable with no default; a run created through the
    # API has status NULL, which COALESCE treats as 'pending'.
    # updated_at is stamped with the claim because the worker's reaper reads
    # it as the executor's heartbeat: a run that waited long as pending must
    # not be reaped the moment it starts.
    now = _now_iso()
    with get_cursor() as cur:
        cur.execute(
            "UPDATE sequence_runs "
            "SET status = 'running', "
            "started_at = COALESCE(started_at, %s), "
            "updated_at = %s "
            "WHERE id = %s "
            "AND COALESCE(status, 'pending') = 'pending'",
            (now, now, run_id),
        )
        claimed = cur.rowcount > 0

    if not claimed:
        # The row changed (or disappeared) between the initial read and the
        # claim UPDATE above. Diagnose with a re-read on a fresh connection —
        # the claim transaction is already closed, so the re-read is a new
        # transaction that observes the latest committed state, not the claim
        # transaction's snapshot.
        try:
            rechecked = _run_repo.get_by_id(run_id)
        except psycopg2.Error:
            # The re-read itself failed on a database/connection error: report
            # a 5xx rather than guessing 404 or 409.
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"SequenceRun '{run_id}' could not be re-checked.",
            )
        if rechecked is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"SequenceRun '{run_id}' not found.",
            )
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"SequenceRun '{run_id}' is not pending.",
        )

    sequence_id = run["sequence_id"]

    # 3. Fetch steps ordered by order_index
    with get_cursor() as cur:
        cur.execute(
            "SELECT * FROM sequence_steps WHERE sequence_id = %s ORDER BY order_index ASC",
            (sequence_id,),
        )
        steps = [dict(r) for r in cur.fetchall()]

    if not steps:
        # No steps to execute — mark as completed immediately
        _finish_run(run_id, "completed")
        final_run = _require_final_run(_run_repo.get_by_id(run_id), run_id)
        return {**final_run, "steps": []}

    # 4. Process each step
    failed = False
    stopped = False
    for idx, step in enumerate(steps):
        if failed:
            break

        step_id = step["id"]
        pipeline_id = step["pipeline_id"]
        step_name = step.get("name", f"step-{idx}")

        # 4a. Create run_step row with status='pending'
        run_step_data = {
            "name": step_name,
            "run_id": run_id,
            "step_id": step_id,
            "status": "pending",
            "started_at": None,
            "finished_at": None,
        }
        run_step = _run_step_repo.create(run_step_data)
        run_step_id = run_step["id"]

        # Mark as running
        step_start = _now_iso()
        _run_step_repo.update(
            run_step_id, {"status": "running", "started_at": step_start}
        )

        has_non_succeeded_body = False
        non_succeeded_body: object = None
        try:
            # 4b. Trigger the pipeline via the ingest service directly
            from app.ingest.service import PipelineDisabled, start_run

            run_body = start_run(pipeline_id)
            # A returned body whose status is anything other than 'succeeded'
            # (including the 'deleted' stub) is a failure exactly like a raised
            # one: fall into the except path below.
            if not (
                isinstance(run_body, dict) and run_body.get("status") == "succeeded"
            ):
                has_non_succeeded_body = True
                non_succeeded_body = run_body
                raise RuntimeError(
                    "start_run returned a non-succeeded run body "
                    f"(pipeline_id={pipeline_id!r})"
                )
            # 4c. Refresh the heartbeat before writing anything about the
            # step; a run that is no longer running stops the executor (5).
            if not _touch_running_run(run_id):
                logger.warning(
                    "sequence run %s is no longer running after step %s: "
                    "executor stops, nothing more is written",
                    run_id,
                    step_name,
                )
                stopped = True
                break
            # 4d. Success
            step_finish = _now_iso()
            _run_step_repo.update(
                run_step_id, {"status": "success", "finished_at": step_finish}
            )

        except PipelineDisabled as exc:
            # 4e. The pipeline's switch is off — skip the step and go on; a run
            # whose steps all load or are skipped this way ends 'completed'.
            # Refresh the heartbeat before writing anything about the step; a
            # run that is no longer running stops the executor (5).
            if not _touch_running_run(run_id):
                logger.warning(
                    "sequence run %s is no longer running after step %s: "
                    "executor stops, nothing more is written",
                    run_id,
                    step_name,
                )
                stopped = True
                break
            _run_step_repo.update(
                run_step_id,
                {
                    "status": "skipped",
                    "started_at": None,
                    "finished_at": None,
                    "error_detail": _bounded_detail(str(exc)) or None,
                },
            )

        except Exception as exc:
            if has_non_succeeded_body:
                failure_detail = _detail_from_run_body(non_succeeded_body)
            else:
                logger.exception("sequence run %s failed at step %s", run_id, step_name)
                failure_detail = _detail_from_exception(exc)
            # The pipeline raised — refresh the heartbeat before writing
            # anything about the step; a run that is no longer running
            # stops the executor (5).
            if not _touch_running_run(run_id):
                logger.warning(
                    "sequence run %s is no longer running after step %s: "
                    "executor stops, nothing more is written",
                    run_id,
                    step_name,
                )
                stopped = True
                break
            # 4f. Failure — mark this step as failed
            step_finish = _now_iso()
            _run_step_repo.update(
                run_step_id,
                {
                    "status": "failed",
                    "finished_at": step_finish,
                    "error_detail": failure_detail,
                },
            )

            # Mark all remaining steps as skipped
            for remaining_idx in range(idx + 1, len(steps)):
                remaining_step = steps[remaining_idx]
                remaining_step_id = remaining_step["id"]
                remaining_name = remaining_step.get("name", f"step-{remaining_idx}")

                rem_run_step_data = {
                    "name": remaining_name,
                    "run_id": run_id,
                    "step_id": remaining_step_id,
                    "status": "skipped",
                    "started_at": None,
                    "finished_at": None,
                    "error_detail": _SKIPPED_AFTER_FAILURE_DETAIL,
                }
                _run_step_repo.create(rem_run_step_data)

            # Mark the run as failed
            _finish_run(run_id, "failed", f"{step_name}: {failure_detail}")
            failed = True

    # 6. If all steps succeeded, mark run as completed
    if not failed and not stopped:
        _finish_run(run_id, "completed")

    # 7. Fetch final run state with its steps
    final_run = _require_final_run(_run_repo.get_by_id(run_id), run_id)

    # Fetch all run_steps for this run
    with get_cursor() as cur:
        cur.execute(
            "SELECT * FROM sequence_run_steps WHERE run_id = %s ORDER BY created_at ASC",
            (run_id,),
        )
        run_steps_raw = [dict(r) for r in cur.fetchall()]

    # Convert datetime fields to ISO strings
    run_steps = []
    for rs in run_steps_raw:
        converted = {}
        for key, value in rs.items():
            if isinstance(value, datetime):
                converted[key] = value.isoformat()
            else:
                converted[key] = value
        run_steps.append(converted)

    return {**final_run, "steps": run_steps}
