"""Make deletion of a dataset that holds erasure records a hard error.

A suppression entry's key_hash folds in the dataset's id, so an entry
only proves erasure within that dataset. Letting the dataset be deleted
out from under its entries (the old ON DELETE SET NULL) would let the
erased subjects be ingested again; ON DELETE RESTRICT refuses instead.

Revision ID: 0108_suppr_dataset_restrict
Revises: 0107_feed_cred_pii_reader
"""

from alembic import op

revision = "0108_suppr_dataset_restrict"
down_revision = "0107_feed_cred_pii_reader"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "ALTER TABLE suppression_entries "
        "DROP CONSTRAINT IF EXISTS suppression_entries_dataset_id_fkey"
    )
    op.execute(
        "ALTER TABLE suppression_entries "
        "ADD CONSTRAINT suppression_entries_dataset_id_fkey "
        "FOREIGN KEY (dataset_id) REFERENCES datasets(id) ON DELETE RESTRICT"
    )


def downgrade() -> None:
    op.execute(
        "ALTER TABLE suppression_entries "
        "DROP CONSTRAINT IF EXISTS suppression_entries_dataset_id_fkey"
    )
    op.execute(
        "ALTER TABLE suppression_entries "
        "ADD CONSTRAINT suppression_entries_dataset_id_fkey "
        "FOREIGN KEY (dataset_id) REFERENCES datasets(id) ON DELETE SET NULL"
    )
