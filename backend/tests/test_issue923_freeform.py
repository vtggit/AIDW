"""Proving test for issue #923 — connection-test and erasure times are real timestamptz.

Proves every acceptance criterion against the test database:

* the types: ``information_schema.columns`` gives ``timestamp with time
  zone`` for ``connection_tests.tested_at`` and the two time columns of
  ``deletion_requests``;
* the input check: ``POST /api/connection-tests`` answers 422 for a
  ``tested_at`` that does not parse or has no UTC offset, and 201 for a
  ``Z`` time, read back with a ``+00:00`` offset;
* the downgrade: downgrading to the parent revision makes the three
  columns ``character varying`` again, the ``Z`` time reading back as
  ``2026-12-03T10:00:00.000000+00:00``;
* the conversion: a connection test and a completed deletion request
  whose times are inserted as text at the parent revision read back
  through the API as aware ISO-8601 instants after the upgrade to head.
"""

from app.db.connection import get_cursor
from tests.test_issue885_freeform import _alembic

_PARENT_REVISION = "0114_seq_run_timestamptz"
_CT_ID = "issue923-conv-ct"
_DR_ID = "issue923-conv-dr"


def _column_types() -> dict:
    """Map (table, column) to its data type from information_schema."""
    with get_cursor() as cur:
        cur.execute(
            "SELECT table_name, column_name, data_type "
            "FROM information_schema.columns "
            "WHERE table_name IN ('connection_tests', 'deletion_requests') "
            "AND column_name IN ('tested_at', 'verified_at', 'completed_at') "
            "ORDER BY table_name, column_name"
        )
        return {
            (row["table_name"], row["column_name"]): row["data_type"]
            for row in cur.fetchall()
        }


def test_issue923_freeform(client, admin_headers):
    # The types.
    assert _column_types() == {
        ("connection_tests", "tested_at"): "timestamp with time zone",
        ("deletion_requests", "verified_at"): "timestamp with time zone",
        ("deletion_requests", "completed_at"): "timestamp with time zone",
    }

    # The input check.
    refused = client.post(
        "/api/connection-tests",
        json={"name": "refused", "tested_at": "high"},
        headers=admin_headers,
    )
    assert refused.status_code == 422, refused.text
    naive = client.post(
        "/api/connection-tests",
        json={"name": "naive", "tested_at": "2026-12-03T10:00:00"},
        headers=admin_headers,
    )
    assert naive.status_code == 422, naive.text
    created = client.post(
        "/api/connection-tests",
        json={"name": "zulu", "tested_at": "2026-12-03T10:00:00Z"},
        headers=admin_headers,
    )
    assert created.status_code == 201, created.text
    z_id = created.json()["id"]
    assert created.json()["tested_at"] == "2026-12-03T10:00:00+00:00"

    try:
        # The downgrade.
        _alembic("downgrade", _PARENT_REVISION)
        try:
            assert _column_types() == {
                ("connection_tests", "tested_at"): "character varying",
                ("deletion_requests", "verified_at"): "character varying",
                ("deletion_requests", "completed_at"): "character varying",
            }
            zulu = client.get(f"/api/connection-tests/{z_id}", headers=admin_headers)
            assert zulu.status_code == 200, zulu.text
            assert zulu.json()["tested_at"] == "2026-12-03T10:00:00.000000+00:00"

            # The conversion: both text spellings inserted at the parent
            # revision must become the same instants after the upgrade.
            with get_cursor() as cur:
                cur.execute(
                    "INSERT INTO connection_tests (id, name, tested_at) "
                    "VALUES (%s, %s, %s)",
                    (_CT_ID, "conversion", "2026-11-20 13:34:56.789+00"),
                )
                cur.execute(
                    "INSERT INTO deletion_requests "
                    "(id, name, status, verified_at, completed_at) "
                    "VALUES (%s, %s, 'completed', %s, %s)",
                    (
                        _DR_ID,
                        "conversion",
                        "2026-11-20T12:34:56.789000+00:00",
                        "2026-11-20 13:34:56.789+00",
                    ),
                )
        finally:
            _alembic("upgrade", "head")

        # The conversion, read back through the API at head.
        converted = client.get(f"/api/connection-tests/{_CT_ID}", headers=admin_headers)
        assert converted.status_code == 200, converted.text
        assert converted.json()["tested_at"] == "2026-11-20T13:34:56.789000+00:00"
        erasure = client.get(f"/api/deletion-requests/{_DR_ID}", headers=admin_headers)
        assert erasure.status_code == 200, erasure.text
        assert erasure.json()["verified_at"] == "2026-11-20T12:34:56.789000+00:00"
        assert erasure.json()["completed_at"] == "2026-11-20T13:34:56.789000+00:00"
        zulu = client.get(f"/api/connection-tests/{z_id}", headers=admin_headers)
        assert zulu.status_code == 200, zulu.text
        assert zulu.json()["tested_at"] == "2026-12-03T10:00:00+00:00"
    finally:
        with get_cursor() as cur:
            cur.execute(
                "DELETE FROM connection_tests WHERE id IN (%s, %s)", (z_id, _CT_ID)
            )
            cur.execute("DELETE FROM deletion_requests WHERE id = %s", (_DR_ID,))
