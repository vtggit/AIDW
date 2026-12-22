"""Proof test for issue #1238 — the retention preview: what a sweep would do now.

One test drives the real stack: policies through the API, rows seeded directly into
the test DB, the sweep through POST /api/retention-policies/{id}/sweep, and the
previews through GET /api/retention-policies/{id}/preview (a stored policy, judged as
switched on whether it is or not) and GET /api/retention-preview (a not-stored policy,
its fields in the query, each of them optional). Around each preview the whole
database is compared — every table, its number of rows and a sum over the contents of
its rows — because a preview only reads: no run, no audit row, no change to any table.
A sweep that follows a preview deletes exactly the rows its records_to_purge counted.
"""

import uuid
from datetime import datetime, timedelta, timezone

from psycopg2.extras import Json

from app.db.connection import get_cursor

NOW = datetime.now(timezone.utc)
OLD = NOW - timedelta(days=90)
FRESH = NOW - timedelta(days=1)

PERIOD = 30

# The six class tables: the age column the sweep compares, the other time columns —
# seeded to say the opposite of the one that counts — and whether the class queues
# work (a pending row is queued work, a running row in-flight evidence; neither is
# ever counted or deleted).
# discovery_runs has no queued state: its live rows are running only.
CLASS_TIMES = {
    "connection_tests": ("created_at", ("updated_at", "tested_at"), ()),
    "runs": (
        "created_at",
        ("updated_at", "started_at", "finished_at"),
        ("pending", "running"),
    ),
    "discovery_runs": ("created_at", ("updated_at",), ("running",)),
    "ingested_records": ("updated_at", ("created_at", "ingested_at"), ()),
    "ingested_payloads": ("ingested_at", ("created_at", "updated_at"), ()),
    "field_profiles": ("updated_at", ("created_at",), ()),
}

CLASS_TABLES = tuple(CLASS_TIMES)


def _fingerprint():
    """Every table of the database: its number of rows and a sum over the contents
    of its rows (each row cast to text, hashed, the hashes summed — order-free)."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT tablename FROM pg_tables "
            "WHERE schemaname = current_schema() ORDER BY tablename"
        )
        tables = [row["tablename"] for row in cur.fetchall()]
        union = " UNION ALL ".join(
            f"SELECT {index} AS t, COUNT(*) AS n, COALESCE(SUM(hashtext(r::text)), 0) AS s "
            f'FROM "{name}" AS r'
            for index, name in enumerate(tables)
        )
        cur.execute(union)
        return {row["t"]: (row["n"], row["s"]) for row in cur.fetchall()}


def _preview(client, url, headers, params=None):
    """One preview request, with the whole database compared around it: a preview
    only reads, so the fingerprint must be identical before and after."""
    before = _fingerprint()
    resp = client.get(url, headers=headers, params=params or None)
    assert before == _fingerprint(), "the preview changed the database"
    return resp


def _figures(body):
    """The preview's five fields apart from the cutoff (a moment, not a figure)."""
    return {
        key: body[key]
        for key in (
            "records_total",
            "records_to_purge",
            "records_kept",
            "kept_datasets",
            "error_detail",
        )
    }


def _check_cutoff(body, period_days=PERIOD):
    """The cutoff is the moment before which a row is old: now minus the period."""
    assert body["error_detail"] is None
    cutoff = datetime.fromisoformat(body["cutoff"])
    expected = datetime.now(timezone.utc) - timedelta(days=period_days)
    assert abs((cutoff - expected).total_seconds()) < 3600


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
    return resp.json()


def _ids(table):
    with get_cursor() as cur:
        cur.execute(f'SELECT id FROM "{table}"')
        return {row["id"] for row in cur.fetchall()}


def _delete(table):
    with get_cursor() as cur:
        cur.execute(f'DELETE FROM "{table}"')


def _seed_class_rows(table, tag):
    """Three OLD and two FRESH rows of *table*, whose time columns other than the
    counting one say the opposite of it — plus, where the class queues work, an
    old queued or an old running row. Returns the ids by kind."""
    age_col, other_cols, live_statuses = CLASS_TIMES[table]
    ids = {"old": [], "fresh": [], "live": []}
    with get_cursor() as cur:
        for kind in ("old", "old", "old", "fresh", "fresh"):
            age = OLD if kind == "old" else FRESH
            other = FRESH if kind == "old" else OLD
            rid = str(uuid.uuid4())
            vals = {"id": rid, "name": f"{tag}-{kind}"}
            vals[age_col] = age
            for col in other_cols:
                vals[col] = other
            if live_statuses:
                vals["status"] = "succeeded" if kind == "old" else None
            if table == "ingested_records":
                vals["op"] = "insert"
                vals["business_key"] = f"bk-{tag}-{rid[:8]}"
            elif table == "ingested_payloads":
                vals["business_key"] = f"bk-{tag}-{rid[:8]}"
                vals["payload"] = Json({"tag": tag})
            cur.execute(
                f'INSERT INTO "{table}" ({", ".join(vals)}) '
                f"VALUES ({', '.join('%s' for _ in vals)})",
                list(vals.values()),
            )
            ids[kind].append(rid)
        for status in live_statuses:
            rid = str(uuid.uuid4())
            vals = {"id": rid, "name": f"{tag}-{status}", "status": status}
            vals[age_col] = OLD
            for col in other_cols:
                vals[col] = FRESH
            cur.execute(
                f'INSERT INTO "{table}" ({", ".join(vals)}) '
                f"VALUES ({', '.join('%s' for _ in vals)})",
                list(vals.values()),
            )
            ids["live"].append(rid)
    return ids


def _mk_dataset(client, admin_headers, name):
    resp = client.post("/api/datasets", json={"name": name}, headers=admin_headers)
    assert resp.status_code == 201, resp.text
    return resp.json()["id"]


def _make_pipeline(dataset_id, cursor_value):
    """A pipeline of *dataset_id*; cursor_value None stores no cursor position
    (a full-load position), anything else marks the dataset as loaded by its
    changes."""
    pipeline_id, cursor_id = str(uuid.uuid4()), str(uuid.uuid4())
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO pipelines (id, name, dataset_id, cdc_pattern) "
            "VALUES (%s, %s, %s, 'cursor')",
            (pipeline_id, f"pipe-{dataset_id[:8]}", dataset_id),
        )
        cur.execute(
            "INSERT INTO delta_cursors (id, name, pipeline_id, cursor_value) "
            "VALUES (%s, %s, %s, %s)",
            (cursor_id, f"cur-{pipeline_id[:8]}", pipeline_id, cursor_value),
        )


def _seed_owner_rows(dataset_id, tag):
    """Two OLD and one FRESH row of BOTH classes a load writes, for one owner — a
    dataset, or None for no dataset — whose time columns other than the counting
    one say the opposite of it. Returns the ids by class and kind."""
    ids = {}
    with get_cursor() as cur:
        for cls, age_col, others in (
            ("ingested_records", "updated_at", ("created_at", "ingested_at")),
            ("ingested_payloads", "ingested_at", ("created_at", "updated_at")),
        ):
            ids[cls] = {"old": [], "fresh": []}
            for kind in ("old", "old", "fresh"):
                age = OLD if kind == "old" else FRESH
                other = FRESH if kind == "old" else OLD
                rid = str(uuid.uuid4())
                vals = {
                    "id": rid,
                    "name": f"{tag}-{cls[:4]}-{kind}",
                    "dataset_id": dataset_id,
                }
                vals[age_col] = age
                for col in others:
                    vals[col] = other
                if cls == "ingested_records":
                    vals["op"] = "insert"
                    vals["business_key"] = f"bk-{tag}-{rid[:8]}"
                else:
                    vals["business_key"] = f"bk-{tag}-{rid[:8]}"
                    vals["payload"] = Json({"tag": tag})
                cur.execute(
                    f'INSERT INTO "{cls}" ({", ".join(vals)}) '
                    f"VALUES ({', '.join('%s' for _ in vals)})",
                    list(vals.values()),
                )
                ids[cls][kind].append(rid)
    return ids


def _error_body(text):
    """The preview's answer for a policy that no sweep can carry out: the text a
    run records as error_detail, null cutoff and null counts, no kept datasets."""
    return {
        "cutoff": None,
        "records_total": None,
        "records_to_purge": None,
        "records_kept": None,
        "kept_datasets": [],
        "error_detail": text,
    }


NO_PERIOD = "enabled policy has no valid retention_period_days"
MISMATCH = "policy names a dataset, but its scope is not 'dataset'"
NOT_PURGE = "action 'anonymize' is not yet supported (purge only)"
NO_DATASET_COLUMN = (
    "table class 'connection_tests' has no dataset_id column — a dataset-scoped "
    "policy cannot sweep it"
)
NO_DATASET_SET = "dataset-scoped policy has no dataset_id set"
NOT_SWEEPABLE = "table class 'not-a-class' is not sweepable"


def test_issue1238_freeform(client, admin_headers, user_headers):
    # ------------------------------------------------------------------
    # The ground: the six class tables, the run spine and the policies.
    # ------------------------------------------------------------------
    for table in (*CLASS_TABLES, "retention_runs", "retention_policies"):
        _delete(table)

    # ------------------------------------------------------------------
    # Each class: three old and two fresh rows, a policy judged off, by its
    # fields and on — the same figures; a sweep off deletes nothing, a sweep
    # on deletes exactly the rows the preview said.
    # ------------------------------------------------------------------
    for table in CLASS_TABLES:
        tag = f"r1238-{table[:8]}"
        seeded = _seed_class_rows(table, tag)
        policy_id = _mk_policy(
            client,
            admin_headers,
            table_class=table,
            action="purge",
            scope="class",
            retention_period_days=PERIOD,
            is_enabled=False,
        )
        fields = {
            "table_class": table,
            "action": "purge",
            "scope": "class",
            "dataset_id": None,  # no value: left out of the query
            "retention_period_days": PERIOD,
        }
        off = _preview(
            client,
            f"/api/retention-policies/{policy_id}/preview",
            admin_headers,
        ).json()
        by_fields = _preview(
            client,
            "/api/retention-preview",
            admin_headers,
            {key: value for key, value in fields.items() if value is not None},
        ).json()
        # the sweep while the policy is off deletes nothing
        run = _sweep(client, admin_headers, policy_id)
        assert run["status"] == "succeeded" and run["records_purged"] == 0
        assert run["error_detail"] is None  # the no-op of a switched-off policy
        assert _ids(table) == {
            *seeded["old"],
            *seeded["fresh"],
            *seeded["live"],
        }
        # switched on: the preview of the stored policy, judged as on
        put = client.put(
            f"/api/retention-policies/{policy_id}",
            json={"is_enabled": True},
            headers=admin_headers,
        )
        assert put.status_code == 200, put.text
        on = _preview(
            client,
            f"/api/retention-policies/{policy_id}/preview",
            admin_headers,
        ).json()
        # off, its fields, and on: the same figures, and the right ones
        expected_figures = _figures(
            {
                "records_total": 5,
                "records_to_purge": 3,
                "records_kept": 0,
                "kept_datasets": [],
                "error_detail": None,
            }
        )
        for body in (off, by_fields, on):
            assert _figures(body) == expected_figures, (table, body)
            _check_cutoff(body)
        # the sweep after it is on deletes as many rows as the preview said,
        # and the right ones: the old, never the fresh nor the queued/running
        run = _sweep(client, admin_headers, policy_id)
        assert run["status"] == "succeeded"
        assert run["records_purged"] == on["records_to_purge"] == 3
        assert _ids(table) == {*seeded["fresh"], *seeded["live"]}
        _delete(table)
        deleted = client.delete(
            f"/api/retention-policies/{policy_id}", headers=admin_headers
        )
        assert deleted.status_code == 204

    # ------------------------------------------------------------------
    # Loaded rows: four datasets loaded by their changes have old rows, and
    # all four are named; two other datasets and rows of no dataset have old
    # and fresh ones. The figures are right for the whole class and for one
    # dataset alone.
    # ------------------------------------------------------------------
    live_names = []
    live_ids = []
    for letter in "abcd":
        name = f"r1238-live-{letter}"
        live_names.append(name)
        live_ids.append(_mk_dataset(client, admin_headers, name))
        _make_pipeline(live_ids[-1], "2026-01-01T00:00:00Z")  # a stored position
    plain_e = _mk_dataset(client, admin_headers, "r1238-plain-e")
    _make_pipeline(plain_e, None)  # no position: a full-load position
    plain_f = _mk_dataset(client, admin_headers, "r1238-plain-f")  # no pipeline

    owner_rows = {}
    for dataset_id in (*live_ids, plain_e, plain_f, None):
        tag = f"r1238-{dataset_id[:8]}" if dataset_id else "r1238-nodataset"
        owner_rows[dataset_id] = _seed_owner_rows(dataset_id, tag)

    class_policy = _mk_policy(
        client,
        admin_headers,
        table_class="ingested_records",
        action="purge",
        scope="class",
        retention_period_days=PERIOD,
        is_enabled=True,
    )
    expected_figures = _figures(
        {
            "records_total": 21,
            "records_to_purge": 6,
            "records_kept": 8,
            "kept_datasets": sorted(live_names),
            "error_detail": None,
        }
    )
    whole_class = _preview(
        client,
        f"/api/retention-policies/{class_policy}/preview",
        admin_headers,
    ).json()
    assert _figures(whole_class) == expected_figures
    _check_cutoff(whole_class)
    # the not-stored twin: the same fields in the query
    whole_class_fields = _preview(
        client,
        "/api/retention-preview",
        admin_headers,
        {
            "table_class": "ingested_records",
            "action": "purge",
            "scope": "class",
            "retention_period_days": PERIOD,
        },
    ).json()
    assert _figures(whole_class_fields) == expected_figures

    # one dataset alone: a loaded one keeps its old rows, a plain one purges
    ds_policy = _mk_policy(
        client,
        admin_headers,
        table_class="ingested_records",
        action="purge",
        scope="dataset",
        dataset_id=live_ids[0],
        retention_period_days=PERIOD,
        is_enabled=True,
    )
    one_loaded = _preview(
        client,
        f"/api/retention-policies/{ds_policy}/preview",
        admin_headers,
    ).json()
    assert _figures(one_loaded) == _figures(
        {
            "records_total": 3,
            "records_to_purge": 0,
            "records_kept": 2,
            "kept_datasets": [live_names[0]],
            "error_detail": None,
        }
    )
    one_loaded_fields = _preview(
        client,
        "/api/retention-preview",
        admin_headers,
        {
            "table_class": "ingested_records",
            "action": "purge",
            "scope": "dataset",
            "dataset_id": live_ids[0],
            "retention_period_days": PERIOD,
        },
    ).json()
    assert _figures(one_loaded_fields) == _figures(one_loaded)
    one_plain = _preview(
        client,
        "/api/retention-preview",
        admin_headers,
        {
            "table_class": "ingested_records",
            "action": "purge",
            "scope": "dataset",
            "dataset_id": plain_e,
            "retention_period_days": PERIOD,
        },
    ).json()
    assert _figures(one_plain) == _figures(
        {
            "records_total": 3,
            "records_to_purge": 2,
            "records_kept": 0,
            "kept_datasets": [],
            "error_detail": None,
        }
    )

    # ------------------------------------------------------------------
    # A dataset's own policy can keep its rows longer: the class policy does
    # not cover them only when the dataset has a policy of its own for the
    # same class — dataset-scoped, switched on, longer period.
    # ------------------------------------------------------------------

    def _own_policy(scenario, table_class="ingested_records"):
        pid = _mk_policy(
            client,
            admin_headers,
            table_class=table_class,
            action="purge",
            scope=scenario["scope"],
            dataset_id=plain_e,
            retention_period_days=scenario["period"],
            is_enabled=scenario["enabled"],
        )
        body = _preview(
            client,
            f"/api/retention-policies/{class_policy}/preview",
            admin_headers,
        ).json()
        assert _figures(body) == scenario["figures"], (scenario, body)
        _check_cutoff(body)
        deleted = client.delete(f"/api/retention-policies/{pid}", headers=admin_headers)
        assert deleted.status_code == 204
        return pid

    covered = _figures(
        {
            "records_total": 21,
            "records_to_purge": 6,
            "records_kept": 8,
            "kept_datasets": sorted(live_names),
            "error_detail": None,
        }
    )
    # the same period: not longer — the class policy still covers the rows
    _own_policy(
        {"period": PERIOD, "scope": "dataset", "enabled": True, "figures": covered}
    )
    # a longer period while it is off: not switched on — still covered
    _own_policy(
        {"period": 60, "scope": "dataset", "enabled": False, "figures": covered}
    )
    # a longer period once it is on: the class policy no longer covers them
    _own_policy(
        {
            "period": 60,
            "scope": "dataset",
            "enabled": True,
            "figures": _figures(
                {
                    "records_total": 18,
                    "records_to_purge": 4,
                    "records_kept": 8,
                    "kept_datasets": sorted(live_names),
                    "error_detail": None,
                }
            ),
        }
    )
    # another scope: not a dataset-scoped policy of its own — still covered
    _own_policy({"period": 60, "scope": "class", "enabled": True, "figures": covered})
    # one for the other class: a different table_class — still covered
    _own_policy(
        {
            "period": 60,
            "scope": "dataset",
            "enabled": True,
            "figures": covered,
        },
        table_class="ingested_payloads",
    )
    # the class's sweep then leaves that dataset's rows alone
    own_pid = _mk_policy(
        client,
        admin_headers,
        table_class="ingested_records",
        action="purge",
        scope="dataset",
        dataset_id=plain_e,
        retention_period_days=60,
        is_enabled=True,
    )
    run = _sweep(client, admin_headers, class_policy)
    assert run["status"] == "succeeded"
    assert run["records_purged"] == 4  # as the preview said
    remaining = _ids("ingested_records")
    for kind in ("old", "fresh"):
        assert {*owner_rows[plain_e]["ingested_records"][kind]} <= remaining
    assert len(remaining) == 21 - 4
    # the sentence about the rows it kept: the loaded datasets, named
    assert run["error_detail"].startswith(
        f"Kept 8 old rows of {live_names[0]}, {live_names[1]}, {live_names[2]} and 1 more"
    )
    for pid in (class_policy, ds_policy, own_pid):
        deleted = client.delete(f"/api/retention-policies/{pid}", headers=admin_headers)
        assert deleted.status_code == 204

    # ------------------------------------------------------------------
    # Policies that cannot be swept: each text comes from both previews and
    # from the run, and nothing is deleted.
    # ------------------------------------------------------------------

    def _unsweptable(saved, fields, text, sentinel_table):
        sentinel = _ids(sentinel_table)
        if saved:
            body = _preview(
                client,
                f"/api/retention-policies/{saved}/preview",
                admin_headers,
            ).json()
            assert body == _error_body(text), body
        body = _preview(
            client,
            "/api/retention-preview",
            admin_headers,
            fields,
        ).json()
        assert body == _error_body(text), body
        if saved:
            run = _sweep(client, admin_headers, saved)
            assert run["status"] == "failed", run
            assert run["error_detail"] == text
            assert run["records_purged"] == 0
            assert _ids(sentinel_table) == sentinel  # nothing is deleted

    # an enabled policy with no period (and the ad-hoc twin with a period
    # that is not positive)
    sentinel = f"r1238-sentinel-ct-{uuid.uuid4().hex[:8]}"
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO connection_tests (id, name, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s)",
            (sentinel, sentinel, OLD, OLD),
        )
    no_period_pid = _mk_policy(
        client,
        admin_headers,
        table_class="connection_tests",
        action="purge",
        scope="class",
        is_enabled=True,
    )  # the period omitted
    _unsweptable(
        no_period_pid,
        {"table_class": "connection_tests", "action": "purge", "scope": "class"},
        NO_PERIOD,
        "connection_tests",
    )
    body = _preview(
        client,
        "/api/retention-preview",
        admin_headers,
        {
            "table_class": "connection_tests",
            "action": "purge",
            "scope": "class",
            "retention_period_days": 0,  # not positive: judged as no period
        },
    ).json()
    assert body == _error_body(NO_PERIOD)
    client.delete(f"/api/retention-policies/{no_period_pid}", headers=admin_headers)

    # a policy that names a dataset while its scope is not dataset
    mismatch_pid = _mk_policy(
        client,
        admin_headers,
        table_class="ingested_records",
        action="purge",
        scope="class",
        dataset_id=plain_e,
        retention_period_days=PERIOD,
        is_enabled=True,
    )
    _unsweptable(
        mismatch_pid,
        {
            "table_class": "ingested_records",
            "action": "purge",
            "scope": "class",
            "dataset_id": plain_e,
            "retention_period_days": PERIOD,
        },
        MISMATCH,
        "ingested_records",
    )
    deleted = client.delete(
        f"/api/retention-policies/{mismatch_pid}", headers=admin_headers
    )
    assert deleted.status_code == 204

    # a period so long it reaches before the year 1
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO discovery_runs (id, name, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s)",
            (sentinel, sentinel, OLD, OLD),
        )
    overflow_pid = _mk_policy(
        client,
        admin_headers,
        table_class="discovery_runs",
        action="purge",
        scope="class",
        retention_period_days=10**9,
        is_enabled=True,
    )
    _unsweptable(
        overflow_pid,
        {
            "table_class": "discovery_runs",
            "action": "purge",
            "scope": "class",
            "retention_period_days": 10**9,
        },
        NO_PERIOD,
        "discovery_runs",
    )
    client.delete(f"/api/retention-policies/{overflow_pid}", headers=admin_headers)

    # the texts of today
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO field_profiles (id, name, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s)",
            (sentinel, sentinel, OLD, OLD),
        )
    anonymize_pid = _mk_policy(
        client,
        admin_headers,
        table_class="field_profiles",
        action="anonymize",
        scope="class",
        retention_period_days=PERIOD,
        is_enabled=True,
    )
    _unsweptable(
        anonymize_pid,
        {
            "table_class": "field_profiles",
            "action": "anonymize",
            "scope": "class",
            "retention_period_days": PERIOD,
        },
        NOT_PURGE,
        "field_profiles",
    )
    client.delete(f"/api/retention-policies/{anonymize_pid}", headers=admin_headers)

    no_column_pid = _mk_policy(
        client,
        admin_headers,
        table_class="connection_tests",
        action="purge",
        scope="dataset",
        retention_period_days=PERIOD,
        is_enabled=True,
    )
    _unsweptable(
        no_column_pid,
        {
            "table_class": "connection_tests",
            "action": "purge",
            "scope": "dataset",
            "retention_period_days": PERIOD,
        },
        NO_DATASET_COLUMN,
        "connection_tests",
    )
    client.delete(f"/api/retention-policies/{no_column_pid}", headers=admin_headers)

    no_dataset_pid = _mk_policy(
        client,
        admin_headers,
        table_class="ingested_records",
        action="purge",
        scope="dataset",
        retention_period_days=PERIOD,
        is_enabled=True,
    )
    _unsweptable(
        no_dataset_pid,
        {
            "table_class": "ingested_records",
            "action": "purge",
            "scope": "dataset",
            "retention_period_days": PERIOD,
        },
        NO_DATASET_SET,
        "ingested_records",
    )
    client.delete(f"/api/retention-policies/{no_dataset_pid}", headers=admin_headers)

    # a table class that is not sweepable (only the ad-hoc preview can carry
    # it: the stored table_class is CHECK-constrained to the sweepable set)
    body = _preview(
        client,
        "/api/retention-preview",
        admin_headers,
        {
            "table_class": "not-a-class",
            "action": "purge",
            "scope": "class",
            "retention_period_days": PERIOD,
        },
    ).json()
    assert body == _error_body(NOT_SWEEPABLE), body

    # ------------------------------------------------------------------
    # Who may ask: 401 without a sign-in, 403 without the admin role, 200
    # for the admin — and the reads the user may make still answer.
    # ------------------------------------------------------------------
    who_policy = _mk_policy(
        client,
        admin_headers,
        table_class="connection_tests",
        action="purge",
        scope="class",
        retention_period_days=PERIOD,
        is_enabled=True,
    )
    assert (
        _preview(
            client, f"/api/retention-policies/{who_policy}/preview", admin_headers
        ).status_code
        == 200
    )
    assert _preview(client, "/api/retention-preview", admin_headers).status_code == 200
    assert (
        _preview(
            client, f"/api/retention-policies/{who_policy}/preview", user_headers
        ).status_code
        == 403
    )
    assert _preview(client, "/api/retention-preview", user_headers).status_code == 403
    assert (
        _preview(
            client, f"/api/retention-policies/{who_policy}/preview", {}
        ).status_code
        == 401
    )
    assert _preview(client, "/api/retention-preview", {}).status_code == 401
    # a read the user may make still answers
    assert client.get("/api/datasets", headers=user_headers).status_code == 200
    # an unknown policy, or an id with a NUL byte, gets 404
    assert (
        _preview(
            client,
            "/api/retention-policies/no-such-policy/preview",
            admin_headers,
        ).status_code
        == 404
    )
    assert (
        _preview(
            client, "/api/retention-policies/a%00b/preview", admin_headers
        ).status_code
        == 404
    )
    # a dataset_id with a NUL byte in the query gets 422
    assert (
        _preview(
            client,
            "/api/retention-preview",
            admin_headers,
            {"dataset_id": "bad\x00id"},
        ).status_code
        == 422
    )
