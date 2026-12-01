"""Admit ingested_payloads to the retention policy table_class check.

Revision ID: 0106_retention_payloads
Revises: 0105_add_feed_cred_last_used
"""

from alembic import op

revision = "0106_retention_payloads"
down_revision = "0105_add_feed_cred_last_used"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        'ALTER TABLE "retention_policies" DROP CONSTRAINT IF EXISTS "chk_retention_policies_table_class"'
    )
    op.execute(
        'ALTER TABLE "retention_policies" ADD CONSTRAINT "chk_retention_policies_table_class" '
        "CHECK (table_class IN ('connection_tests', 'runs', 'discovery_runs', "
        "'ingested_records', 'ingested_payloads', 'field_profiles'))"
    )


def downgrade() -> None:
    op.execute(
        'ALTER TABLE "retention_policies" DROP CONSTRAINT IF EXISTS "chk_retention_policies_table_class"'
    )
    op.execute(
        'ALTER TABLE "retention_policies" ADD CONSTRAINT "chk_retention_policies_table_class" '
        "CHECK (table_class IN ('connection_tests', 'runs', 'discovery_runs', "
        "'ingested_records', 'field_profiles')) NOT VALID"
    )
