"""Proving test for issue #929 — check constraints on connection and
discovery run state.

Proves every acceptance criterion against the test database:

* the checks: ``pg_constraint`` holds the three constraints, and each
  definition names every allowed value;
* the API: ``POST /api/connection-tests`` answers 422 naming the constraint
  for a status outside its set, and 201 for an allowed status;
* the repository: creating a discovery run through
  ``DiscoveryRunPostgresRepository`` with a status or a trigger outside its
  set raises ``psycopg2.errors.CheckViolation``;
* the refusal: downgraded to the parent revision by name, a connection test
  with a status outside the set stops ``alembic upgrade head``, its stderr
  naming the column and its count, and the row stays; once the test deletes
  it, the upgrade finishes.
"""

import re
import subprocess

import psycopg2.errors
import pytest

from app.db.connection import get_cursor
from app.repositories.discovery_runs_postgres_repository import (
    DiscoveryRunPostgresRepository,
)
from tests.test_issue885_freeform import _alembic

_PARENT_REVISION = "0116_sequence_status_checks"
_BAD_CT_ID = "issue929-bad-ct"

# (constraint name, allowed values); each definition must name them all.
_CHECKS = (
    (
        "connection_tests_status_check",
        ("ok", "auth_failed", "unreachable"),
    ),
    (
        "discovery_runs_status_check",
        ("running", "succeeded", "failed"),
    ),
    (
        "discovery_runs_trigger_check",
        ("manual", "scheduled"),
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


def _insert_connection_test(ct_id: str, status: str) -> None:
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO connection_tests (id, name, status, created_at, updated_at) "
            "VALUES (%s, %s, %s, NOW(), NOW())",
            (ct_id, "issue929 bad status", status),
        )


def _connection_test_exists(ct_id: str) -> bool:
    with get_cursor() as cur:
        cur.execute("SELECT 1 FROM connection_tests WHERE id = %s", (ct_id,))
        return cur.fetchone() is not None


def _delete_connection_test(ct_id: str) -> None:
    with get_cursor() as cur:
        cur.execute("DELETE FROM connection_tests WHERE id = %s", (ct_id,))


def test_issue929_freeform(client, admin_headers):
    created_ct_ids: list[str] = []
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
            "/api/connection-tests",
            json={"name": "bad-status", "status": "v1"},
            headers=admin_headers,
        )
        assert refused.status_code == 422, refused.text
        assert "connection_tests_status_check" in refused.json()["detail"]
        ok = client.post(
            "/api/connection-tests",
            json={"name": "issue929 ok", "status": "ok"},
            headers=admin_headers,
        )
        assert ok.status_code == 201, ok.text
        ct_id = ok.json()["id"]
        created_ct_ids.append(ct_id)

        # The repository.
        run_repo = DiscoveryRunPostgresRepository()
        with pytest.raises(psycopg2.errors.CheckViolation):
            run_repo.create({"name": "bad-status", "status": "done"})
        with pytest.raises(psycopg2.errors.CheckViolation):
            run_repo.create({"name": "bad-trigger", "trigger": "cron"})

        # The refusal: at the parent revision the bad row is accepted, and
        # the upgrade then stops naming the column and its count; once the
        # row is gone the upgrade finishes.
        _alembic("downgrade", _PARENT_REVISION)
        try:
            _insert_connection_test(_BAD_CT_ID, "v1")
            created_ct_ids.append(_BAD_CT_ID)
            with pytest.raises(subprocess.CalledProcessError) as refused_upgrade:
                _alembic("upgrade", "head")
            assert (
                "connection_tests.status: 1 row(s)" in refused_upgrade.value.stderr
            ), refused_upgrade.value.stderr
            assert _connection_test_exists(_BAD_CT_ID)
        finally:
            _delete_connection_test(_BAD_CT_ID)
            _alembic("upgrade", "head")
    finally:
        with get_cursor() as cur:
            cur.execute(
                "DELETE FROM connection_tests WHERE id = ANY(%s)",
                (created_ct_ids,),
            )
