"""Proving test for issue #921 — sequence run times as real timestamptz.

Proves, end to end, against the test database:

* the types: information_schema.columns gives ``timestamp with time zone``
  for the four time columns of sequence_runs and sequence_run_steps;
* the input check: POST /api/sequence-runs answers 422 for a value that
  does not parse and for one without an offset, and stores a ``Z`` time
  back as ``+00:00``;
* the shared conversion: both sequence repositories reuse the row-to-dict
  helper of the runs repository rather than carrying a copy;
* the downgrade: at the parent revision the four columns are
  ``character varying`` again and a stored time reads back in the old
  text form;
* the conversion: text written in two spellings of an instant at the
  parent revision upgrades to that instant and reads back through the
  API in one normalized form.
"""

import uuid

from app.db.connection import get_cursor
from app.repositories import (
    runs_postgres_repository,
    sequence_run_steps_postgres_repository,
    sequence_runs_postgres_repository,
)
from tests.test_issue885_freeform import _alembic

_PARENT_REVISION = "0113_sequence_fks"
_COLUMNS = (
    ("sequence_runs", "started_at"),
    ("sequence_runs", "finished_at"),
    ("sequence_run_steps", "started_at"),
    ("sequence_run_steps", "finished_at"),
)


def _column_types() -> dict[tuple[str, str], str]:
    with get_cursor() as cur:
        cur.execute(
            "SELECT table_name, column_name, data_type "
            "FROM information_schema.columns "
            "WHERE table_schema = current_schema() "
            "AND table_name IN ('sequence_runs', 'sequence_run_steps') "
            "AND column_name IN ('started_at', 'finished_at')"
        )
        return {
            (row["table_name"], row["column_name"]): row["data_type"]
            for row in cur.fetchall()
        }


def test_issue921_freeform(client, admin_headers, user_headers):
    # The types.
    assert _column_types() == {
        column: "timestamp with time zone" for column in _COLUMNS
    }

    # The shared conversion: the sequence repositories do not carry their
    # own row-to-dict helper.
    assert (
        sequence_runs_postgres_repository._row_to_dict
        is runs_postgres_repository._row_to_dict
    )
    assert (
        sequence_run_steps_postgres_repository._row_to_dict
        is runs_postgres_repository._row_to_dict
    )

    # The input check: a value that does not parse, or carries no offset,
    # is refused.
    for body in (
        {"name": "bad", "started_at": "v1"},
        {"name": "bad", "started_at": "2026-12-03T10:00:00"},
        {"name": "bad", "finished_at": "not a time"},
    ):
        refused = client.post("/api/sequence-runs", json=body, headers=admin_headers)
        assert refused.status_code == 422, refused.text

    # A Z time is stored and read back with +00:00.
    z_run = client.post(
        "/api/sequence-runs",
        json={"name": "z", "started_at": "2026-12-03T10:00:00Z"},
        headers=admin_headers,
    )
    assert z_run.status_code == 201, z_run.text
    z_run_id = z_run.json()["id"]
    assert z_run.json()["started_at"] == "2026-12-03T10:00:00+00:00"

    conversion_run_id = str(uuid.uuid4())
    conversion_step_id = str(uuid.uuid4())
    try:
        # The downgrade: the columns go back to text and the Z time reads
        # back in the old form.
        _alembic("downgrade", _PARENT_REVISION)
        try:
            assert _column_types() == {
                column: "character varying" for column in _COLUMNS
            }
            with get_cursor() as cur:
                cur.execute(
                    "SELECT started_at FROM sequence_runs WHERE id = %s",
                    (z_run_id,),
                )
                assert (
                    cur.fetchone()["started_at"] == "2026-12-03T10:00:00.000000+00:00"
                )

            # The conversion: the two text spellings of an instant, written
            # at the parent revision in opposite orders on run and run step.
            with get_cursor() as cur:
                cur.execute(
                    "INSERT INTO sequence_runs "
                    "(id, name, started_at, finished_at) "
                    "VALUES (%s, %s, %s, %s)",
                    (
                        conversion_run_id,
                        "converted",
                        "2026-11-20T12:34:56.789000+00:00",
                        "2026-11-20 13:34:56.789+00",
                    ),
                )
                cur.execute(
                    "INSERT INTO sequence_run_steps "
                    "(id, name, run_id, started_at, finished_at) "
                    "VALUES (%s, %s, %s, %s, %s)",
                    (
                        conversion_step_id,
                        "converted",
                        conversion_run_id,
                        "2026-11-20 13:34:56.789+00",
                        "2026-11-20T12:34:56.789000+00:00",
                    ),
                )
        finally:
            _alembic("upgrade", "head")

        # Through the API, both spellings read back as the same instant in
        # one normalized form; the Z run keeps its +00:00.
        run = client.get(
            f"/api/sequence-runs/{conversion_run_id}", headers=user_headers
        )
        assert run.status_code == 200, run.text
        assert run.json()["started_at"] == "2026-11-20T12:34:56.789000+00:00"
        assert run.json()["finished_at"] == "2026-11-20T13:34:56.789000+00:00"

        step = client.get(
            f"/api/sequence-run-steps/{conversion_step_id}", headers=user_headers
        )
        assert step.status_code == 200, step.text
        assert step.json()["started_at"] == "2026-11-20T13:34:56.789000+00:00"
        assert step.json()["finished_at"] == "2026-11-20T12:34:56.789000+00:00"

        z = client.get(f"/api/sequence-runs/{z_run_id}", headers=user_headers)
        assert z.status_code == 200, z.text
        assert z.json()["started_at"] == "2026-12-03T10:00:00+00:00"
    finally:
        # Clean-up: the runs go, their run steps with them.
        with get_cursor() as cur:
            cur.execute(
                "DELETE FROM sequence_runs WHERE id IN (%s, %s)",
                (z_run_id, conversion_run_id),
            )
