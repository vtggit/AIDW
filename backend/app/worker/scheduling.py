"""Schedule-driven load-sequence firing.

Mirrors the worker claim shape from ``app.worker.loop`` (one atomic
``FOR UPDATE SKIP LOCKED`` read inside a single transaction) but for
load-sequence schedules: select the enabled, cadence-bearing sequences,
evaluate each with the pure ``app.scheduling.cadence.is_due`` helper, and
for every due sequence insert ONE pending ``sequence_runs`` row and stamp
``load_sequences.last_fired_at``. This module never executes a run — it
only enqueues the pending row for the existing worker loop to claim.
"""

import logging
import uuid
from datetime import datetime, timezone

import psycopg2

from app.db.connection import get_cursor
from app.scheduling.cadence import is_due

logger = logging.getLogger(__name__)

# sequence id → id of the open run whose skip was last logged for it, so a
# repeated due check for the same held-back run logs once, not per pass.
_skip_logged: dict[str, str] = {}


def _log_skip(cur, sequence_id) -> None:
    """Log one WARNING naming the open run that holds ``sequence_id`` back.

    A skip already logged for the same run is not logged again; a skip for a
    different run is. Reads the open run with ``fetchone()`` — a sequence has
    at most one open run, the partial unique index allows no second — so it
    does not consume the cursor's ``fetchall()`` sequence.
    """
    cur.execute(
        "SELECT id, status FROM sequence_runs "
        "WHERE sequence_id = %s AND status IN ('pending', 'running') "
        "LIMIT 1",
        (sequence_id,),
    )
    row = cur.fetchone()
    if row is None:
        return
    run_id = row["id"]
    run_status = row["status"]
    if _skip_logged.get(sequence_id) == run_id:
        return
    _skip_logged[sequence_id] = run_id
    logger.warning(
        "sequence schedule skipped: sequence_id=%s run_id=%s run_status=%s "
        "reason=open_run",
        sequence_id,
        run_id,
        run_status,
        extra={
            "event": "sequence_schedule_skipped",
            "sequence_id": sequence_id,
            "run_id": run_id,
            "run_status": run_status,
            "reason": "open_run",
        },
    )


def fire_due_sequences_once(now: datetime | None = None) -> list[str]:
    """Fire every due load sequence exactly once.

    Inside ONE transaction (a single ``with get_cursor() as cur:`` block,
    rows read by name) it selects the enabled, cadence-bearing sequences
    with ``FOR UPDATE SKIP LOCKED``, evaluates each with
    ``app.scheduling.cadence.is_due`` (never re-implemented here), and for
    every due sequence inserts ONE pending ``sequence_runs`` row and
    updates that sequence's ``last_fired_at``/``updated_at`` to ``now``.

    A due sequence whose open run (``pending`` or ``running``) still exists
    is skipped: one WARNING names that run, logged once per held-back run —
    a repeated due check for the same run stays silent, a different run
    logs again. A sequence that is not due is never checked.

    Returns the created run ids (``[]`` when nothing is due). Never
    executes a run, and never touches a non-due or unrecognised-cadence
    sequence.
    """
    if now is None:
        now = datetime.now(timezone.utc)

    created_run_ids: list[str] = []
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, name, schedule_cadence, last_fired_at "
            "FROM load_sequences "
            "WHERE schedule_cadence IS NOT NULL "
            "  AND (schedule_enabled IS TRUE OR schedule_enabled IS NULL) "
            "FOR UPDATE SKIP LOCKED"
        )
        rows = cur.fetchall()

        for idx, row in enumerate(rows):
            sequence_id = row["id"]
            sequence_name = row["name"]
            cadence = row.get("schedule_cadence")
            last_fired_at = row.get("last_fired_at")

            if not is_due(cadence, last_fired_at, now):
                continue

            cur.execute(
                "SELECT 1 FROM sequence_runs "
                "WHERE sequence_id = %s AND status IN ('pending', 'running') "
                "LIMIT 1",
                (sequence_id,),
            )
            if cur.fetchall():
                _log_skip(cur, sequence_id)
                continue

            run_id = str(uuid.uuid4())
            name_part = sequence_name if sequence_name else str(sequence_id)
            composed_name = f"scheduled: {name_part}"
            if len(composed_name) > 255:
                prefix = "scheduled: "
                composed_name = prefix + name_part[: 255 - len(prefix)]
            sp_name = f"sp_{idx}"
            cur.execute(f"SAVEPOINT {sp_name}")
            try:
                cur.execute(
                    "INSERT INTO sequence_runs "
                    "(id, name, sequence_id, status, triggered_by, "
                    "created_at, updated_at) "
                    "VALUES (%s, %s, %s, %s, %s, %s, %s)",
                    (
                        run_id,
                        composed_name,
                        sequence_id,
                        "pending",
                        "schedule",
                        now,
                        now,
                    ),
                )
                cur.execute(
                    "UPDATE load_sequences "
                    "SET last_fired_at = %s, updated_at = %s "
                    "WHERE id = %s",
                    (now, now, sequence_id),
                )
                cur.execute(f"RELEASE SAVEPOINT {sp_name}")
                created_run_ids.append(run_id)
            except (psycopg2.OperationalError, psycopg2.InterfaceError):
                raise
            except Exception as exc:
                cur.execute(f"ROLLBACK TO SAVEPOINT {sp_name}")
                cur.execute(f"RELEASE SAVEPOINT {sp_name}")
                logger.warning("failed to fire sequence %s: %s", sequence_id, exc)
                continue

    if created_run_ids:
        logger.info("fired %d due load sequence(s)", len(created_run_ids))
    return created_run_ids
