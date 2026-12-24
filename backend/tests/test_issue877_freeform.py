"""Proving test for issue #877 — deleting a dataset that holds erasure records.

Proves every acceptance criterion against the test database:

* ``DELETE /api/datasets/<held>`` answers 409 and leaves both the dataset
  and the suppression entry in place;
* the database itself refuses the ``DELETE`` with a foreign key violation
  on ``suppression_entries_dataset_id_fkey``;
* a dataset without erasure records still deletes (204);
* ``pg_constraint`` holds exactly one FK from
  ``suppression_entries(dataset_id)`` to ``datasets``, with
  ``confdeltype`` ``r``;
* downgrading to the parent revision restores ``ON DELETE SET NULL``
  (``confdeltype`` ``n``) and upgrading to head restores ``r``;
* once the entry is gone, the dataset deletes (204).
"""

import hashlib
import os
import subprocess
import sys
from pathlib import Path

import psycopg2.errors
import pytest

from app.db.connection import get_cursor

_HELD_ID = "issue877-held"
_FREE_ID = "issue877-free"
_ENTRY_ID = "issue877-entry"
_FK_NAME = "suppression_entries_dataset_id_fkey"
_PARENT_REVISION = "0107_feed_cred_pii_reader"
_KEY_HASH = hashlib.sha256(b"issue877 erasure").hexdigest()


def _seed() -> None:
    """Two datasets and one suppression entry pointing at the held one."""
    with get_cursor() as cur:
        for dataset_id, name in ((_HELD_ID, "held"), (_FREE_ID, "free")):
            cur.execute(
                "INSERT INTO datasets (id, name, created_at, updated_at) "
                "VALUES (%s, %s, NOW(), NOW())",
                (dataset_id, name),
            )
        cur.execute(
            "INSERT INTO suppression_entries "
            "(id, name, key_hash, dataset_id, created_at, updated_at) "
            "VALUES (%s, %s, %s, %s, NOW(), NOW())",
            (_ENTRY_ID, "issue877 erasure", _KEY_HASH, _HELD_ID),
        )


def _dataset_exists(dataset_id: str) -> bool:
    with get_cursor() as cur:
        cur.execute("SELECT 1 FROM datasets WHERE id = %s", (dataset_id,))
        return cur.fetchone() is not None


def _entry_dataset_id() -> str | None:
    with get_cursor() as cur:
        cur.execute(
            "SELECT dataset_id FROM suppression_entries WHERE id = %s", (_ENTRY_ID,)
        )
        row = cur.fetchone()
    return row["dataset_id"] if row else None


def _erasure_fks() -> list[dict]:
    """FKs from suppression_entries to datasets, with their source columns."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT c.conname, "
            "c.confdeltype, "
            "(SELECT array_agg(a.attname) "
            "FROM unnest(c.conkey) AS k(attnum) "
            "JOIN pg_attribute a ON a.attrelid = c.conrelid "
            "AND a.attnum = k.attnum) AS source_columns "
            "FROM pg_constraint c "
            "WHERE c.conrelid = 'suppression_entries'::regclass "
            "AND c.confrelid = 'datasets'::regclass "
            "AND c.contype = 'f'"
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


def test_issue877_freeform(client, admin_headers):
    _seed()

    # The API refuses.
    refused = client.delete(f"/api/datasets/{_HELD_ID}", headers=admin_headers)
    assert refused.status_code == 409, refused.text
    detail = refused.json()["detail"]
    assert "Dataset 'held' cannot be removed: an erasure concerns it" in detail
    assert _dataset_exists(_HELD_ID)
    assert _entry_dataset_id() == _HELD_ID

    # The database refuses.
    with (
        pytest.raises(psycopg2.errors.ForeignKeyViolation) as excinfo,
        get_cursor() as cur,
    ):
        cur.execute("DELETE FROM datasets WHERE id = %s", (_HELD_ID,))
    assert excinfo.value.diag.constraint_name == _FK_NAME
    assert _dataset_exists(_HELD_ID)

    # Other datasets.
    freed = client.delete(f"/api/datasets/{_FREE_ID}", headers=admin_headers)
    assert freed.status_code == 204, freed.text
    assert not _dataset_exists(_FREE_ID)

    # The catalog.
    fks = _erasure_fks()
    assert len(fks) == 1
    assert fks[0]["source_columns"] == ["dataset_id"]
    assert fks[0]["confdeltype"] == "r"

    # The migration.
    _alembic("downgrade", _PARENT_REVISION)
    try:
        fks = _erasure_fks()
        assert len(fks) == 1
        assert fks[0]["confdeltype"] == "n"
    finally:
        _alembic("upgrade", "head")
    fks = _erasure_fks()
    assert len(fks) == 1
    assert fks[0]["confdeltype"] == "r"

    # After the entry is gone.
    with get_cursor() as cur:
        cur.execute("DELETE FROM suppression_entries WHERE id = %s", (_ENTRY_ID,))
    deleted = client.delete(f"/api/datasets/{_HELD_ID}", headers=admin_headers)
    assert deleted.status_code == 204, deleted.text
    assert not _dataset_exists(_HELD_ID)

    # Delete everything the test seeded.
    with get_cursor() as cur:
        cur.execute("DELETE FROM suppression_entries WHERE id = %s", (_ENTRY_ID,))
        cur.execute("DELETE FROM datasets WHERE id IN (%s, %s)", (_HELD_ID, _FREE_ID))
