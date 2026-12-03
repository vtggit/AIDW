"""Foreign keys for the load-sequence graph.

A sequence run points at the load sequence it ran, and the step and
run-step rows point at the step and run they recorded. The references
were checked nowhere, so deleting a parent left orphan rows behind;
the keys enforce the graph in the database: a run follows its sequence
(CASCADE), a run step follows its run (CASCADE) and loses its step when
the step is deleted (SET NULL), a step follows its sequence (CASCADE),
and a pipeline a step still uses refuses to delete (RESTRICT).

A database that already holds orphan rows fails this migration until
they are repaired by hand: before the keys are created the migration
counts, for each link, the rows whose value has no parent row and, when
any count is above zero, stops with an error naming each such link and
its count. It deletes nothing itself.

Revision ID: 0113_sequence_fks
Revises: 0112_seq_run_execute_request
"""

import sqlalchemy as sa
from alembic import op

revision = "0113_sequence_fks"
down_revision = "0112_seq_run_execute_request"
branch_labels = None
depends_on = None

# (child table, child column, parent table) — the five links the keys enforce
_ORPHAN_LINKS = (
    ("sequence_runs", "sequence_id", "load_sequences"),
    ("sequence_run_steps", "run_id", "sequence_runs"),
    ("sequence_run_steps", "step_id", "sequence_steps"),
    ("sequence_steps", "sequence_id", "load_sequences"),
    ("sequence_steps", "pipeline_id", "pipelines"),
)

# (table, constraint name, column, parent table, ON DELETE rule)
_FKS = (
    (
        "sequence_runs",
        "sequence_runs_sequence_id_fkey",
        "sequence_id",
        "load_sequences",
        "CASCADE",
    ),
    (
        "sequence_run_steps",
        "sequence_run_steps_run_id_fkey",
        "run_id",
        "sequence_runs",
        "CASCADE",
    ),
    (
        "sequence_run_steps",
        "sequence_run_steps_step_id_fkey",
        "step_id",
        "sequence_steps",
        "SET NULL",
    ),
    (
        "sequence_steps",
        "sequence_steps_sequence_id_fkey",
        "sequence_id",
        "load_sequences",
        "CASCADE",
    ),
    (
        "sequence_steps",
        "sequence_steps_pipeline_id_fkey",
        "pipeline_id",
        "pipelines",
        "RESTRICT",
    ),
)


def upgrade() -> None:
    _refuse_orphan_rows()
    # Both link columns accept NULL — a run may have no sequence and a
    # run step loses its step on delete — so any NOT NULL goes before
    # the keys (a no-op when a column is already nullable).
    op.execute("ALTER TABLE sequence_runs ALTER COLUMN sequence_id DROP NOT NULL")
    op.execute("ALTER TABLE sequence_run_steps ALTER COLUMN step_id DROP NOT NULL")
    for table, constraint, column, parent, rule in _FKS:
        op.execute(
            f"ALTER TABLE {table} ADD CONSTRAINT {constraint} "
            f"FOREIGN KEY ({column}) REFERENCES {parent}(id) ON DELETE {rule}"
        )


def _refuse_orphan_rows() -> None:
    """Stop, naming the links, when a link's value points at no parent row."""
    bind = op.get_bind()
    orphans = []
    for table, column, parent in _ORPHAN_LINKS:
        row = bind.execute(
            sa.text(
                f"SELECT COUNT(*) AS n FROM {table} child "
                f"LEFT JOIN {parent} parent ON parent.id = child.{column} "
                f"WHERE child.{column} IS NOT NULL AND parent.id IS NULL"
            )
        ).fetchone()
        if row[0] > 0:
            orphans.append(f"{table}.{column}: {row[0]} row(s) with no {parent} row")
    if orphans:
        raise RuntimeError(
            "the load-sequence graph holds rows with no parent, so the "
            f"foreign keys cannot be created ({'; '.join(orphans)}). "
            "Repair the rows by hand, then re-run this migration."
        )


def downgrade() -> None:
    for table, constraint, _column, _parent, _rule in _FKS:
        op.execute(f"ALTER TABLE {table} DROP CONSTRAINT IF EXISTS {constraint}")
