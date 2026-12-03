"""Connection-test and erasure times as real timestamptz.

The time columns of connection tests and deletion requests held
ISO-8601 text, so the database could compare them only as strings and an
empty string could sit in a time column. The conversion turns each column
into a timestamp with time zone: an empty string — the "no time" value —
becomes NULL, and both text spellings of a moment convert to that same
instant. The downgrade writes the times back in the text form the API
used to return, in UTC with a +00:00 offset.

Revision ID: 0115_test_erasure_timestamptz
Revises: 0114_seq_run_timestamptz
"""

from alembic import op

revision = "0115_test_erasure_timestamptz"
down_revision = "0114_seq_run_timestamptz"
branch_labels = None
depends_on = None

# (table, column, varchar length of the column before the conversion)
_COLUMNS = (
    ("connection_tests", "tested_at", 32),
    ("deletion_requests", "verified_at", 255),
    ("deletion_requests", "completed_at", 255),
)

# The text form the downgrade writes back: UTC, T-separated, six digits
# of fraction, +00:00.
_TEXT_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.US'


def upgrade() -> None:
    for table, column, _length in _COLUMNS:
        op.execute(
            f"ALTER TABLE {table} ALTER COLUMN {column} "
            f"TYPE TIMESTAMPTZ USING NULLIF({column}, '')::timestamptz"
        )


def downgrade() -> None:
    # NULL stays NULL: to_char of NULL is NULL, and NULL || text is NULL.
    for table, column, length in _COLUMNS:
        op.execute(
            f"ALTER TABLE {table} ALTER COLUMN {column} TYPE VARCHAR({length}) "
            f"USING to_char({column} AT TIME ZONE 'UTC', '{_TEXT_FORMAT}') "
            f"|| '+00:00'"
        )
