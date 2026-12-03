"""Make a dataset's name unique within its source.

Discovery upserts datasets by (source_id, name) and the API checks the
same pair before inserting, so the database must hold the uniqueness the
application only enforces by check-then-insert: two requests racing past
the check would otherwise leave two datasets for one source object.
Before the index is created, existing duplicate (source_id, name) rows
are resolved: every row but the oldest of each group is deleted (a row
with a NULL source never collides, so only sourced rows are deduped).
A database already holding duplicates that survive that pass — a
duplicate dataset whose deletion the erasure-record FK blocks — fails
this migration until they are removed by hand.

Revision ID: 0111_datasets_source_name_uq
Revises: 0110_dataset_delete_cascade
"""

import psycopg2.errors
from alembic import op
from sqlalchemy.exc import IntegrityError

revision = "0111_datasets_source_name_uq"
down_revision = "0110_dataset_delete_cascade"
branch_labels = None
depends_on = None


def upgrade() -> None:
    _remove_duplicate_dataset_names()
    op.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_datasets_source_id_name "
        "ON datasets (source_id, name)"
    )


def _remove_duplicate_dataset_names() -> None:
    """Delete every (source_id, name) duplicate but the oldest row of its group."""
    sql = (
        "DELETE FROM datasets AS duplicate USING ("
        "SELECT id, "
        "       ROW_NUMBER() OVER ("
        "           PARTITION BY source_id, name "
        "           ORDER BY created_at, id"
        "       ) AS row_number "
        "FROM datasets "
        "WHERE source_id IS NOT NULL"
        ") AS ranked "
        "WHERE duplicate.id = ranked.id AND ranked.row_number > 1"
    )
    try:
        op.execute(sql)
    except (psycopg2.errors.ForeignKeyViolation, IntegrityError) as error:
        # op.execute surfaces the driver error wrapped in IntegrityError
        # (the driver error is error.orig); a bare driver error means the
        # migration ran outside the SQLAlchemy connection.
        driver_error = error.orig if isinstance(error, IntegrityError) else error
        if not isinstance(driver_error, psycopg2.errors.ForeignKeyViolation):
            raise
        raise ValueError(
            "duplicate (source_id, name) datasets could not be deleted: a duplicate "
            "dataset still holds erasure records. Remove the duplicates or their "
            "suppression_entries by hand, then re-run this migration."
        ) from None


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS uq_datasets_source_id_name")
