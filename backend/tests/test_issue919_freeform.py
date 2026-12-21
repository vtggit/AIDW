"""Proving test for issue #919 — foreign keys for the load-sequence graph.

Proves every acceptance criterion against the test database:

* the keys: ``pg_constraint`` holds the five constraints, with
  ``confdeltype`` ``c``, ``c``, ``n``, ``c`` and ``r`` in the order of
  the migration;
* an unknown parent: ``POST /api/sequence-runs`` with an unknown
  ``sequence_id`` answers 422;
* the delete checks: deleting the pipeline a step still uses answers
  409 naming the load sequence (``fk-sequence``) and leaves the pipeline
  and the step;
  deleting the step answers 204 and leaves the run step with
  ``step_id`` NULL; deleting the load sequence answers 204 and removes
  the run and the run step with it;
* an orphan: downgraded to the parent revision, a run whose
  ``sequence_id`` has no parent stops ``alembic upgrade head``, its
  stderr naming the link and its count, and the run stays; once the
  test deletes it, the upgrade finishes.
"""

import subprocess

import pytest

from app.db.connection import get_cursor
from app.repositories.sequence_run_steps_postgres_repository import (
    SequenceRunStepPostgresRepository,
)
from tests.test_issue885_freeform import _alembic

_PARENT_REVISION = "0112_seq_run_execute_request"

# (constraint name, expected confdeltype), in the order of the migration.
_KEYS = (
    ("sequence_runs_sequence_id_fkey", "c"),
    ("sequence_run_steps_run_id_fkey", "c"),
    ("sequence_run_steps_step_id_fkey", "n"),
    ("sequence_steps_sequence_id_fkey", "c"),
    ("sequence_steps_pipeline_id_fkey", "r"),
)

_ORPHAN_RUN_ID = "issue919-orphan-run"
_ORPHAN_SEQUENCE_ID = "issue919-no-such-sequence"


def _constraint_states() -> dict[str, str]:
    names = [name for name, _rule in _KEYS]
    with get_cursor() as cur:
        cur.execute(
            "SELECT conname, confdeltype FROM pg_constraint " "WHERE conname = ANY(%s)",
            (names,),
        )
        return {row["conname"]: row["confdeltype"] for row in cur.fetchall()}


def _row_exists(table: str, row_id: str) -> bool:
    with get_cursor() as cur:
        cur.execute(f"SELECT 1 FROM {table} WHERE id = %s", (row_id,))
        return cur.fetchone() is not None


def test_issue919_freeform(client, admin_headers):
    run_step_repo = SequenceRunStepPostgresRepository()

    # The keys.
    states = _constraint_states()
    for name, rule in _KEYS:
        assert states.get(name) == rule, (name, states)

    # An unknown parent.
    refused = client.post(
        "/api/sequence-runs",
        json={"name": "orphan", "sequence_id": _ORPHAN_SEQUENCE_ID},
        headers=admin_headers,
    )
    assert refused.status_code == 422, refused.text

    # Setup for the delete checks: a pipeline, a load sequence with one
    # step that uses it, a run of the sequence, and a run step for that
    # step (through the repository).
    pipeline_id = client.post(
        "/api/pipelines", json={"name": "fk-pipeline"}, headers=admin_headers
    ).json()["id"]
    sequence_id = client.post(
        "/api/load-sequences",
        json={"name": "fk-sequence"},
        headers=admin_headers,
    ).json()["id"]
    step_id = client.post(
        "/api/sequence-steps",
        json={
            "name": "fk-step",
            "sequence_id": sequence_id,
            "pipeline_id": pipeline_id,
        },
        headers=admin_headers,
    ).json()["id"]
    run_id = client.post(
        "/api/sequence-runs",
        json={"name": "fk-run", "sequence_id": sequence_id},
        headers=admin_headers,
    ).json()["id"]
    run_step_id = run_step_repo.create(
        {"name": "fk-run-step", "run_id": run_id, "step_id": step_id}
    )["id"]

    # Deleting the pipeline is refused while a step still uses it.
    refused = client.delete(f"/api/pipelines/{pipeline_id}", headers=admin_headers)
    assert refused.status_code == 409, refused.text
    assert "fk-sequence" in refused.json()["detail"]
    assert _row_exists("pipelines", pipeline_id)
    assert _row_exists("sequence_steps", step_id)

    # Deleting the step leaves the run step, with its step reference nulled.
    assert (
        client.delete(
            f"/api/sequence-steps/{step_id}", headers=admin_headers
        ).status_code
        == 204
    )
    run_step = run_step_repo.get_by_id(run_step_id)
    assert run_step is not None
    assert run_step["step_id"] is None

    # Deleting the load sequence removes the run and, with it, the run step.
    assert (
        client.delete(
            f"/api/load-sequences/{sequence_id}", headers=admin_headers
        ).status_code
        == 204
    )
    assert not _row_exists("sequence_runs", run_id)
    assert run_step_repo.get_by_id(run_step_id) is None

    # An orphan: downgraded to the parent revision, a run whose
    # sequence_id has no parent stops the upgrade, named; the run stays.
    _alembic("downgrade", _PARENT_REVISION)
    try:
        with get_cursor() as cur:
            cur.execute(
                "INSERT INTO sequence_runs "
                "(id, name, sequence_id, created_at, updated_at) "
                "VALUES (%s, %s, %s, NOW(), NOW())",
                (_ORPHAN_RUN_ID, "orphan", _ORPHAN_SEQUENCE_ID),
            )
        with pytest.raises(subprocess.CalledProcessError) as refused_upgrade:
            _alembic("upgrade", "head")
        assert "sequence_runs.sequence_id: 1 row(s)" in refused_upgrade.value.stderr
        assert _row_exists("sequence_runs", _ORPHAN_RUN_ID)
    finally:
        with get_cursor() as cur:  # idempotent: the upgrade needs no orphan left
            cur.execute("DELETE FROM sequence_runs WHERE id = %s", (_ORPHAN_RUN_ID,))
        _alembic("upgrade", "head")
