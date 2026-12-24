"""PostgreSQL repository for dashboards."""

from datetime import datetime, timezone
from uuid import uuid4

from app.audit.recorder import record_audit
from app.db.connection import get_cursor
from app.repositories.dashboard_items_postgres_repository import (
    delete_with_dependents as _delete_item_with_dependents,
)

_COLUMNS = ("name", "description", "grid_columns")


class ArrangementConflictError(Exception):
    """The submitted tile list no longer matches the dashboard's own tiles."""

    def __init__(self, detail: str):
        super().__init__(detail)
        self.detail = detail


_ARRANGEMENT_CONFLICT_DETAIL = (
    "This dashboard's tiles have changed in the meantime. "
    "Reload the page and arrange them again."
)


def _generate_id() -> str:
    return str(uuid4())


def _row_to_dict(row) -> dict:
    d = dict(row)
    for key in ("created_at", "updated_at"):
        if d.get(key) and isinstance(d[key], datetime):
            d[key] = d[key].isoformat()
    return d


class DashboardPostgresRepository:
    """PostgreSQL repository for the dashboards table."""

    def list_all(self) -> list[dict]:
        with get_cursor() as cur:
            cur.execute("SELECT * FROM dashboards ORDER BY created_at DESC")
            return [_row_to_dict(r) for r in cur.fetchall()]

    def get_by_id(self, entity_id: str) -> dict | None:
        with get_cursor() as cur:
            cur.execute("SELECT * FROM dashboards WHERE id = %s", (entity_id,))
            row = cur.fetchone()
            return _row_to_dict(row) if row else None

    def create(self, data: dict, actor: str | None = None) -> dict:
        new_id = data.get("id", _generate_id())
        now = datetime.now(timezone.utc)
        with get_cursor() as cur:
            cur.execute(
                "INSERT INTO dashboards (id, name, description, grid_columns, created_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s, %s)",
                (
                    new_id,
                    data.get("name"),
                    data.get("description"),
                    data.get("grid_columns"),
                    now,
                    now,
                ),
            )
            if (
                actor
            ):  # same cursor: the write and its audit row commit or roll back together
                record_audit(cur, actor, "create", "dashboards", new_id)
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
            cur.execute(
                f"UPDATE dashboards SET {', '.join(set_clauses)} WHERE id = %s",
                values + [entity_id],
            )
            if actor and cur.rowcount > 0:  # audit only a write that actually happened
                record_audit(
                    cur,
                    actor,
                    "update",
                    "dashboards",
                    entity_id,
                    detail=", ".join(fields),
                )
        return self.get_by_id(entity_id)

    def arrange(
        self,
        entity_id: str,
        items: list[dict],
        caller_user_id: str,
        actor: str | None = None,
    ) -> list[dict] | None:
        """Store a new order and sizes for every tile of one dashboard.

        ``items`` must hold the dashboard's tiles exactly once each, in the
        order they are to stand in: each tile's place in the list becomes its
        position, its ``grid_col_span`` and ``grid_row_span`` become its sizes
        (a missing or null size is stored as NULL, i.e. automatic) and any
        stored start column is dropped. The caller's own layouts of these
        tiles are deleted, so the caller sees the shared arrangement too;
        nobody else's layouts, and no layouts of other dashboards' tiles, are
        touched.

        One transaction: the dashboard's row is locked before anything of it
        is read or written, and a tile's create, update or delete locks the
        same row, so an arrangement never interleaves with another
        arrangement or with a change to the tiles. Returns the tiles in
        their new order, or None when the dashboard does not exist; raises
        ArrangementConflictError when the list is missing a tile, names one
        twice, or names a foreign one.
        """
        with get_cursor() as cur:
            cur.execute(
                "SELECT id FROM dashboards WHERE id = %s FOR UPDATE", (entity_id,)
            )
            if cur.fetchone() is None:
                return None
            cur.execute(
                "SELECT id FROM dashboard_items WHERE dashboard_id = %s",
                (entity_id,),
            )
            expected_ids = {row["id"] for row in cur.fetchall()}
            seen_ids: set[str] = set()
            for item in items:
                if item["id"] in seen_ids or item["id"] not in expected_ids:
                    raise ArrangementConflictError(_ARRANGEMENT_CONFLICT_DETAIL)
                seen_ids.add(item["id"])
            if seen_ids != expected_ids:
                raise ArrangementConflictError(_ARRANGEMENT_CONFLICT_DETAIL)
            now = datetime.now(timezone.utc)
            for position, item in enumerate(items, start=1):
                cur.execute(
                    "UPDATE dashboard_items "
                    "SET position = %s, grid_col_span = %s, grid_row_span = %s, "
                    "grid_col_start = NULL, updated_at = %s "
                    "WHERE id = %s",
                    (
                        position,
                        item["grid_col_span"],
                        item["grid_row_span"],
                        now,
                        item["id"],
                    ),
                )
            if seen_ids:
                cur.execute(
                    "DELETE FROM dashboard_item_layouts "
                    "WHERE user_id = %s AND dashboard_item_id = ANY(%s)",
                    (caller_user_id, list(seen_ids)),
                )
            if (
                actor and seen_ids
            ):  # same cursor: the write and its audit row commit or roll back together
                record_audit(
                    cur, actor, "update", "dashboards", entity_id, detail="arrangement"
                )
            cur.execute(
                "SELECT * FROM dashboard_items WHERE dashboard_id = %s "
                "ORDER BY position ASC NULLS LAST, created_at",
                (entity_id,),
            )
            return [_row_to_dict(row) for row in cur.fetchall()]

    def delete(self, entity_id: str, actor: str | None = None) -> bool:
        """Delete a dashboard together with the items it holds, in one transaction.

        The dashboard row is locked and re-read before anything of it is given up, so
        a dashboard another transaction has already removed takes no items, no
        dependent rows and no suggestion status with it. Each of its items goes the way
        a standalone item delete takes it — fields, layouts, and the suggestion it was
        made from included. Items of other dashboards are not looked at.
        """
        with get_cursor() as cur:
            cur.execute(
                "SELECT id FROM dashboards WHERE id = %s FOR UPDATE", (entity_id,)
            )
            if cur.fetchone() is None:
                return False
            cur.execute(
                "SELECT id FROM dashboard_items WHERE dashboard_id = %s "
                "ORDER BY position ASC NULLS LAST, created_at",
                (entity_id,),
            )
            for item in cur.fetchall():
                _delete_item_with_dependents(cur, item["id"])
            cur.execute("DELETE FROM dashboards WHERE id = %s", (entity_id,))
            deleted = cur.rowcount > 0
            if actor and deleted:  # audit only a write that actually happened
                record_audit(cur, actor, "delete", "dashboards", entity_id)
            return deleted
