"""Proving test for issue #849 — the scheduled retention pass and the reaped-sweep rollback.

The schedule: ``sweep_due_policies`` (app/retention/service.py) sweeps every enabled policy
whose newest run (manual or scheduled) is older than ``RETENTION_SWEEP_INTERVAL_HOURS``
(default 24), oldest policy first; a disabled policy is never swept. The worker loop calls
it on every pass, right after ``reap_stale_sweeps`` (app/worker/loop.py), which fails a
stale ``running`` retention run with a reaped error_detail. The rollback: when a run is
reaped while its DELETE is in flight, the sweep's finish update changes no row and the
DELETE rolls back with it — the run keeps the reaper's status and detail, the data stays.

Every section drives the REAL stack: policies via the API, seeds via SQL with backdated
timestamps, one worker pass is ``loop.main_loop(poll_seconds=0, max_iterations=1)``.
"""

import uuid
from datetime import datetime, timedelta, timezone

from app.db.connection import get_cursor
from app.retention import service as retention_service
from app.worker import loop


def _uid(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex}"


def _mk_policy(client, admin_headers, **fields):
    body = {"name": f"policy-{uuid.uuid4().hex[:8]}", **fields}
    resp = client.post("/api/retention-policies", json=body, headers=admin_headers)
    assert resp.status_code == 201, resp.text
    return resp.json()["id"]


def _seed(table, created_at, dataset_id=None):
    """INSERT (id, name, created_at, updated_at[, dataset_id]) with a backdated timestamp."""
    row_id = _uid(table)
    cols = ["id", "name", "created_at", "updated_at"]
    params = [row_id, row_id, created_at, created_at]
    if dataset_id is not None:
        cols.append("dataset_id")
        params.append(dataset_id)
    with get_cursor() as cur:
        cur.execute(
            'INSERT INTO "{}" ({}) VALUES ({})'.format(
                table, ", ".join(cols), ", ".join(["%s"] * len(cols))
            ),
            params,
        )
    return row_id


def _ids(table):
    with get_cursor() as cur:
        cur.execute(f'SELECT id FROM "{table}"')
        return {r["id"] for r in cur.fetchall()}  # RealDictCursor rows


def _runs_for(policy_id):
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, trigger, status, records_purged, error_detail "
            "FROM retention_runs WHERE policy_id = %s ORDER BY created_at, id",
            (policy_id,),
        )
        return [dict(r) for r in cur.fetchall()]


def _run_row(run_id):
    with get_cursor() as cur:
        cur.execute(
            "SELECT status, error_detail FROM retention_runs WHERE id = %s", (run_id,)
        )
        return dict(cur.fetchone())


def _insert_running_run(policy_id, created_at):
    run_id = _uid("rrun")
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO retention_runs "
            "(id, name, status, trigger, policy_id, created_at, updated_at) "
            "VALUES (%s, %s, 'running', 'manual', %s, %s, %s)",
            (run_id, f"sweep {policy_id[:13]}", policy_id, created_at, created_at),
        )
    return run_id


def test_issue849_freeform(client, admin_headers, monkeypatch):
    now = datetime.now(timezone.utc)
    old = now - timedelta(days=90)
    fresh = now - timedelta(days=1)

    # ------------------------------------------------------------------ #
    # the schedule: the enabled policy is swept, the disabled one is not #
    # ------------------------------------------------------------------ #
    enabled_pid = _mk_policy(
        client,
        admin_headers,
        table_class="connection_tests",
        action="purge",
        scope="class",
        retention_period_days=30,
        is_enabled=True,
    )
    ds = client.post(
        "/api/datasets", json={"name": "s849-dataset"}, headers=admin_headers
    )
    assert ds.status_code == 201, ds.text
    dataset_id = ds.json()["id"]
    disabled_pid = _mk_policy(
        client,
        admin_headers,
        table_class="ingested_records",
        action="purge",
        scope="dataset",
        dataset_id=dataset_id,
        retention_period_days=30,
        is_enabled=False,
    )

    _seed("connection_tests", old)
    _seed("connection_tests", old)
    fresh_ct = _seed("connection_tests", fresh)
    old_ir = _seed("ingested_records", old, dataset_id=dataset_id)

    loop.main_loop(poll_seconds=0, max_iterations=1)

    assert _ids("connection_tests") == {fresh_ct}  # both 90-day-old rows purged
    assert old_ir in _ids("ingested_records")  # disabled policy: its row stays

    runs = _runs_for(enabled_pid)
    assert len(runs) == 1
    assert runs[0]["trigger"] == "scheduled"
    assert runs[0]["status"] == "succeeded"
    assert runs[0]["records_purged"] == 2
    assert _runs_for(disabled_pid) == []

    # second pass: the run created on the first pass is inside the interval — nothing due
    loop.main_loop(poll_seconds=0, max_iterations=1)
    assert len(_runs_for(enabled_pid)) == 1

    # age the run past the interval: the policy is due again, with nothing left below cutoff
    first_run_id = runs[0]["id"]
    with get_cursor() as cur:
        cur.execute(
            "UPDATE retention_runs SET created_at = %s WHERE id = %s",
            (now - timedelta(days=2), runs[0]["id"]),
        )
    loop.main_loop(poll_seconds=0, max_iterations=1)
    runs = _runs_for(enabled_pid)
    assert len(runs) == 2
    added = [r for r in runs if r["id"] != first_run_id]
    assert len(added) == 1
    assert added[0]["trigger"] == "scheduled"
    assert added[0]["status"] == "succeeded"
    assert added[0]["records_purged"] == 0

    # ------------------------------------------------------------------ #
    # the reaper: the stale running run fails, the fresh one is kept     #
    # ------------------------------------------------------------------ #
    stale_run = _insert_running_run(enabled_pid, now - timedelta(hours=1))
    fresh_run = _insert_running_run(enabled_pid, now)

    loop.main_loop(poll_seconds=0, max_iterations=1)

    stale = _run_row(stale_run)
    assert stale["status"] == "failed"
    assert stale["error_detail"].startswith("reaped:")
    assert _run_row(fresh_run)["status"] == "running"

    # ------------------------------------------------------------------ #
    # the rollback: a run reaped mid-sweep keeps its row, DELETE rolls back
    # ------------------------------------------------------------------ #
    # free the class-scoped connection_tests slot for the second policy
    deleted = client.delete(
        f"/api/retention-policies/{enabled_pid}", headers=admin_headers
    )
    assert deleted.status_code == 204

    rollback_pid = _mk_policy(
        client,
        admin_headers,
        table_class="connection_tests",
        action="purge",
        scope="class",
        retention_period_days=30,
        is_enabled=True,
    )
    old_row = _seed("connection_tests", now - timedelta(days=90))

    real_plan_sweep = retention_service.plan_sweep

    def reaped_plan_sweep(policy, now_ts):
        # the reaper's move, mid-sweep: fail the policy's running run in its own transaction
        with get_cursor() as cur:
            cur.execute(
                "UPDATE retention_runs SET status = 'failed', "
                "error_detail = 'reaped: test', updated_at = NOW() "
                "WHERE policy_id = %s AND status = 'running'",
                (rollback_pid,),
            )
        return real_plan_sweep(policy, now_ts)

    monkeypatch.setattr(retention_service, "plan_sweep", reaped_plan_sweep)

    resp = client.post(
        f"/api/retention-policies/{rollback_pid}/sweep", headers=admin_headers
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["status"] == "failed"
    assert (
        body["error_detail"] == "reaped: test"
    )  # the reaper's detail, not a sweep detail
    assert old_row in _ids("connection_tests")  # the DELETE rolled back with the finish
