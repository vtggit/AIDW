"""Retention sweeps age each table class by the column its rows change when touched (issue 848).

The upserted classes (ingested_records, ingested_payloads, field_profiles) keep a row that was
first seen 90 days ago but was still touched a day ago under a 30-day purge — only the row whose
last touch also fell before the cutoff is gone. The written-once class (connection_tests) ages by
when it was made, so both of its old rows are purged. The real stack, as in
test_retention_sweep.py: policies via the API, seeds via SQL, the sweep via
POST /api/retention-policies/{id}/sweep.
"""

import json
import uuid
from datetime import datetime, timedelta, timezone

NOW = datetime.now(timezone.utc)
FIRST_SEEN = NOW - timedelta(days=90)  # created_at: when a row was first seen
LAST_SEEN = NOW - timedelta(days=1)  # last-seen column: still inside the 30-day window


def _seed(table, row):
    """INSERT one row directly into the test DB, with exactly the given columns."""
    from app.db.connection import get_cursor

    cols = ", ".join(f'"{c}"' for c in row)
    with get_cursor() as cur:
        cur.execute(
            f'INSERT INTO "{table}" ({cols}) VALUES ({", ".join(["%s"] * len(row))})',
            tuple(row.values()),
        )


def _ids(table):
    from app.db.connection import get_cursor

    with get_cursor() as cur:
        cur.execute(f'SELECT id FROM "{table}"')
        return {r["id"] for r in cur.fetchall()}  # RealDictCursor rows


def _last_seen(table, row_id):
    """Read a row's updated_at back, to prove the seed set it explicitly."""
    from app.db.connection import get_cursor

    with get_cursor() as cur:
        cur.execute(f'SELECT "updated_at" FROM "{table}" WHERE id = %s', (row_id,))
        return cur.fetchone()["updated_at"]


def _check(table, purged_id, kept_id):
    remaining = _ids(table)
    assert purged_id not in remaining, f"{purged_id} should be purged from {table}"
    assert kept_id in remaining, f"{kept_id} should still be in {table}"


def _mk_dataset(client, admin_headers, name):
    resp = client.post("/api/datasets", json={"name": name}, headers=admin_headers)
    assert resp.status_code == 201, resp.text
    return resp.json()["id"]


def _mk_policy(client, admin_headers, **fields):
    body = {"name": f"policy-{uuid.uuid4().hex[:8]}", **fields}
    resp = client.post("/api/retention-policies", json=body, headers=admin_headers)
    assert resp.status_code == 201, resp.text
    return resp.json()["id"]


def _sweep(client, admin_headers, policy_id):
    resp = client.post(
        f"/api/retention-policies/{policy_id}/sweep", headers=admin_headers
    )
    assert resp.status_code == 200, resp.text
    run = resp.json()
    assert run["status"] == "succeeded", run
    assert run["records_anonymized"] == 0 and run["error_detail"] is None, run
    return run


def test_issue848_freeform(client, admin_headers):
    # --- ingested_records: dataset-scoped, ages by updated_at (upserted)
    ds_records = _mk_dataset(client, admin_headers, "sweep-848-records")
    ir_old, ir_live = (f"ir-{uuid.uuid4().hex[:8]}" for _ in range(2))
    _seed(
        "ingested_records",
        {
            "id": ir_old,
            "name": "ir-old",
            "dataset_id": ds_records,
            "created_at": FIRST_SEEN,
            "updated_at": FIRST_SEEN,
        },
    )
    _seed(
        "ingested_records",
        {
            "id": ir_live,
            "name": "ir-live",
            "dataset_id": ds_records,
            "created_at": FIRST_SEEN,
            "updated_at": LAST_SEEN,
        },
    )
    run = _sweep(
        client,
        admin_headers,
        _mk_policy(
            client,
            admin_headers,
            table_class="ingested_records",
            action="purge",
            scope="dataset",
            dataset_id=ds_records,
            retention_period_days=30,
            is_enabled=True,
        ),
    )
    assert run["records_purged"] == 1
    _check("ingested_records", ir_old, ir_live)

    # --- ingested_payloads: dataset-scoped, ages by ingested_at (upserted)
    ds_payloads = _mk_dataset(client, admin_headers, "sweep-848-payloads")
    ip_old, ip_live = (f"ip-{uuid.uuid4().hex[:8]}" for _ in range(2))
    _seed(
        "ingested_payloads",
        {
            "id": ip_old,
            "name": "ip-old",
            "dataset_id": ds_payloads,
            "business_key": f"bk-{uuid.uuid4().hex[:8]}",
            "payload": json.dumps({"row": "old"}),
            "created_at": FIRST_SEEN,
            "updated_at": FIRST_SEEN,
            "ingested_at": FIRST_SEEN,
        },
    )
    _seed(
        "ingested_payloads",
        {
            "id": ip_live,
            "name": "ip-live",
            "dataset_id": ds_payloads,
            "business_key": f"bk-{uuid.uuid4().hex[:8]}",
            "payload": json.dumps({"row": "live"}),
            "created_at": FIRST_SEEN,
            "updated_at": LAST_SEEN,
            "ingested_at": LAST_SEEN,
        },
    )
    run = _sweep(
        client,
        admin_headers,
        _mk_policy(
            client,
            admin_headers,
            table_class="ingested_payloads",
            action="purge",
            scope="dataset",
            dataset_id=ds_payloads,
            retention_period_days=30,
            is_enabled=True,
        ),
    )
    assert run["records_purged"] == 1
    _check("ingested_payloads", ip_old, ip_live)

    # --- field_profiles: class-scoped, ages by updated_at (upserted)
    fp_old, fp_live = (f"fp-{uuid.uuid4().hex[:8]}" for _ in range(2))
    _seed(
        "field_profiles",
        {
            "id": fp_old,
            "name": "fp-old",
            "created_at": FIRST_SEEN,
            "updated_at": FIRST_SEEN,
        },
    )
    _seed(
        "field_profiles",
        {
            "id": fp_live,
            "name": "fp-live",
            "created_at": FIRST_SEEN,
            "updated_at": LAST_SEEN,
        },
    )
    run = _sweep(
        client,
        admin_headers,
        _mk_policy(
            client,
            admin_headers,
            table_class="field_profiles",
            action="purge",
            scope="class",
            retention_period_days=30,
            is_enabled=True,
        ),
    )
    assert run["records_purged"] == 1
    _check("field_profiles", fp_old, fp_live)

    # --- connection_tests: class-scoped, ages by created_at (written once)
    ct_old, ct_live = (f"ct-{uuid.uuid4().hex[:8]}" for _ in range(2))
    _seed(
        "connection_tests",
        {
            "id": ct_old,
            "name": "ct-old",
            "created_at": FIRST_SEEN,
            "updated_at": FIRST_SEEN,
        },
    )
    _seed(
        "connection_tests",
        {
            "id": ct_live,
            "name": "ct-live",
            "created_at": FIRST_SEEN,
            "updated_at": LAST_SEEN,
        },
    )
    # updated_at has a DB default (NOW()); an omitted value would silently mean
    # "touched just now", so the seeds' last-seen values are read back and pinned
    assert _last_seen("connection_tests", ct_old) == FIRST_SEEN
    assert _last_seen("connection_tests", ct_live) == LAST_SEEN
    run = _sweep(
        client,
        admin_headers,
        _mk_policy(
            client,
            admin_headers,
            table_class="connection_tests",
            action="purge",
            scope="class",
            retention_period_days=30,
            is_enabled=True,
        ),
    )
    assert run["records_purged"] == 2  # a connection test ages by when it was made
    remaining = _ids("connection_tests")
    assert ct_old not in remaining and ct_live not in remaining
