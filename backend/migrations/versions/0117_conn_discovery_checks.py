"""CHECK constraints for the state of connection tests and discovery runs.

The status column of connection_tests and the status and trigger columns of
discovery_runs are plain text, but only a fixed set of values is ever
meaningful: the connection test runner writes ok, auth_failed or unreachable,
and the discovery service writes running, succeeded or failed with a manual
or scheduled trigger, the same vocabulary runs.trigger and
retention_runs.trigger already use. The checks move the rule into the
database so a stray value can no longer sit in a state column.

A database that already holds a value outside a set fails this migration
until the rows are fixed by hand. Before adding the checks the migration
counts, for each column, the non-null rows outside its set and, when any
count is above zero, stops with an error naming each such column and its
count. It deletes nothing.

Revision ID: 0117_conn_discovery_checks
Revises: 0116_sequence_status_checks
"""

import sqlalchemy as sa
from alembic import op

revision = "0117_conn_discovery_checks"
down_revision = "0116_sequence_status_checks"
branch_labels = None
depends_on = None

# (constraint name, table, column, allowed values); NULL stays allowed.
_CHECKS = (
    (
        "connection_tests_status_check",
        "connection_tests",
        "status",
        ("ok", "auth_failed", "unreachable"),
    ),
    (
        "discovery_runs_status_check",
        "discovery_runs",
        "status",
        ("running", "succeeded", "failed"),
    ),
    (
        "discovery_runs_trigger_check",
        "discovery_runs",
        "trigger",
        ("manual", "scheduled"),
    ),
)


def upgrade() -> None:
    _refuse_out_of_set_values()
    for name, table, column, allowed in _CHECKS:
        values = ", ".join(f"'{value}'" for value in allowed)
        op.execute(
            f"ALTER TABLE {table} ADD CONSTRAINT {name} "
            f"CHECK ({column} IN ({values}))"
        )


def _refuse_out_of_set_values() -> None:
    """Stop, naming the offending columns, when rows hold values the checks would refuse."""
    offenders = []
    for _name, table, column, allowed in _CHECKS:
        values = ", ".join(f"'{value}'" for value in allowed)
        count = (
            op.get_bind()
            .execute(
                sa.text(
                    f"SELECT COUNT(*) AS n FROM {table} "
                    f"WHERE {column} IS NOT NULL AND {column} NOT IN ({values})"
                )
            )
            .fetchone()[0]
        )
        if count > 0:
            offenders.append(
                f"{table}.{column}: {count} row(s) outside " + ", ".join(allowed)
            )
    if offenders:
        raise RuntimeError(
            "connection and discovery run state holds values outside the "
            f"allowed sets, so the check constraints cannot be added "
            f"({'; '.join(offenders)}). Fix the rows by hand, then re-run "
            "this migration."
        )


def downgrade() -> None:
    for name, table, _column, _allowed in _CHECKS:
        op.execute(f"ALTER TABLE {table} DROP CONSTRAINT IF EXISTS {name}")
