"""Cascade a dataset's derived rows when the dataset is deleted.

The discovered fields, field profiles, PII flags and op-log rows of a
dataset derive from that dataset: once it is gone they are orphaned
dangling rows, and the old ON DELETE SET NULL kept them that way.
ON DELETE CASCADE removes them with it. The one child relationship
that must still block a deletion — the erasure records of
suppression_entries (ON DELETE RESTRICT) — is left untouched, so a
dataset that holds them still refuses to delete.

Revision ID: 0110_dataset_delete_cascade
Revises: 0109_runs_capped_skipped
"""

from alembic import op

revision = "0110_dataset_delete_cascade"
down_revision = "0109_runs_capped_skipped"
branch_labels = None
depends_on = None

# (table, constraint name, source column, referenced table)
_DERIVED_FKS = (
    ("ingested_records", "ingested_records_dataset_id_fkey", "dataset_id", "datasets"),
    (
        "discovered_fields",
        "discovered_fields_dataset_id_fkey",
        "dataset_id",
        "datasets",
    ),
    (
        "field_profiles",
        "field_profiles_discovered_field_id_fkey",
        "discovered_field_id",
        "discovered_fields",
    ),
    ("pii_flags", "pii_flags_dataset_id_fkey", "dataset_id", "datasets"),
)


def _set_on_delete(rule: str) -> None:
    """Recreate each derived foreign key with the given ON DELETE rule."""
    for table, constraint, column, target in _DERIVED_FKS:
        op.execute(f"ALTER TABLE {table} DROP CONSTRAINT IF EXISTS {constraint}")
        op.execute(
            f"ALTER TABLE {table} ADD CONSTRAINT {constraint} "
            f"FOREIGN KEY ({column}) REFERENCES {target}(id) ON DELETE {rule}"
        )


def upgrade() -> None:
    _set_on_delete("CASCADE")


def downgrade() -> None:
    _set_on_delete("SET NULL")
