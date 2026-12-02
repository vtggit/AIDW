"""Add a pii_reader flag to feed_credentials.

The column is added in two steps: it first arrives NOT NULL DEFAULT TRUE so
every existing credential is backfilled with true and keeps its reader
access, then the default is switched to FALSE so credentials created
afterwards start without it.

Revision ID: 0107_feed_cred_pii_reader
Revises: 0106_retention_payloads
"""

from alembic import op

revision = "0107_feed_cred_pii_reader"
down_revision = "0106_retention_payloads"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "ALTER TABLE feed_credentials ADD COLUMN IF NOT EXISTS "
        "pii_reader BOOLEAN NOT NULL DEFAULT TRUE"
    )
    op.execute("ALTER TABLE feed_credentials ALTER COLUMN pii_reader SET DEFAULT FALSE")


def downgrade() -> None:
    op.execute("ALTER TABLE feed_credentials DROP COLUMN IF EXISTS pii_reader")
