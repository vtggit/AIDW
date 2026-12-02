"""Proving test for issue #884 — deleting a dataset cascades to its derived rows.

Proves every acceptance criterion against the test database:

* ``DELETE /api/datasets/<gone>`` answers 204 and removes all six of the
  dataset's rows (dataset, discovered field, field profile, PII flag,
  op-log row, payload) while a sibling dataset's six rows stay intact;
* a dataset that holds erasure records still answers 409 and keeps all
  of its rows;
* ``pg_constraint`` holds exactly one FK on each of the four derived
  columns, composite or single, each with ``confdeltype`` ``c``;
* downgrading to the parent revision restores ``ON DELETE SET NULL``
  (``confdeltype`` ``n``) on all four, and upgrading to head restores
  ``c``.
"""

import hashlib
import os
import subprocess
import sys
from pathlib import Path

import psycopg2.extensions

from app.db.connection import get_cursor

_LABELS = ("gone", "kept", "held")
_ENTRY_ID = "issue884-held-entry"
_PARENT_REVISION = "0109_runs_capped_skipped"
_KEY_HASH = hashlib.sha256(b"issue884 erasure").hexdigest()

# (table, constraint name, source column, target table)
_FKS = (
    ("ingested_records", "ingested_records_dataset_id_fkey", "dataset_id", "datasets"),
    (
        "discovered_fields",
        "discovered_fields_dataset_id_fkey",
        "dataset_id",
        "datasets",
    ),
    (
        "field_profiles",
        "field_profiles_discovered_field_id_fkey",
        "discovered_field_id",
        "discovered_fields",
    ),
    ("pii_flags", "pii_flags_dataset_id_fkey", "dataset_id", "datasets"),
)

# (table, id suffix) for the six derived rows of each dataset.
_ROW_TABLES = (
    "datasets",
    "discovered_fields",
    "field_profiles",
    "pii_flags",
    "ingested_records",
    "ingested_payloads",
)


def _row_id(label: str, table: str) -> str:
    """The id the test gives the label's row in ``table``."""
    suffixes = {
        "datasets": "",
        "discovered_fields": "-field",
        "field_profiles": "-profile",
        "pii_flags": "-flag",
        "ingested_records": "-record",
        "ingested_payloads": "-payload",
    }
    return f"issue884-{label}{suffixes[table]}"


def _seed() -> None:
    """Three datasets, each with its full set of six derived rows.

    "held" additionally carries a suppression entry, the erasure record
    whose RESTRICT foreign key must block its deletion.
    """
    with get_cursor() as cur:
        for label in _LABELS:
            dataset_id = _row_id(label, "datasets")
            field_id = _row_id(label, "discovered_fields")
            profile_id = _row_id(label, "field_profiles")
            flag_id = _row_id(label, "pii_flags")
            record_id = _row_id(label, "ingested_records")
            payload_id = _row_id(label, "ingested_payloads")
            business_key = f"K-{label}"
            cur.execute(
                "INSERT INTO datasets (id, name, created_at, updated_at) "
                "VALUES (%s, %s, NOW(), NOW())",
                (dataset_id, label),
            )
            cur.execute(
                "INSERT INTO discovered_fields "
                "(id, name, dataset_id, created_at, updated_at) "
                "VALUES (%s, %s, %s, NOW(), NOW())",
                (field_id, f"field:{label}", dataset_id),
            )
            cur.execute(
                "INSERT INTO field_profiles "
                "(id, name, discovered_field_id, min_value, max_value, "
                "most_common_value, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, %s, NOW(), NOW())",
                (
                    profile_id,
                    f"profile:{label}",
                    field_id,
                    f"min:{label}",
                    f"max:{label}",
                    f"common:{label}",
                ),
            )
            cur.execute(
                "INSERT INTO pii_flags "
                "(id, name, discovered_field_id, dataset_id, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, NOW(), NOW())",
                (flag_id, f"flag:{label}", field_id, dataset_id),
            )
            cur.execute(
                "INSERT INTO ingested_records "
                "(id, name, dataset_id, business_key, op, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, 'insert', NOW(), NOW())",
                (record_id, f"rec:{business_key}", dataset_id, business_key),
            )
            cur.execute(
                "INSERT INTO ingested_payloads "
                "(id, name, dataset_id, business_key, payload, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s::jsonb, NOW(), NOW())",
                (
                    payload_id,
                    f"payload:{business_key}",
                    dataset_id,
                    business_key,
                    '{"source": "issue884"}',
                ),
            )
        cur.execute(
            "INSERT INTO suppression_entries "
            "(id, name, key_hash, dataset_id, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, NOW(), NOW())",
            (_ENTRY_ID, "issue884 erasure", _KEY_HASH, _row_id("held", "datasets")),
        )


def _present_tables(label: str) -> list[str]:
    """The seeded tables in which the label's row still exists."""
    with get_cursor() as cur:
        present = []
        for table in _ROW_TABLES:
            cur.execute(
                f"SELECT 1 FROM {table} WHERE id = %s", (_row_id(label, table),)
            )
            if cur.fetchone() is not None:
                present.append(table)
        return present


def _fk_rule(
    table: str, column: str, cur: psycopg2.extensions.cursor | None = None
) -> list[dict]:
    """The FKs of ``table`` that touch ``column``, with their ON DELETE rule.

    A foreign key counts on every column it uses, composite or single:
    the join matches the column at any position of ``conkey``.
    """
    if cur is None:
        with get_cursor() as own:
            return _fk_rule(table, column, own)
    cur.execute(
        "SELECT c.conname, c.confdeltype, t.relname AS target_table "
        "FROM pg_constraint c "
        "JOIN pg_attribute a "
        "ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey) "
        "JOIN pg_class t ON t.oid = c.confrelid "
        "WHERE c.conrelid = %s::regclass "
        "AND c.contype = 'f' "
        "AND a.attname = %s",
        (table, column),
    )
    return [dict(row) for row in cur.fetchall()]


def _alembic(*args: str) -> None:
    """Run an alembic command against the test database."""
    backend_dir = Path(__file__).resolve().parents[1]
    env = {**os.environ, "DB_NAME": "aicrm_test_db"}
    subprocess.run(
        [
            sys.executable,
            "-m",
            "alembic",
            "-c",
            str(backend_dir / "alembic.ini"),
            *args,
        ],
        cwd=backend_dir,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )


def test_issue884_freeform(client, admin_headers):
    _seed()

    # The cascade delete: all six of "gone"'s rows go, "kept"'s stay.
    deleted = client.delete(
        f"/api/datasets/{_row_id('gone', 'datasets')}", headers=admin_headers
    )
    assert deleted.status_code == 204, deleted.text
    assert _present_tables("gone") == []
    assert _present_tables("kept") == list(_ROW_TABLES)

    # The erasure record still blocks deletion.
    refused = client.delete(
        f"/api/datasets/{_row_id('held', 'datasets')}", headers=admin_headers
    )
    assert refused.status_code == 409, refused.text
    detail = refused.json()["detail"]
    assert _row_id("held", "datasets") in detail
    assert "erasure records" in detail
    assert _present_tables("held") == list(_ROW_TABLES)

    # The catalog: exactly one FK on each derived column, all CASCADE.
    for table, constraint, column, target in _FKS:
        rules = _fk_rule(table, column)
        assert len(rules) == 1, (table, column, rules)
        assert rules[0]["conname"] == constraint
        assert rules[0]["target_table"] == target
        assert rules[0]["confdeltype"] == "c"

    # The catalog query counts composite FKs: a two-column probe FK must be
    # reported on both of its columns.
    probe_names = set()
    with get_cursor() as cur:
        cur.execute(
            "CREATE TEMP TABLE issue884_probe_target "
            "(id VARCHAR(64) PRIMARY KEY, tag VARCHAR(64), UNIQUE (id, tag))"
        )
        cur.execute(
            "CREATE TEMP TABLE issue884_probe_child "
            "(id VARCHAR(64) PRIMARY KEY, target_id VARCHAR(64), "
            "tag VARCHAR(64), "
            "FOREIGN KEY (target_id, tag) "
            "REFERENCES issue884_probe_target (id, tag) ON DELETE CASCADE)"
        )
        for column in ("target_id", "tag"):
            rules = _fk_rule("issue884_probe_child", column, cur)
            assert len(rules) == 1, (column, rules)
            assert rules[0]["confdeltype"] == "c"
            probe_names.add(rules[0]["conname"])
    assert len(probe_names) == 1

    # The migration: the parent revision had ON DELETE SET NULL.
    _alembic("downgrade", _PARENT_REVISION)
    try:
        for table, _constraint, column, _target in _FKS:
            rules = _fk_rule(table, column)
            assert len(rules) == 1
            assert rules[0]["confdeltype"] == "n"
    finally:
        _alembic("upgrade", "head")
    for table, _constraint, column, _target in _FKS:
        rules = _fk_rule(table, column)
        assert len(rules) == 1
        assert rules[0]["confdeltype"] == "c"

    # Delete everything the test seeded, the erasure record first.
    with get_cursor() as cur:
        cur.execute("DELETE FROM suppression_entries WHERE id = %s", (_ENTRY_ID,))
        for label in _LABELS:
            for table in (
                "ingested_payloads",
                "ingested_records",
                "field_profiles",
                "pii_flags",
                "discovered_fields",
            ):
                cur.execute(
                    f"DELETE FROM {table} WHERE id = %s", (_row_id(label, table),)
                )
        cur.execute(
            "DELETE FROM datasets WHERE id IN (%s, %s, %s)",
            tuple(_row_id(label, "datasets") for label in _LABELS),
        )
