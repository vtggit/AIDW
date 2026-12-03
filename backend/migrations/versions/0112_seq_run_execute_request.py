"""Add execute_requested_at to sequence_runs and widen the stranded index.

Worker-executed sequence runs are requested from the API by stamping this
column instead of executing in the API process; the worker's claim path and
the stranded-run reaper select on it, so the partial index on updated_at is
recreated under the same name with the widened predicate.

Revision ID: 0112_seq_run_execute_request
Revises: 0111_datasets_source_name_uq
"""

from alembic import op

revision = "0112_seq_run_execute_request"
down_revision = "0111_datasets_source_name_uq"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        'ALTER TABLE "sequence_runs" '
        'ADD COLUMN IF NOT EXISTS "execute_requested_at" TIMESTAMPTZ'
    )
    op.execute('DROP INDEX IF EXISTS "idx_sequence_runs_stranded_scheduled"')
    op.execute(
        'CREATE INDEX "idx_sequence_runs_stranded_scheduled" '
        'ON "sequence_runs" ("updated_at") '
        "WHERE (triggered_by = 'schedule' OR execute_requested_at IS NOT NULL) "
        "AND COALESCE(status, 'pending') = 'pending' "
        "AND started_at IS NOT NULL"
    )


def downgrade() -> None:
    op.execute('DROP INDEX IF EXISTS "idx_sequence_runs_stranded_scheduled"')
    op.execute(
        'CREATE INDEX "idx_sequence_runs_stranded_scheduled" '
        'ON "sequence_runs" ("updated_at") '
        "WHERE triggered_by = 'schedule' AND COALESCE(status, 'pending') = 'pending' "
        "AND started_at IS NOT NULL"
    )
    op.execute(
        'ALTER TABLE "sequence_runs" DROP COLUMN IF EXISTS "execute_requested_at"'
    )
