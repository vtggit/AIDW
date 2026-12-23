"""Error detail for failed sequence runs and their steps.

A failed sequence run keeps the reason it failed in ``error_detail``, and
each of its steps keeps the reason it failed or was skipped for. The
columns are nullable with no default, so runs and steps recorded before
they exist have no reason.

Revision ID: 0119_sequence_run_reasons
Revises: 0118_discovery_run_error_detail
"""

from alembic import op

revision = "0119_sequence_run_reasons"
down_revision = "0118_discovery_run_error_detail"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        'ALTER TABLE "sequence_runs" ADD COLUMN IF NOT EXISTS "error_detail" VARCHAR(1024)'
    )
    op.execute(
        'ALTER TABLE "sequence_run_steps" ADD COLUMN IF NOT EXISTS "error_detail" VARCHAR(1024)'
    )


def downgrade() -> None:
    op.execute('ALTER TABLE "sequence_runs" DROP COLUMN IF EXISTS "error_detail"')
    op.execute('ALTER TABLE "sequence_run_steps" DROP COLUMN IF EXISTS "error_detail"')
