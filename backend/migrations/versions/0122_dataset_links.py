"""Add dataset_links table.

Dataset links record, for a dataset, the single-row navigation properties
its source declares and the key fields they name in the linked dataset.
A link is identified by its dataset and name; ``first_seen_run_id`` and
``last_seen_run_id`` carry the discovery lineage, nullable so links kept
when a run is deleted stay visible by their other columns.

Deploy order: run this expand migration before deploying code that
depends on the table. Rollback order: roll back that code before
downgrading this migration. The migration only adds a new table, so
existing code keeps working with it in place.

Revision ID: 0122_dataset_links
Revises: 0121_idx_runs_newest_finished
"""

from alembic import op

revision = "0122_dataset_links"
down_revision = "0121_idx_runs_newest_finished"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE IF NOT EXISTS dataset_links (
            id VARCHAR(64) PRIMARY KEY,
            name VARCHAR(255) NOT NULL,
            dataset_id VARCHAR(64) NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
            linked_dataset_id VARCHAR(64) NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
            fields TEXT[] NOT NULL,
            linked_fields TEXT[] NOT NULL,
            first_seen_run_id VARCHAR(64) REFERENCES discovery_runs(id) ON DELETE SET NULL,
            last_seen_run_id VARCHAR(64) REFERENCES discovery_runs(id) ON DELETE SET NULL,
            created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
            CONSTRAINT chk_dataset_links_fields CHECK (
                cardinality(fields) > 0
                AND cardinality(linked_fields) > 0
                AND cardinality(fields) = cardinality(linked_fields)
            ),
            CONSTRAINT uq_dataset_links_dataset_id_name UNIQUE (dataset_id, name)
        );
    """)
    op.execute(
        'CREATE INDEX IF NOT EXISTS "idx_dataset_links_linked_dataset_id" '
        'ON "dataset_links" ("linked_dataset_id")'
    )


def downgrade() -> None:
    op.execute('DROP INDEX IF EXISTS "idx_dataset_links_linked_dataset_id"')
    op.execute("DROP TABLE IF EXISTS dataset_links")
