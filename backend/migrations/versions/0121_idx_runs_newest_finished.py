"""Index on runs for the newest finished run of each pipeline.

The dataset overview attaches the newest finished run per dataset, ordered
by ``finished_at`` descending, nulls last, and then ``id`` descending. The
index covers that order for finished runs only, so the lookup can find each
pipeline's newest finished run without scanning its whole history.

Revision ID: 0121_idx_runs_newest_finished
Revises: 0120_idx_sequence_runs_newest
"""

from alembic import op

revision = "0121_idx_runs_newest_finished"
down_revision = "0120_idx_sequence_runs_newest"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        'CREATE INDEX IF NOT EXISTS "idx_runs_newest_finished" '
        'ON "runs" ("pipeline_id", "finished_at" DESC NULLS LAST, "id" DESC) '
        "WHERE \"status\" IN ('succeeded', 'failed')"
    )


def downgrade() -> None:
    op.execute('DROP INDEX IF EXISTS "idx_runs_newest_finished"')
