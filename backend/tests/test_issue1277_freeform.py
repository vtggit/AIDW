"""Retention sweeps record their purges in the audit trail.

A purge that deletes rows writes one audit row per kind — ``audit_logs`` and
``audit_log`` — naming the actor, the swept table and the run, with the row
count, the cutoff date and the policy name; a purge that deletes nothing, a
switched-off policy, a non-admin attempt and a failed audit write write no
audit row. Every section drives the real stack: datasets and policies via
the API, seeds straight into ``ingested_records``, sweeps via the page route
or the scheduled pass.
"""

import json
import uuid
from datetime import datetime, timedelta, timezone

from app.db.connection import get_cursor
from app.retention import service as retention_service


def _cutoff_date():
    return (datetime.now(timezone.utc) - timedelta(days=30)).date().isoformat()


def _expected_detail(count, date, policy_name):
    return f"{count} {'row' if count == 1 else 'rows'} from before {date}, policy {policy_name}"


def _assert_detail(detail, count, policy_name, before, after):
    assert detail in {
        _expected_detail(count, before, policy_name),
        _expected_detail(count, after, policy_name),
    }


def _make_dataset(client, admin_headers, label):
    resp = client.post(
        "/api/datasets",
        json={"name": f"{label} {uuid.uuid4().hex[:8]}"},
        headers=admin_headers,
    )
    assert resp.status_code == 201, resp.text
    return resp.json()["id"]


def _make_policy(client, admin_headers, dataset_id, *, enabled=True):
    name = f"policy {uuid.uuid4().hex[:8]}"
    resp = client.post(
        "/api/retention-policies",
        json={
            "name": name,
            "table_class": "ingested_records",
            "action": "purge",
            "scope": "dataset",
            "dataset_id": dataset_id,
            "retention_period_days": 30,
            "is_enabled": enabled,
        },
        headers=admin_headers,
    )
    assert resp.status_code == 201, resp.text
    return resp.json()["id"], name


def _seed(dataset_id, ages_days):
    now = datetime.now(timezone.utc)
    row_ids = []
    with get_cursor() as cur:
        for age in ages_days:
            row_id = uuid.uuid4().hex
            when = now - timedelta(days=age)
            cur.execute(
                "INSERT INTO ingested_records (id, name, created_at, updated_at, dataset_id) "
                "VALUES (%s, %s, %s, %s, %s)",
                (row_id, f"row {row_id[:8]}", when, when, dataset_id),
            )
            row_ids.append(row_id)
    return row_ids


def _remaining_ids(dataset_id):
    with get_cursor() as cur:
        cur.execute(
            "SELECT id FROM ingested_records WHERE dataset_id = %s", (dataset_id,)
        )
        return {row["id"] for row in cur.fetchall()}


def _audit_logs_for(run_id):
    with get_cursor() as cur:
        cur.execute(
            "SELECT action, actor, entity_type, detail FROM audit_logs "
            "WHERE entity_id = %s ORDER BY created_at, id",
            (run_id,),
        )
        return [tuple(row.values()) for row in cur.fetchall()]


def _audit_log_for(run_id):
    with get_cursor() as cur:
        cur.execute(
            "SELECT action, actor_sub, entity_type, details_json FROM audit_log "
            "WHERE entity_id = %s ORDER BY id",
            (run_id,),
        )
        rows = []
        for row in cur.fetchall():
            details = row["details_json"]
            if isinstance(details, str):
                details = json.loads(details)
            rows.append(
                {
                    "action": row["action"],
                    "actor_sub": row["actor_sub"],
                    "entity_type": row["entity_type"],
                    "details": details,
                }
            )
        return rows


def _audit_logs_count():
    with get_cursor() as cur:
        cur.execute("SELECT COUNT(*) AS n FROM audit_logs")
        return cur.fetchone()["n"]


def _sweep(client, headers, policy_id):
    return client.post(f"/api/retention-policies/{policy_id}/sweep", headers=headers)


def test_issue1277_freeform(client, admin_headers, user_headers, monkeypatch):
    # ------------------------------------------------------------------
    # A sweep from the page: two old rows and a fresh one.
    # ------------------------------------------------------------------
    dataset_id = _make_dataset(client, admin_headers, "s1277 page")
    policy_id, policy_name = _make_policy(client, admin_headers, dataset_id)
    _seed(dataset_id, [90, 90])
    fresh_id = _seed(dataset_id, [1])[0]

    before = _cutoff_date()
    resp = _sweep(client, admin_headers, policy_id)
    after = _cutoff_date()
    assert resp.status_code == 200, resp.text
    run = resp.json()
    assert run["status"] == "succeeded"
    assert run["records_purged"] == 2
    assert _remaining_ids(dataset_id) == {fresh_id}

    rows = _audit_logs_for(run["id"])
    assert len(rows) == 1
    action, actor, entity_type, detail = rows[0]
    assert (action, actor, entity_type) == ("delete", "admin", "ingested_records")
    _assert_detail(detail, 2, policy_name, before, after)

    singular = _audit_log_for(run["id"])
    assert len(singular) == 1
    assert singular[0]["action"] == "delete"
    assert singular[0]["actor_sub"] == "admin"
    assert singular[0]["entity_type"] == "ingested_records"
    assert singular[0]["details"] == {"detail": detail}

    listing = client.get(
        "/api/audit?entity_type=ingested_records&limit=100", headers=admin_headers
    )
    assert listing.status_code == 200, listing.text
    matches = [entry for entry in listing.json() if entry["entity_id"] == run["id"]]
    assert len(matches) == 1
    assert matches[0]["action"] == "delete"
    assert matches[0]["actor_sub"] == "admin"

    # ------------------------------------------------------------------
    # One row: the singular form.
    # ------------------------------------------------------------------
    single_dataset = _make_dataset(client, admin_headers, "s1277 single")
    single_policy, single_name = _make_policy(client, admin_headers, single_dataset)
    _seed(single_dataset, [90])[0]

    before = _cutoff_date()
    resp = _sweep(client, admin_headers, single_policy)
    after = _cutoff_date()
    assert resp.status_code == 200, resp.text
    run = resp.json()
    assert run["status"] == "succeeded"
    assert run["records_purged"] == 1
    assert _remaining_ids(single_dataset) == set()
    rows = _audit_logs_for(run["id"])
    assert len(rows) == 1
    _assert_detail(rows[0][3], 1, single_name, before, after)

    # ------------------------------------------------------------------
    # Nothing to delete: the first policy swept again.
    # ------------------------------------------------------------------
    resp = _sweep(client, admin_headers, policy_id)
    assert resp.status_code == 200, resp.text
    run = resp.json()
    assert run["status"] == "succeeded"
    assert run["records_purged"] == 0
    assert _audit_logs_for(run["id"]) == []
    assert _audit_log_for(run["id"]) == []

    # ------------------------------------------------------------------
    # Switched off: the row stays, no audit row.
    # ------------------------------------------------------------------
    off_dataset = _make_dataset(client, admin_headers, "s1277 off")
    off_policy, _off_name = _make_policy(
        client, admin_headers, off_dataset, enabled=False
    )
    off_id = _seed(off_dataset, [90])[0]

    resp = _sweep(client, admin_headers, off_policy)
    assert resp.status_code == 200, resp.text
    run = resp.json()
    assert run["status"] == "succeeded"
    assert run["records_purged"] == 0
    assert _remaining_ids(off_dataset) == {off_id}
    assert _audit_logs_for(run["id"]) == []
    assert _audit_log_for(run["id"]) == []

    # ------------------------------------------------------------------
    # Not an admin: 403 and no new audit row.
    # ------------------------------------------------------------------
    count_before = _audit_logs_count()
    resp = _sweep(client, user_headers, policy_id)
    assert resp.status_code == 403, resp.text
    assert _audit_logs_count() == count_before

    # ------------------------------------------------------------------
    # The schedule: three old rows, one scheduled pass.
    # ------------------------------------------------------------------
    scheduled_dataset = _make_dataset(client, admin_headers, "s1277 schedule")
    scheduled_policy, scheduled_name = _make_policy(
        client, admin_headers, scheduled_dataset
    )
    _seed(scheduled_dataset, [90, 90, 90])

    before = _cutoff_date()
    finished = retention_service.sweep_due_policies()
    after = _cutoff_date()
    runs = [entry for entry in finished if entry["policy_id"] == scheduled_policy]
    assert len(runs) == 1
    run = runs[0]
    assert run["status"] == "succeeded"
    assert run["records_purged"] == 3
    assert _remaining_ids(scheduled_dataset) == set()

    rows = _audit_logs_for(run["id"])
    assert len(rows) == 1
    action, actor, entity_type, detail = rows[0]
    assert (action, actor, entity_type) == ("delete", "scheduler", "ingested_records")
    _assert_detail(detail, 3, scheduled_name, before, after)

    singular = _audit_log_for(run["id"])
    assert len(singular) == 1
    assert singular[0]["action"] == "delete"
    assert singular[0]["actor_sub"] == "scheduler"
    assert singular[0]["entity_type"] == "ingested_records"

    # ------------------------------------------------------------------
    # One transaction: a failing audit write rolls the DELETE back.
    # ------------------------------------------------------------------
    failing_dataset = _make_dataset(client, admin_headers, "s1277 failing")
    failing_policy, _failing_name = _make_policy(client, admin_headers, failing_dataset)
    failing_ids = _seed(failing_dataset, [90, 90])

    def _boom(*_args, **_kwargs):
        raise RuntimeError("audit write failed")

    monkeypatch.setattr(retention_service, "record_audit", _boom)
    resp = _sweep(client, admin_headers, failing_policy)
    assert resp.status_code == 200, resp.text
    run = resp.json()
    assert run["status"] == "failed"
    assert _remaining_ids(failing_dataset) == set(failing_ids)
    assert _audit_logs_for(run["id"]) == []
    assert _audit_log_for(run["id"]) == []
