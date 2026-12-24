"""Retention sweep execution (governance #80) — the sweeper's run state machine.

Mirrors the ingest run spine (``app.ingest.service``): ``create_pending_sweep`` writes the
``retention_runs`` audit row, ``execute_sweep`` atomically claims it (pending -> running, exactly
one executor wins) and executes; ANY execution failure lands ON the run (status=failed) rather
than raising, so a committed 'running' row is never left behind. The sweep itself is a direct
``DELETE`` below the policy's cutoff (``plan_sweep``): these are TEST databases by operator
decision, so the correctness rails stay (closed table allowlist, parameterized predicates,
fail-closed on unsupported action/scope) while backup/recovery machinery is deliberately absent.
The read-only preview of a sweep (what it would do now, for a stored or a not-stored policy)
shares the sweep's one judgement — ``plan_policy_sweep`` — so the two cannot disagree about
the rows a sweep covers, keeps and deletes.

A sweep of the two classes a load writes (ingested_records, ingested_payloads) never purges
the old rows of a dataset a load brings by its changes: that load asks the source for
changed rows only, so an old row past the cutoff may still be current, and the source will
never resend a purged one. A dataset is so loaded when one of its pipelines — enabled or
not — has stored a non-empty cursor position (null or empty is a full-load position, and a
cursor row whose pipeline is gone marks no live load path); everything else stays
purgeable by age. The kept rows are counted per dataset in the delete's transaction and
named on the finished run's error_detail, its status staying succeeded.

Two failure kinds land ON the run (the cause is on the row, issue #129): a policy
MISCONFIGURATION (unsupported action/scope, no valid period, no policy attached) is
fail-closed with a fixed, developer-authored cause text — it names the misconfigured
knob only, never data — while ANY other exception escaping the sweep execution (a
database error first and foremost) is recorded with the fixed-shape, message-free
detail from ``safe_error_detail`` (issue #823): the exception's class name plus its
SQLSTATE code for a database error — never the message, its DETAIL or HINT lines, or
any value in them. The full exception stays in the server log either way.
"""

from __future__ import annotations

import logging
import os
import uuid
from datetime import datetime, timedelta, timezone

from app.audit.recorder import record_audit
from app.db.connection import get_cursor
from app.governance.safe_error import safe_error_detail
from app.retention.planner import plan_sweep

logger = logging.getLogger(__name__)

# The scheduled pass's due window in hours: a policy is swept when no run of its — manual or
# scheduled — was created within it. Read at import, like the worker's cutoffs.
SWEEP_INTERVAL_HOURS = int(os.getenv("RETENTION_SWEEP_INTERVAL_HOURS", "24"))

# The ONLY sweepable tables: table_class -> (has dataset_id, extra WHERE fragment, age column).
# The age column is what the sweep compares against the cutoff; like the table name it comes
# from this allowlist, never from input. The upserted classes age by their last-seen column
# (updated_at, or ingested_at for payloads): ingestion and profiling rewrite those rows in
# place, so their created_at is only when a row was first seen. The policy's table_class is
# CHECK-constrained to this same set in the DB; the closed allowlist here keeps raw identifiers
# impossible in the DELETE even if the two ever drift. Run-spine tables carry a LIFECYCLE guard:
# `runs` is also the ingest worker's live queue (a pending row IS queued work, a running row is
# in-flight evidence) and discovery_runs mirrors that lifecycle — retention sweeps age out
# TERMINAL rows only, never live/queued ones. NULL-status rows stay sweepable (they are results,
# not queue entries).
_TERMINAL_ONLY = "AND (status IS NULL OR status NOT IN ('pending', 'running'))"
_SWEEPABLE = {
    "connection_tests": (False, None, "created_at"),
    "runs": (False, _TERMINAL_ONLY, "created_at"),
    "discovery_runs": (False, _TERMINAL_ONLY, "created_at"),
    "ingested_records": (True, None, "updated_at"),
    "ingested_payloads": (True, None, "ingested_at"),
    "field_profiles": (False, None, "updated_at"),
}

# The two table classes a load writes: only their rows the delta-live keep guard protects.
_DELTA_LIVE_CLASSES = ("ingested_records", "ingested_payloads")

# The finished run's error_detail for a sweep that kept rows (its status stays succeeded):
# the kept count, the first three dataset names by name — " and N more" past three — and
# why the purge left the rows behind.
_KEPT_TAIL = "a load asks for changed rows only, so an old row may still be current."


class SweepError(Exception):
    """A sweep precondition failed (unknown policy, unsupported action/scope, ...)."""


def create_pending_sweep(policy_id: str, trigger: str = "manual") -> dict:
    """Write the pending retention_runs row for one policy. Raises SweepError on an unknown
    policy (the caller 404s); everything else about the policy is judged at execution time so
    the run row records the outcome."""
    now = datetime.now(timezone.utc)
    run_id = str(uuid.uuid4())
    with get_cursor() as cur:
        cur.execute("SELECT id FROM retention_policies WHERE id = %s", (policy_id,))
        if cur.fetchone() is None:
            raise SweepError(f"no such retention policy: {policy_id}")
        cur.execute(
            "INSERT INTO retention_runs "
            "(id, name, status, trigger, policy_id, created_at, updated_at) "
            "VALUES (%s, %s, 'pending', %s, %s, %s, %s)",
            (run_id, f"sweep {policy_id[:13]}", trigger, policy_id, now, now),
        )
    return {
        "id": run_id,
        "status": "pending",
        "policy_id": policy_id,
        "trigger": trigger,
    }


def execute_sweep(run_id: str, actor: str = "scheduler") -> dict | None:
    """Claim (pending -> running, atomic) and execute one sweep run. Returns the finished run
    body, or None when the run doesn't exist or was already claimed. A failure is recorded ON
    the run (status=failed) — never raised past this function. When the sweep purges rows,
    the audit row for the purge is recorded under `actor`, in the same transaction as the
    DELETE."""
    now = datetime.now(timezone.utc)
    with get_cursor() as cur:
        cur.execute(
            "UPDATE retention_runs SET status = 'running', updated_at = %s "
            "WHERE id = %s AND status = 'pending'",
            (now, run_id),
        )
        claimed = cur.rowcount == 1
    if not claimed:
        return None
    # from here on NOTHING may escape (the module contract): _do_sweep finishes the run itself
    # (the DELETE and its succeeded/counters audit record commit in ONE transaction), the
    # failure path records status=failed, and even a transient DB error while recording or
    # reading back degrades to a logged partial body — never a raised exception, never a 500
    # for a claimed run.
    try:
        _do_sweep(run_id, actor)
    except Exception as exc:
        logger.exception("retention sweep %s failed", run_id)
        try:
            # the cause lands ON the run (issue #129) as a fixed-shape, message-free
            # detail (issue #823) — the full exception stays in the log above
            _finish(run_id, "failed", 0, 0, detail=safe_error_detail(exc))
        except Exception:
            logger.exception("retention sweep %s: could not record the failure", run_id)
    try:
        return get_run(run_id)
    except Exception:
        logger.exception("retention sweep %s: readback failed", run_id)
        return {"id": run_id}


def sweep_due_policies(interval_hours: int | None = None) -> list[dict]:
    """One scheduled pass: every enabled policy with no run created within the interval —
    manual or scheduled — gets one sweep, oldest policy first (created_at, then id); a
    policy deleted between the query and the enqueue is skipped. Returns the finished run
    bodies from execute_sweep. ``interval_hours=None`` means SWEEP_INTERVAL_HOURS."""
    interval = SWEEP_INTERVAL_HOURS if interval_hours is None else interval_hours
    cutoff = datetime.now(timezone.utc) - timedelta(hours=interval)
    with get_cursor() as cur:
        cur.execute(
            "SELECT p.id FROM retention_policies p "
            "WHERE p.is_enabled "
            "AND NOT EXISTS ("
            "  SELECT 1 FROM retention_runs r "
            "  WHERE r.policy_id = p.id AND r.created_at >= %s"
            ") "
            "ORDER BY p.created_at, p.id",
            (cutoff,),
        )
        policy_ids = [row["id"] for row in cur.fetchall()]
    finished: list[dict] = []
    for policy_id in policy_ids:
        try:
            pending = create_pending_sweep(policy_id, trigger="scheduled")
        except SweepError:
            continue  # deleted after the due query: skip it, keep sweeping the rest
        done = execute_sweep(pending["id"], actor="scheduler")
        if done is not None:
            finished.append(done)
    return finished


def plan_policy_sweep(policy: dict, now: datetime) -> dict:
    """The one judgement a policy's sweep and its preview share: what a sweep
    of the policy does at *now*.

    The policy is judged as an enabled one: the sweep's caller judges its
    switched-off no-op before this, and the preview asks for the switched-on
    reading of a policy that is not switched on. Returns ``{"error": text}``
    when the policy cannot be swept — the text a run of it records as
    error_detail — else the plan both work from: the table, the cutoff, and
    the WHERE clause with its parameter set of the rows the policy covers
    (any age), of the old rows a sweep leaves because their dataset is loaded
    by its changes, and of the old rows a sweep deletes — the sweep DELETEs
    exactly the rows its delete clause selects, so a sweep that follows a
    preview deletes exactly the rows its ``records_to_purge`` counted.
    """
    cutoff = plan_sweep({**policy, "is_enabled": True}, now)
    if cutoff is None:
        # The period is judged first, before the table, as the sweep has always
        # judged it: an enabled policy with no valid period is a
        # misconfiguration, not a no-op — recording it as succeeded would hide
        # "retention never enforced" behind a green audit trail forever. The
        # planner also answers None for a period whose cutoff reaches before
        # year 1.
        return {"error": "enabled policy has no valid retention_period_days"}

    table = policy["table_class"]
    if table not in _SWEEPABLE:
        return {"error": f"table class {table!r} is not sweepable"}
    has_dataset, lifecycle_guard, age_column = _SWEEPABLE[table]

    if policy["action"] != "purge":
        return {
            "error": "action {!r} is not yet supported (purge only)".format(
                policy["action"]
            )
        }

    if policy["scope"] == "dataset":
        if not has_dataset:
            return {
                "error": (
                    f"table class {table!r} has no dataset_id column — a dataset-scoped policy "
                    "cannot sweep it"
                )
            }
        if not policy["dataset_id"]:
            return {"error": "dataset-scoped policy has no dataset_id set"}
    elif policy["dataset_id"]:
        # Its dataset_id would otherwise be silently ignored and the whole
        # class swept: a policy that names a dataset must scope to it.
        return {"error": "policy names a dataset, but its scope is not 'dataset'"}

    covered, params = "1 = 1", []
    if policy["scope"] == "dataset":
        covered += " AND dataset_id = %s"
        params.append(policy["dataset_id"])
    elif has_dataset:
        # A dataset's own policy outruns the class policy: a dataset that has a
        # policy of its own for this same class — dataset-scoped, switched on,
        # and with a longer period — ages its rows out on that policy's later
        # cutoff, so the class policy must not reach into the dataset, counting
        # or deleting rows the dataset's own retention still keeps.
        covered += (
            " AND NOT EXISTS (SELECT 1 FROM retention_policies dp "
            "WHERE dp.table_class = %s AND dp.scope = 'dataset' AND dp.is_enabled "
            f'AND dp.dataset_id = "{table}".dataset_id '
            "AND dp.retention_period_days > %s)"
        )
        params.extend([table, policy["retention_period_days"]])
    if lifecycle_guard:
        covered += (
            " " + lifecycle_guard
        )  # terminal rows only — never queued/in-flight work

    purge = f'{covered} AND "{table}"."{age_column}" < %s'
    purge_params = list(params) + [cutoff]

    # The keep guard of the two classes a load writes: a dataset a load brings
    # by its changes (a pipeline of its with a stored, non-empty cursor
    # position) loads changed rows only — an old row past the cutoff may still
    # be current, and purging it would drop data the source never resends. A
    # disabled pipeline still counts (its dataset is loaded by its changes
    # regardless of its switch), a null or empty cursor is a full-load
    # position, and a cursor row whose pipeline is gone marks no live load
    # path — none of the last three keeps a row.
    kept = None
    if table in _DELTA_LIVE_CLASSES:
        live = _delta_live_predicate(table)
        kept = f"{purge} AND {live}"
        purge = f"{purge} AND NOT {live}"

    return {
        "table": table,
        "cutoff": cutoff,
        "where_covered": covered,
        "params_covered": params,
        "where_kept": kept,
        "params_kept": purge_params if kept is not None else [],
        "where_purge": purge,
        "params_purge": purge_params,
    }


def preview_policy(policy: dict) -> dict:
    """What a sweep of the policy would do at this moment, judged exactly as the
    sweep judges it (plan_policy_sweep) — read-only: no run, no audit row, no
    table touched. A policy that no sweep can carry out answers with the text
    its run would record as error_detail, null cutoff and null counts, and no
    kept datasets."""
    plan = plan_policy_sweep(policy, datetime.now(timezone.utc))
    if "error" in plan:
        return {
            "cutoff": None,
            "records_total": None,
            "records_to_purge": None,
            "records_kept": None,
            "kept_datasets": [],
            "error_detail": plan["error"],
        }
    table = plan["table"]
    with get_cursor() as cur:
        cur.execute(
            f'SELECT COUNT(*) AS n FROM "{table}" WHERE {plan["where_covered"]}',
            plan["params_covered"],
        )
        records_total = cur.fetchone()["n"]
        cur.execute(
            f'SELECT COUNT(*) AS n FROM "{table}" WHERE {plan["where_purge"]}',
            plan["params_purge"],
        )
        records_to_purge = cur.fetchone()["n"]
        if plan["where_kept"] is not None:
            cur.execute(
                f'SELECT d.name AS name, COUNT(*) AS kept FROM "{table}" '
                f'JOIN datasets d ON d.id = "{table}".dataset_id '
                f'WHERE {plan["where_kept"]} GROUP BY d.name ORDER BY d.name',
                plan["params_kept"],
            )
            kept_rows = cur.fetchall()
        else:
            kept_rows = []
    kept_datasets = [row["name"] for row in kept_rows]
    return {
        "cutoff": plan["cutoff"].isoformat(),
        "records_total": records_total,
        "records_to_purge": records_to_purge,
        "records_kept": sum(row["kept"] for row in kept_rows),
        "kept_datasets": kept_datasets,
        "error_detail": None,
    }


def load_policy(policy_id: str) -> dict | None:
    """The stored policy's sweep fields, or None when no such policy — the
    preview's read-only load: unlike create_pending_sweep it writes no run
    row."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT table_class, action, scope, dataset_id, "
            "retention_period_days, is_enabled "
            "FROM retention_policies WHERE id = %s",
            (policy_id,),
        )
        row = cur.fetchone()
    return dict(row) if row is not None else None


def _audit_detail(purged: int, cutoff: datetime, policy_name: str) -> str:
    """The audit detail for a purge: the row count, the cutoff's UTC date and the policy name."""
    noun = "row" if purged == 1 else "rows"
    if cutoff.tzinfo is not None:
        cutoff = cutoff.astimezone(timezone.utc)
    return (
        f"{purged} {noun} from before {cutoff.date().isoformat()}, policy {policy_name}"
    )


def _do_sweep(run_id: str, actor: str = "scheduler") -> None:
    """The sweep body: load the run's policy, judge it with the judgement the
    preview shares (plan_policy_sweep), count the rows the delta-live keep
    guard leaves (the two classes a load writes), DELETE the rest below the
    cutoff — and commit the count, the DELETE and the run's succeeded/counters
    record in ONE transaction, so a crash can never leave rows deleted without
    the audit record that explains them. When the DELETE purges rows, the
    delete audit row for `actor` is written on the same cursor, after the
    run's succeeded record, in that same transaction.
    Fail-closed on every unsupported combination: a policy misconfiguration records the run
    failed with its fixed cause text and returns (the cause is on the row, issue #129); only
    the execution itself (the DELETE + its succeeded record) may raise, into execute_sweep's
    catch-all, where the fixed-shape, message-free detail lands (issue #823)."""
    now = datetime.now(timezone.utc)
    with get_cursor() as cur:
        cur.execute(
            "SELECT p.name, p.table_class, p.action, p.scope, p.dataset_id, "
            "       p.retention_period_days, p.is_enabled "
            "FROM retention_runs r JOIN retention_policies p ON p.id = r.policy_id "
            "WHERE r.id = %s",
            (run_id,),
        )
        row = cur.fetchone()
    if row is None:
        _fail_precondition(run_id, f"run {run_id} has no policy attached")
        return
    policy = dict(row)  # get_cursor yields RealDictCursor rows

    if not policy["is_enabled"]:
        _finish(
            run_id, "succeeded", 0, 0
        )  # disabled policy: a clean, recorded no-op, judged before any sweep judgement
        return

    plan = plan_policy_sweep(policy, now)
    if "error" in plan:
        # a policy misconfiguration: fail-closed with its fixed cause text
        # (the cause is on the row, issue #129)
        _fail_precondition(run_id, plan["error"])
        return

    table = plan["table"]

    with get_cursor() as cur:
        # The table, the clauses and the parameters come from the shared plan:
        # the preview counts on the very same WHERE clause and parameter set the
        # sweep deletes. Kept-row count, DELETE + audit record: one transaction,
        # atomic.
        kept_detail = None
        if plan["where_kept"] is not None:
            cur.execute(
                f'SELECT d.name AS name, COUNT(*) AS kept FROM "{table}" '
                f'JOIN datasets d ON d.id = "{table}".dataset_id '
                f'WHERE {plan["where_kept"]} GROUP BY d.name ORDER BY d.name',
                plan["params_kept"],
            )
            kept_detail = _kept_detail([(r["name"], r["kept"]) for r in cur.fetchall()])
        cur.execute(
            f'DELETE FROM "{table}" WHERE {plan["where_purge"]}', plan["params_purge"]
        )
        purged = cur.rowcount
        cur.execute(
            "UPDATE retention_runs SET status = 'succeeded', records_purged = %s, "
            "records_anonymized = 0, error_detail = %s, updated_at = %s "
            "WHERE id = %s AND status = 'running'",
            (purged, kept_detail, datetime.now(timezone.utc), run_id),
        )
        if cur.rowcount == 0:
            # reaped while the DELETE ran: the reaper's failed row wins, so roll the DELETE back with it
            raise SweepError("sweep run was reaped while the sweep was executing")
        if purged > 0:
            record_audit(
                cur,
                actor,
                "delete",
                table,
                run_id,
                detail=_audit_detail(purged, plan["cutoff"], policy["name"]),
            )


def _fail_precondition(run_id: str, detail: str) -> None:
    """Fail-closed on a policy misconfiguration: record the run failed with its fixed
    cause text (issue #129 — the cause is on the row). The text is developer-authored
    and names the misconfigured knob only — never request or row data — so it is safe
    to persist as-is (contrast the execution path's safe_error_detail, issue #823)."""
    _finish(run_id, "failed", 0, 0, detail=detail)


def _delta_live_predicate(table: str) -> str:
    """EXISTS predicate: the row's dataset is loaded by its changes — one of its pipelines
    still exists and has stored a non-empty cursor position. The cursor comparison is the
    plain one: null and empty are the no-position values, exactly as ingest renders its
    $filter, so no pipeline is_enabled filter and no kind-aware parsing."""
    return (
        "EXISTS (SELECT 1 FROM pipelines p "
        "JOIN delta_cursors c ON c.pipeline_id = p.id "
        f'WHERE p.dataset_id = "{table}".dataset_id '
        "AND c.cursor_value IS NOT NULL AND c.cursor_value <> '')"
    )


def _kept_detail(kept: list[tuple[str, int]]) -> str | None:
    """The finished run's error_detail for the rows the keep guard left past the cutoff —
    ``(name, count)`` per dataset, sorted by name — or None when nothing was kept."""
    if not kept:
        return None
    total = sum(count for _, count in kept)
    if len(kept) == 1:
        who = kept[0][0]
    else:
        who = ", ".join(name for name, _ in kept[:3])
        if len(kept) > 3:
            who += f" and {len(kept) - 3} more"
    return f"Kept {total} old {'row' if total == 1 else 'rows'} of {who}: {_KEPT_TAIL}"


def _finish(
    run_id: str, status: str, purged: int, anonymized: int, detail: str | None = None
) -> None:
    now = datetime.now(timezone.utc)
    with get_cursor() as cur:
        cur.execute(
            "UPDATE retention_runs SET status = %s, records_purged = %s, "
            "records_anonymized = %s, error_detail = %s, updated_at = %s "
            "WHERE id = %s AND status = 'running'",
            (status, purged, anonymized, detail, now, run_id),
        )


def get_run(run_id: str) -> dict | None:
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, name, status, trigger, policy_id, records_purged, "
            "records_anonymized, error_detail FROM retention_runs WHERE id = %s",
            (run_id,),
        )
        r = cur.fetchone()
    return dict(r) if r is not None else None
