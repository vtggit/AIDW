"""Error detail for failed discovery runs.

A failed run keeps the reason it failed in ``error_detail`` so the run
history can say why without the server log. The column is nullable with
no default, so runs recorded before it exists have no reason.

Revision ID: 0118_discovery_run_error_detail
Revises: 0117_conn_discovery_checks
"""

from alembic import op

revision = "0118_discovery_run_error_detail"
down_revision = "0117_conn_discovery_checks"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        'ALTER TABLE "discovery_runs" ADD COLUMN IF NOT EXISTS "error_detail" VARCHAR(1024)'
    )


def downgrade() -> None:
    op.execute('ALTER TABLE "discovery_runs" DROP COLUMN IF EXISTS "error_detail"')
