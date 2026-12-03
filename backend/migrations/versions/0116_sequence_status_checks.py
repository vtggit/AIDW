"""CHECK constraints for the state of sequence runs and run steps.

The status and trigger columns of sequence_runs and sequence_run_steps are
plain text, but only a fixed set of values is ever meaningful: the sequence
execution service and the scheduler write them, and the reaper, the claim
query and the status filter compare against that set. The checks move the
rule into the database so a stray value can no longer sit in a state column.

A database that already holds a value outside a set fails this migration
until the rows are fixed by hand. Before adding the checks the migration
counts, for each column, the non-null rows outside its set and, when any
count is above zero, stops with an error naming each such column and its
count. It deletes nothing.

Revision ID: 0116_sequence_status_checks
Revises: 0115_test_erasure_timestamptz
"""

import sqlalchemy as sa
from alembic import op

revision = "0116_sequence_status_checks"
down_revision = "0115_test_erasure_timestamptz"
branch_labels = None
depends_on = None

# (constraint name, table, column, allowed values); NULL stays allowed.
_CHECKS = (
    (
        "sequence_runs_status_check",
        "sequence_runs",
        "status",
        ("pending", "running", "completed", "failed"),
    ),
    (
        "sequence_runs_triggered_by_check",
        "sequence_runs",
        "triggered_by",
        ("schedule", "manual"),
    ),
    (
        "sequence_run_steps_status_check",
        "sequence_run_steps",
        "status",
        ("pending", "running", "success", "failed", "skipped"),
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
            "sequence run state holds values outside the allowed sets, so the "
            f"check constraints cannot be added ({'; '.join(offenders)}). Fix the "
            "rows by hand, then re-run this migration."
        )


def downgrade() -> None:
    for name, table, _column, _allowed in _CHECKS:
        op.execute(f"ALTER TABLE {table} DROP CONSTRAINT IF EXISTS {name}")
