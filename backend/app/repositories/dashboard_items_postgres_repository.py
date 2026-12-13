"""PostgreSQL repository for dashboard_items."""

from datetime import datetime, timezone
from uuid import uuid4

from app.db.connection import get_cursor

_COLUMNS = (
    "name",
    "dashboard_id",
    "source_suggestion_id",
    "title",
    "item_type",
    "aggregation",
    "position",
)


def _generate_id() -> str:
    return str(uuid4())


def _row_to_dict(row) -> dict:
    d = dict(row)
    for key in ("created_at", "updated_at"):
        if d.get(key) and isinstance(d[key], datetime):
            d[key] = d[key].isoformat()
    return d


def _release_source_suggestion(
    cur, source_suggestion_id: str | None, now: datetime
) -> None:
    """Return the suggestion an item was made from to the inbox, on an open cursor.

    Only an ``accepted`` suggestion comes back, and the write is guarded by that same
    status, so a decision taken elsewhere while the item was being deleted — a
    dismissal especially — is never overwritten; any other status is a standing user
    decision and is left alone. A released suggestion is ``suggested`` — ready to be
    accepted again — unless its source has since lost what the suggestion needs, namely
    its dataset or one of the discovered fields behind its ``suggestion_fields`` rows;
    then it goes ``stale`` and stays out of the inbox until discovery finds that schema
    back.
    """
    if source_suggestion_id is None:
        return
    cur.execute(
        "SELECT status, dataset_id FROM suggestions WHERE id = %s",
        (source_suggestion_id,),
    )
    suggestion = cur.fetchone()
    if suggestion is None or suggestion["status"] != "accepted":
        return

    cur.execute(
        "SELECT 1 AS found FROM datasets WHERE id = %s", (suggestion["dataset_id"],)
    )
    dataset_gone = cur.fetchone() is None
    cur.execute(
        "SELECT 1 AS found FROM suggestion_fields "
        "WHERE suggestion_id = %s AND discovered_field_id IS NULL",
        (source_suggestion_id,),
    )
    field_lost = cur.fetchone() is not None

    status = "stale" if dataset_gone or field_lost else "suggested"
    cur.execute(
        "UPDATE suggestions SET status = %s, updated_at = %s "
        "WHERE id = %s AND status = 'accepted'",
        (status, now, source_suggestion_id),
    )


def delete_with_dependents(cur, entity_id: str) -> bool:
    """Delete one item through an open cursor, so the caller decides where the
    transaction ends.

    Gone with it are the item's ``dashboard_item_fields`` rows and every user's
    ``dashboard_item_layouts`` rows for it — nothing else keeps those rows from
    outliving the tile as orphans — and the suggestion it was made from is released.
    Returns False, changing nothing, when the item does not exist.
    """
    cur.execute(
        "SELECT source_suggestion_id FROM dashboard_items WHERE id = %s", (entity_id,)
    )
    row = cur.fetchone()
    if row is None:
        return False
    cur.execute(
        "DELETE FROM dashboard_item_fields WHERE dashboard_item_id = %s", (entity_id,)
    )
    cur.execute(
        "DELETE FROM dashboard_item_layouts WHERE dashboard_item_id = %s", (entity_id,)
    )
    cur.execute("DELETE FROM dashboard_items WHERE id = %s", (entity_id,))
    _release_source_suggestion(
        cur, row["source_suggestion_id"], datetime.now(timezone.utc)
    )
    return True


class DashboardItemPostgresRepository:
    """PostgreSQL repository for the dashboard_items table."""

    def list_all(self) -> list[dict]:
        with get_cursor() as cur:
            query = (
                "SELECT * FROM dashboard_items "
                "ORDER BY position ASC NULLS LAST, created_at DESC"
            )
            cur.execute(query)
            return [_row_to_dict(r) for r in cur.fetchall()]

    def get_by_id(self, entity_id: str) -> dict | None:
        with get_cursor() as cur:
            cur.execute("SELECT * FROM dashboard_items WHERE id = %s", (entity_id,))
            row = cur.fetchone()
            return _row_to_dict(row) if row else None

    def create(self, data: dict) -> dict:
        new_id = data.get("id", _generate_id())
        now = datetime.now(timezone.utc)
        with get_cursor() as cur:
            cur.execute(
                "INSERT INTO dashboard_items (id, name, dashboard_id, source_suggestion_id, "
                "title, item_type, aggregation, position, grid_col_span, grid_col_start, grid_row_span, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    new_id,
                    data.get("name"),
                    data.get("dashboard_id"),
                    data.get("source_suggestion_id"),
                    data.get("title"),
                    data.get("item_type"),
                    data.get("aggregation"),
                    data.get("position"),
                    data.get("grid_col_span"),
                    data.get("grid_col_start"),
                    data.get("grid_row_span"),
                    now,
                    now,
                ),
            )
        return self.get_by_id(new_id)

    def update(self, entity_id: str, data: dict) -> dict | None:
        fields = [k for k in _COLUMNS if k in data]
        if not fields:
            return self.get_by_id(entity_id)
        set_clauses = [f"{f} = %s" for f in fields]
        set_clauses.append("updated_at = %s")
        values = [data[f] for f in fields]
        values.append(datetime.now(timezone.utc))
        with get_cursor() as cur:
            cur.execute(
                f"UPDATE dashboard_items SET {', '.join(set_clauses)} WHERE id = %s",
                values + [entity_id],
            )
        return self.get_by_id(entity_id)

    def delete(self, entity_id: str) -> bool:
        """Delete one item and everything hanging off it, in one transaction."""
        with get_cursor() as cur:
            return delete_with_dependents(cur, entity_id)
