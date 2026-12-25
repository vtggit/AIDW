"""PostgreSQL repository for dashboard_items."""

from datetime import datetime, timezone
from uuid import uuid4

from app.audit.recorder import record_audit
from app.db.connection import get_cursor

_COLUMNS = (
    "name",
    "dashboard_id",
    "source_suggestion_id",
    "title",
    "item_type",
    "aggregation",
    "position",
    "grid_col_start",
    "grid_col_span",
    "grid_row_span",
)


def _generate_id() -> str:
    return str(uuid4())


def _lock_dashboard_rows(cur, dashboard_ids) -> None:
    """Lock the dashboards whose tile sets a transaction is about to change.

    Taken on the open cursor, in sorted id order, before the change: an
    arrangement locks the very same rows first, so a tile never joins or
    leaves a dashboard's tiles while an arrangement is being stored.
    """
    for dashboard_id in sorted({d for d in dashboard_ids if d is not None}):
        cur.execute(
            "SELECT 1 FROM dashboards WHERE id = %s FOR UPDATE", (dashboard_id,)
        )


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

    The item's dashboard row is locked first, so the tile never leaves the
    dashboard's tiles while an arrangement of it is being stored.
    """
    cur.execute(
        "SELECT source_suggestion_id, dashboard_id "
        "FROM dashboard_items WHERE id = %s",
        (entity_id,),
    )
    row = cur.fetchone()
    if row is None:
        return False
    _lock_dashboard_rows(cur, [row["dashboard_id"]])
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

    def create(self, data: dict, actor: str | None = None) -> dict:
        new_id = data.get("id", _generate_id())
        now = datetime.now(timezone.utc)
        with get_cursor() as cur:
            _lock_dashboard_rows(cur, [data.get("dashboard_id")])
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
            if (
                actor
            ):  # same cursor: the write and its audit row commit or roll back together
                record_audit(cur, actor, "create", "dashboard_items", new_id)
        return self.get_by_id(new_id)

    def update(
        self, entity_id: str, data: dict, actor: str | None = None
    ) -> dict | None:
        fields = [k for k in _COLUMNS if k in data]
        if not fields:
            return self.get_by_id(entity_id)
        set_clauses = [f"{f} = %s" for f in fields]
        set_clauses.append("updated_at = %s")
        values = [data[f] for f in fields]
        values.append(datetime.now(timezone.utc))
        with get_cursor() as cur:
            if "dashboard_id" in data:
                cur.execute(
                    "SELECT dashboard_id FROM dashboard_items WHERE id = %s",
                    (entity_id,),
                )
                row = cur.fetchone()
                if row is None:
                    return None
                _lock_dashboard_rows(cur, [row["dashboard_id"], data["dashboard_id"]])
            cur.execute(
                f"UPDATE dashboard_items SET {', '.join(set_clauses)} WHERE id = %s",
                values + [entity_id],
            )
            if actor and cur.rowcount > 0:  # audit only a write that actually happened
                record_audit(
                    cur,
                    actor,
                    "update",
                    "dashboard_items",
                    entity_id,
                    detail=", ".join(fields),
                )
        return self.get_by_id(entity_id)

    def delete(self, entity_id: str, actor: str | None = None) -> bool:
        """Delete one item and everything hanging off it, in one transaction."""
        with get_cursor() as cur:
            deleted = delete_with_dependents(cur, entity_id)
            if actor and deleted:  # audit only a write that actually happened
                record_audit(cur, actor, "delete", "dashboard_items", entity_id)
            return deleted
