"""Index on sequence_runs for the newest run of each sequence.

The load-sequence reads attach the newest run per sequence, ordered by
``created_at`` descending and then ``id`` descending. The index covers
that order so the lateral lookup can find each sequence's newest run
without scanning its whole history.

Revision ID: 0120_idx_sequence_runs_newest
Revises: 0119_sequence_run_reasons
"""

from alembic import op

revision = "0120_idx_sequence_runs_newest"
down_revision = "0119_sequence_run_reasons"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        'CREATE INDEX IF NOT EXISTS "idx_sequence_runs_newest" '
        'ON "sequence_runs" ("sequence_id", "created_at" DESC, "id" DESC)'
    )


def downgrade() -> None:
    op.execute('DROP INDEX IF EXISTS "idx_sequence_runs_newest"')
