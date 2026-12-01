"""Retention sweep coverage for the ingested_payloads class.

Drives the real stack the way test_retention_sweep.py does: policies through
POST /api/retention-policies, payload rows seeded by SQL, sweeps through
POST /api/retention-policies/{id}/sweep — a dataset-scoped purge for dataset A
first, then a class-scoped purge for the same class.
"""

import uuid
from datetime import datetime, timedelta, timezone

import psycopg2.extras

NOW = datetime.now(timezone.utc)
OLD = NOW - timedelta(days=90)
FRESH = NOW - timedelta(days=1)


def _seed_payloads(rows):
    """INSERT (id, name, dataset_id, business_key, payload, created_at) payload rows."""
    from app.db.connection import get_cursor

    with get_cursor() as cur:
        for r in rows:
            cur.execute(
                "INSERT INTO ingested_payloads "
                "(id, name, dataset_id, business_key, payload, ingested_at, "
                "created_at, updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    r["id"],
                    r["id"],
                    r["dataset_id"],
                    r["business_key"],
                    psycopg2.extras.Json(r["payload"]),
                    r["created_at"],
                    r["created_at"],
                    r["created_at"],
                ),
            )


def _payload_ids(dataset_id):
    from app.db.connection import get_cursor

    with get_cursor() as cur:
        cur.execute(
            "SELECT id FROM ingested_payloads WHERE dataset_id = %s", (dataset_id,)
        )
        return {r["id"] for r in cur.fetchall()}  # RealDictCursor rows


def _all_payload_ids():
    from app.db.connection import get_cursor

    with get_cursor() as cur:
        cur.execute("SELECT id FROM ingested_payloads")
        return {r["id"] for r in cur.fetchall()}  # RealDictCursor rows


def _mk_policy(client, admin_headers, **fields):
    body = {"name": f"policy-{uuid.uuid4().hex[:8]}", **fields}
    resp = client.post("/api/retention-policies", json=body, headers=admin_headers)
    assert resp.status_code == 201, resp.text
    return resp.json()["id"]


def test_issue843_freeform(client, admin_headers):
    ds_a = client.post(
        "/api/datasets", json={"name": "payload-sweep-a"}, headers=admin_headers
    )
    ds_b = client.post(
        "/api/datasets", json={"name": "payload-sweep-b"}, headers=admin_headers
    )
    assert ds_a.status_code == 201 and ds_b.status_code == 201
    a, b = ds_a.json()["id"], ds_b.json()["id"]

    pid = _mk_policy(
        client,
        admin_headers,
        table_class="ingested_payloads",
        action="purge",
        scope="dataset",
        dataset_id=a,
        retention_period_days=30,
        is_enabled=True,
    )
    old_a, old_b, fresh_a = (f"ip-{uuid.uuid4().hex[:8]}" for _ in range(3))
    _seed_payloads(
        [
            {
                "id": old_a,
                "dataset_id": a,
                "business_key": "bk-old-a",
                "payload": {"source": "a"},
                "created_at": OLD,
            },
            {
                "id": old_b,
                "dataset_id": b,
                "business_key": "bk-old-b",
                "payload": {"source": "b"},
                "created_at": OLD,
            },
            {
                "id": fresh_a,
                "dataset_id": a,
                "business_key": "bk-fresh-a",
                "payload": {"source": "a"},
                "created_at": FRESH,
            },
        ]
    )
    r = client.post(f"/api/retention-policies/{pid}/sweep", headers=admin_headers)
    assert r.status_code == 200, r.text
    run = r.json()
    assert run["status"] == "succeeded"
    assert run["records_purged"] == 1
    all_ids = _all_payload_ids()
    assert old_a not in all_ids  # purged from the whole table, not just out of A
    assert old_b in all_ids and fresh_a in all_ids
    assert old_a not in _payload_ids(a)  # A's old row purged
    assert old_b in _payload_ids(b) and fresh_a in _payload_ids(
        a
    )  # other dataset + fresh kept

    class_pid = _mk_policy(
        client,
        admin_headers,
        table_class="ingested_payloads",
        action="purge",
        scope="class",
        retention_period_days=30,
        is_enabled=True,
    )
    run2 = client.post(
        f"/api/retention-policies/{class_pid}/sweep", headers=admin_headers
    ).json()
    assert run2["status"] == "succeeded" and run2["records_purged"] == 1
    all_ids = _all_payload_ids()
    assert old_b not in all_ids  # purged from the whole table, not just out of B
    assert fresh_a in all_ids
    assert old_b not in _payload_ids(b)  # the class sweep purged B's old row
    assert fresh_a in _payload_ids(a)  # fresh row still below the cutoff

    # free the ingested_payloads class-wide slot (partial-unique where dataset_id IS NULL)
    client.delete(f"/api/retention-policies/{class_pid}", headers=admin_headers)
    client.delete(f"/api/retention-policies/{pid}", headers=admin_headers)
