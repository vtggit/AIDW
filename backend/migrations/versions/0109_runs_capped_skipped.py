"""Add ``capped`` and ``rows_skipped_no_key`` columns to runs.

``capped``: the run's read was cut by the per-run row cap
(``INGEST_MAX_ROWS_PER_RUN``) with more rows of the set still unread — the run
succeeded but did not reach the end of the set. ``rows_skipped_no_key``: how
many rows the run read that carried no complete business key and were
therefore not stored; NULL for a run that never finished executing (the
failure path leaves both columns at their defaults). Existing runs read
false and NULL.

Revision ID: 0109_runs_capped_skipped
Revises: 0108_suppr_dataset_restrict
"""

from alembic import op

revision = "0109_runs_capped_skipped"
down_revision = "0108_suppr_dataset_restrict"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "ALTER TABLE runs ADD COLUMN IF NOT EXISTS capped BOOLEAN NOT NULL DEFAULT FALSE"
    )
    op.execute("ALTER TABLE runs ADD COLUMN IF NOT EXISTS rows_skipped_no_key INTEGER")


def downgrade() -> None:
    op.execute("ALTER TABLE runs DROP COLUMN IF EXISTS capped")
    op.execute("ALTER TABLE runs DROP COLUMN IF EXISTS rows_skipped_no_key")
