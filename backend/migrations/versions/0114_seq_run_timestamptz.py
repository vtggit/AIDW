"""Sequence run times as real timestamptz.

The four time columns of the load-sequence graph held ISO-8601 text, so
the database could compare them only as strings and an empty string sat
in a time column. The conversion turns each column into a timestamp with
time zone: an empty string — the "no time" value — becomes NULL, and both
text spellings of a moment convert to that same instant. The downgrade
writes the times back in the text form the API used to return, in UTC
with a +00:00 offset.

Revision ID: 0114_seq_run_timestamptz
Revises: 0113_sequence_fks
"""

from alembic import op

revision = "0114_seq_run_timestamptz"
down_revision = "0113_sequence_fks"
branch_labels = None
depends_on = None

# (table, column) — the four time columns converted both ways
_COLUMNS = (
    ("sequence_runs", "started_at"),
    ("sequence_runs", "finished_at"),
    ("sequence_run_steps", "started_at"),
    ("sequence_run_steps", "finished_at"),
)

# The text form the downgrade writes back: UTC, T-separated, six digits
# of fraction, +00:00.
_TEXT_FORMAT = 'YYYY-MM-DD"T"HH24:MI:SS.US'


def upgrade() -> None:
    for table, column in _COLUMNS:
        op.execute(
            f"ALTER TABLE {table} ALTER COLUMN {column} "
            f"TYPE TIMESTAMPTZ USING NULLIF({column}, '')::timestamptz"
        )


def downgrade() -> None:
    # NULL stays NULL: to_char of NULL is NULL, and NULL || text is NULL.
    for table, column in _COLUMNS:
        op.execute(
            f"ALTER TABLE {table} ALTER COLUMN {column} TYPE VARCHAR(255) "
            f"USING to_char({column} AT TIME ZONE 'UTC', '{_TEXT_FORMAT}') "
            f"|| '+00:00'"
        )
