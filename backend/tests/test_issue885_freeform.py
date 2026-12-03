"""Proving test for issue #885 — dataset names are unique within their source.

Proves every acceptance criterion against the test database:

* the index: ``pg_indexes`` holds ``uq_datasets_source_id_name`` on
  ``datasets`` with a definition containing ``UNIQUE`` and
  ``(source_id, name)``;
* duplicates refused: a second SQL insert of the same name under the
  same source raises ``psycopg2.errors.UniqueViolation``, and
  ``POST /api/datasets`` with that name and source answers 409 leaving
  exactly one such row;
* not constrained: the same name is accepted under a different source,
  and two rows share the name with no source;
* discovery: with in-API egress on and the metadata fetch stubbed to an
  EDMX with one ``Orders`` set, discovering the second source twice
  answers 200 both times and leaves exactly one ``Orders`` dataset for
  that source;
* the migration: downgrading to the parent revision drops the index and
  a duplicate insert is then accepted; upgrading stops with an error
  naming the duplicate group and deletes nothing; once this test deletes
  the duplicate, upgrading back to head restores the index.
"""

import os
import subprocess
import sys
from pathlib import Path

import psycopg2.errors
import pytest

from app.db.connection import get_cursor
from tests.test_issue664_freeform import _RICH_EDMX, _make_odata_source

_INDEX_NAME = "uq_datasets_source_id_name"
_PARENT_REVISION = "0110_dataset_delete_cascade"
_NAME = "uq-proof-885a"
_DS_FIRST = "issue885-first"
_DS_FIRST_DUP = "issue885-first-dup"
_DS_NOSRC_A = "issue885-nosrc-a"
_DS_NOSRC_B = "issue885-nosrc-b"


def _index_defs() -> list[dict]:
    with get_cursor() as cur:
        cur.execute(
            "SELECT indexname, indexdef FROM pg_indexes "
            "WHERE tablename = 'datasets' AND indexname = %s",
            (_INDEX_NAME,),
        )
        return [dict(row) for row in cur.fetchall()]


def _assert_index_present() -> None:
    defs = _index_defs()
    assert len(defs) == 1
    assert "UNIQUE" in defs[0]["indexdef"]
    assert "(source_id, name)" in defs[0]["indexdef"]


def _count_rows(source_id: str | None, name: str) -> int:
    with get_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) AS n FROM datasets "
            "WHERE name = %s AND source_id IS NOT DISTINCT FROM %s",
            (name, source_id),
        )
        row = cur.fetchone()
    return row["n"]


def _insert_dataset(dataset_id: str, source_id: str | None) -> None:
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO datasets (id, name, source_id, created_at, updated_at) "
            "VALUES (%s, %s, %s, NOW(), NOW())",
            (dataset_id, _NAME, source_id),
        )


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


def test_issue885_freeform(client, admin_headers, monkeypatch):
    sid_one = _make_odata_source(client, admin_headers, "iss885-src-one")
    sid_two = _make_odata_source(client, admin_headers, "iss885-src-two")

    # The index.
    _assert_index_present()

    # Duplicates refused.
    _insert_dataset(_DS_FIRST, sid_one)
    with pytest.raises(psycopg2.errors.UniqueViolation):
        _insert_dataset(_DS_FIRST_DUP, sid_one)
    refused = client.post(
        "/api/datasets",
        json={"name": _NAME, "source_id": sid_one},
        headers=admin_headers,
    )
    assert refused.status_code == 409, refused.text
    assert _count_rows(sid_one, _NAME) == 1

    # Not constrained: a different source, and rows with no source.
    other = client.post(
        "/api/datasets",
        json={"name": _NAME, "source_id": sid_two},
        headers=admin_headers,
    )
    assert other.status_code == 201, other.text
    ds_other = other.json()["id"]
    _insert_dataset(_DS_NOSRC_A, None)
    _insert_dataset(_DS_NOSRC_B, None)
    assert _count_rows(sid_two, _NAME) == 1
    assert _count_rows(None, _NAME) == 2

    # Discovery: the upsert by (source_id, name) stays conflict-free.
    monkeypatch.setattr("app.api.discovery.ENABLE_INAPI_EGRESS", True)
    monkeypatch.setattr("app.discovery.service._fetch_metadata", lambda url: _RICH_EDMX)
    for _attempt in range(2):
        r = client.post(f"/api/sources/{sid_two}/discover", headers=admin_headers)
        assert r.status_code == 200, r.text
    with get_cursor() as cur:
        cur.execute(
            "SELECT COUNT(*) AS n FROM datasets "
            "WHERE source_id = %s AND name = 'Orders'",
            (sid_two,),
        )
        assert cur.fetchone()["n"] == 1

    # The migration: the parent revision has no index, so the duplicate
    # insert is accepted there. Upgrading then stops, naming the group and
    # deleting nothing; once the test deletes the duplicate the index returns.
    _alembic("downgrade", _PARENT_REVISION)
    try:
        assert _index_defs() == []
        _insert_dataset(_DS_FIRST_DUP, sid_one)
        assert _count_rows(sid_one, _NAME) == 2
        with pytest.raises(subprocess.CalledProcessError) as refused_upgrade:
            _alembic("upgrade", "head")
        assert "duplicate (source_id, name)" in refused_upgrade.value.stderr
        assert _NAME in refused_upgrade.value.stderr
        assert _count_rows(sid_one, _NAME) == 2
        assert _index_defs() == []
        with get_cursor() as cur:
            cur.execute("DELETE FROM datasets WHERE id = %s", (_DS_FIRST_DUP,))
        assert _count_rows(sid_one, _NAME) == 1
    finally:
        with get_cursor() as cur:  # idempotent: the upgrade needs no duplicate left
            cur.execute("DELETE FROM datasets WHERE id = %s", (_DS_FIRST_DUP,))
        _alembic("upgrade", "head")
    _assert_index_present()

    # Delete every dataset the test created.
    with get_cursor() as cur:
        cur.execute(
            "DELETE FROM datasets WHERE id IN (%s, %s, %s, %s) "
            "OR (source_id = %s AND name = 'Orders')",
            (_DS_FIRST, ds_other, _DS_NOSRC_A, _DS_NOSRC_B, sid_two),
        )
    assert _count_rows(sid_one, _NAME) == 0
    assert _count_rows(sid_two, _NAME) == 0
    assert _count_rows(None, _NAME) == 0
