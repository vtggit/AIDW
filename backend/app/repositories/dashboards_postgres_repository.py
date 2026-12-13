"""PostgreSQL repository for dashboards."""

from datetime import datetime, timezone
from uuid import uuid4

from app.db.connection import get_cursor
from app.repositories.dashboard_items_postgres_repository import (
    delete_with_dependents as _delete_item_with_dependents,
)

_COLUMNS = ("name", "description")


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

    def create(self, data: dict) -> dict:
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
                f"UPDATE dashboards SET {', '.join(set_clauses)} WHERE id = %s",
                values + [entity_id],
            )
        return self.get_by_id(entity_id)

    def delete(self, entity_id: str) -> bool:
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
            return cur.rowcount > 0
