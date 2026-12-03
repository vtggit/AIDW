"""Make a dataset's name unique within its source.

Discovery upserts datasets by (source_id, name) and the API checks the
same pair before inserting, so the database must hold the uniqueness the
application only enforces by check-then-insert: two requests racing past
the check would otherwise leave two datasets for one source object.

A database that already holds duplicates fails this migration until they
are removed by hand. Before creating the index the migration looks for
duplicate (source_id, name) groups and, when it finds any, stops with an
error naming them. It deletes nothing itself: each duplicate may carry
its own pipelines, ingested records and erasure records, and deleting a
dataset deletes its records, fields, profiles and PII flags with it
(0110), so which row to keep is the operator's decision. A row with a
NULL source never collides.

Revision ID: 0111_datasets_source_name_uq
Revises: 0110_dataset_delete_cascade
"""

import sqlalchemy as sa
from alembic import op

revision = "0111_datasets_source_name_uq"
down_revision = "0110_dataset_delete_cascade"
branch_labels = None
depends_on = None

_SHOWN_GROUPS = 20


def upgrade() -> None:
    _refuse_duplicate_dataset_names()
    op.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_datasets_source_id_name "
        "ON datasets (source_id, name)"
    )


def _refuse_duplicate_dataset_names() -> None:
    """Stop, naming the groups, when two datasets of one source share a name."""
    rows = (
        op.get_bind()
        .execute(
            sa.text(
                "SELECT source_id, name, COUNT(*) AS n FROM datasets "
                "WHERE source_id IS NOT NULL "
                "GROUP BY source_id, name HAVING COUNT(*) > 1 "
                "ORDER BY source_id, name LIMIT :shown"
            ),
            {"shown": _SHOWN_GROUPS},
        )
        .fetchall()
    )
    if rows:
        groups = "; ".join(
            f"source {r.source_id}, name {r.name!r}: {r.n} rows" for r in rows
        )
        raise RuntimeError(
            "datasets holds duplicate (source_id, name) groups, so the unique index "
            f"cannot be created ({groups}). Keep one dataset of each group, delete the "
            "others by hand, then re-run this migration."
        )


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS uq_datasets_source_id_name")
