"""Add link_id to dashboard_item_fields.

A tile field may point at a dataset link, so its values are read from the
dataset that link leads to instead of the tile's own dataset. The column is
nullable: a field with no link belongs to the tile's own dataset. Deleting
a link a field still uses is refused, because without its link the field
would look like one of the tile's own dataset.

Revision ID: 0123_item_field_link
Revises: 0122_dataset_links
"""

from alembic import op

revision = "0123_item_field_link"
down_revision = "0122_dataset_links"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        'ALTER TABLE "dashboard_item_fields" ADD COLUMN IF NOT EXISTS '
        '"link_id" VARCHAR(64) REFERENCES "dataset_links"("id") ON DELETE RESTRICT'
    )
    op.execute(
        'CREATE INDEX IF NOT EXISTS "idx_dashboard_item_fields_link_id" '
        'ON "dashboard_item_fields" ("link_id")'
    )


def downgrade() -> None:
    op.execute('DROP INDEX IF EXISTS "idx_dashboard_item_fields_link_id"')
    op.execute('ALTER TABLE "dashboard_item_fields" DROP COLUMN IF EXISTS "link_id"')
