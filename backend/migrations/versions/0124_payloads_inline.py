"""Store ingested payloads inline in their rows.

One rewrite of ``ingested_payloads`` gives the four short columns
``id``, ``name``, ``dataset_id`` and ``business_key`` ``SET STORAGE
PLAIN`` and ``payload`` ``TYPE jsonb USING payload || '{}'::jsonb`` with
``SET STORAGE MAIN``, and, where the server lists ``lz4`` among the
``enumvals`` of ``default_toast_compression`` in ``pg_settings``,
``SET COMPRESSION lz4``.  The type change writes every row again, so a
payload that fits in its row stays in it, compressed, and the short
columns stay with it: otherwise PostgreSQL makes room for a payload by
moving those columns out of the row, and every read by dataset gets
slower than it is today.

Tiles and loads wait while the table is written again — a few seconds
for a hundred thousand rows.

Revision ID: 0124_payloads_inline
Revises: 0123_item_field_link
"""

import sqlalchemy as sa
from alembic import op

revision = "0124_payloads_inline"
down_revision = "0123_item_field_link"
branch_labels = None
depends_on = None


def _has_lz4() -> bool:
    """Whether the server lists ``lz4`` among its toast compressions."""
    row = (
        op.get_bind()
        .execute(
            sa.text(
                "SELECT enumvals FROM pg_settings "
                "WHERE name = 'default_toast_compression'"
            )
        )
        .first()
    )
    return bool(row and row[0] and "lz4" in row[0])


def upgrade() -> None:
    actions = [
        "ALTER COLUMN id SET STORAGE PLAIN",
        "ALTER COLUMN name SET STORAGE PLAIN",
        "ALTER COLUMN dataset_id SET STORAGE PLAIN",
        "ALTER COLUMN business_key SET STORAGE PLAIN",
        "ALTER COLUMN payload TYPE jsonb USING payload || '{}'::jsonb",
        "ALTER COLUMN payload SET STORAGE MAIN",
    ]
    if _has_lz4():
        actions.append("ALTER COLUMN payload SET COMPRESSION lz4")
    op.execute("ALTER TABLE ingested_payloads " + ", ".join(actions))


def downgrade() -> None:
    op.execute(
        "ALTER TABLE ingested_payloads "
        "ALTER COLUMN payload TYPE jsonb USING payload || '{}'::jsonb, "
        "ALTER COLUMN id SET STORAGE EXTENDED, "
        "ALTER COLUMN name SET STORAGE EXTENDED, "
        "ALTER COLUMN dataset_id SET STORAGE EXTENDED, "
        "ALTER COLUMN business_key SET STORAGE EXTENDED, "
        "ALTER COLUMN payload SET STORAGE EXTENDED, "
        "ALTER COLUMN payload SET COMPRESSION pglz"
    )
