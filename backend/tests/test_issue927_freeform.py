"""Proving test for issue #927 — check constraints on sequence run state.

Proves every acceptance criterion against the test database:

* the checks: ``pg_constraint`` holds the three constraints, and each
  definition names every allowed value;
* the API: ``POST /api/sequence-runs`` answers 422 naming the constraint
  for a status or a trigger outside its set, and 201 for an allowed status;
* the repository: creating a run step of that run with a status outside
  its set through ``SequenceRunStepPostgresRepository`` raises
  ``psycopg2.errors.CheckViolation``;
* the refusal: downgraded to the parent revision by name, a run with a
  status outside the set stops ``alembic upgrade head``, its stderr naming
  the column and its count, and the run stays; once the test deletes it,
  the upgrade finishes.
"""

import re
import subprocess

import psycopg2.errors
import pytest

from app.db.connection import get_cursor
from app.repositories.sequence_run_steps_postgres_repository import (
    SequenceRunStepPostgresRepository,
)
from tests.test_issue885_freeform import _alembic

_PARENT_REVISION = "0115_test_erasure_timestamptz"
_BAD_RUN_ID = "issue927-bad-run"

# (constraint name, allowed values); each definition must name them all.
_CHECKS = (
    (
        "sequence_runs_status_check",
        ("pending", "running", "completed", "failed"),
    ),
    (
        "sequence_runs_triggered_by_check",
        ("schedule", "manual"),
    ),
    (
        "sequence_run_steps_status_check",
        ("pending", "running", "success", "failed", "skipped"),
    ),
)


def _constraint_defs() -> dict[str, str]:
    names = [name for name, _values in _CHECKS]
    with get_cursor() as cur:
        cur.execute(
            "SELECT conname, pg_get_constraintdef(oid) AS condef "
            "FROM pg_constraint WHERE conname = ANY(%s)",
            (names,),
        )
        return {row["conname"]: row["condef"] for row in cur.fetchall()}


def _quoted_literals(condef: str) -> set[str]:
    """String literals of a constraint definition, each with '' unescaped."""
    return {
        literal.replace("''", "'")
        for literal in re.findall(r"'((?:[^']|'')*)'", condef)
    }


def _insert_run(run_id: str, status: str) -> None:
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO sequence_runs (id, name, status, created_at, updated_at) "
            "VALUES (%s, %s, %s, NOW(), NOW())",
            (run_id, "issue927 bad status", status),
        )


def _run_exists(run_id: str) -> bool:
    with get_cursor() as cur:
        cur.execute("SELECT 1 FROM sequence_runs WHERE id = %s", (run_id,))
        return cur.fetchone() is not None


def _delete_run(run_id: str) -> None:
    with get_cursor() as cur:
        cur.execute("DELETE FROM sequence_runs WHERE id = %s", (run_id,))


def test_issue927_freeform(client, admin_headers):
    created_run_ids: list[str] = []
    try:
        # The checks.
        defs = _constraint_defs()
        for name, allowed in _CHECKS:
            condef = defs.get(name)
            assert condef is not None, (name, defs)
            literals = _quoted_literals(condef)
            for value in allowed:
                assert value in literals, (name, value, condef)

        # The API.
        refused = client.post(
            "/api/sequence-runs",
            json={"name": "bad-status", "status": "v1"},
            headers=admin_headers,
        )
        assert refused.status_code == 422, refused.text
        assert "sequence_runs_status_check" in refused.json()["detail"]
        refused = client.post(
            "/api/sequence-runs",
            json={"name": "bad-trigger", "triggered_by": "cron"},
            headers=admin_headers,
        )
        assert refused.status_code == 422, refused.text
        assert "sequence_runs_triggered_by_check" in refused.json()["detail"]
        ok = client.post(
            "/api/sequence-runs",
            json={"name": "ok", "status": "pending"},
            headers=admin_headers,
        )
        assert ok.status_code == 201, ok.text
        run_id = ok.json()["id"]
        created_run_ids.append(run_id)

        # The repository.
        step_repo = SequenceRunStepPostgresRepository()
        with pytest.raises(psycopg2.errors.CheckViolation):
            step_repo.create({"name": "bad-step", "run_id": run_id, "status": "done"})

        # The refusal: at the parent revision the bad row is accepted, and
        # the upgrade then stops naming the column and its count; once the
        # row is gone the upgrade finishes.
        _alembic("downgrade", _PARENT_REVISION)
        try:
            _insert_run(_BAD_RUN_ID, "done")
            created_run_ids.append(_BAD_RUN_ID)
            with pytest.raises(subprocess.CalledProcessError) as refused_upgrade:
                _alembic("upgrade", "head")
            assert (
                "sequence_runs.status: 1 row(s)" in refused_upgrade.value.stderr
            ), refused_upgrade.value.stderr
            assert _run_exists(_BAD_RUN_ID)
        finally:
            _delete_run(_BAD_RUN_ID)
            _alembic("upgrade", "head")
    finally:
        with get_cursor() as cur:
            cur.execute(
                "DELETE FROM sequence_runs WHERE id = ANY(%s)",
                (created_run_ids,),
            )
