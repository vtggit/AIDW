"""PostgreSQL repository for process_definitions."""

from datetime import datetime, timezone
from uuid import uuid4

from app.audit.recorder import record_audit
from app.db.connection import get_cursor


def _generate_id() -> str:
    return str(uuid4())


def _row_to_dict(row) -> dict:
    d = dict(row)
    for key in ("created_at", "updated_at"):
        if d.get(key) and isinstance(d[key], datetime):
            d[key] = d[key].isoformat()
    return d


def _cycle_text(value: int | None) -> str:
    """The review cycle for an audit detail: the days, or `none` for no cycle."""
    return str(value) if value is not None else "none"


def _update_detail(fields: list[str], old_cycle: int | None, data: dict) -> str:
    """The update's audit detail: the fields written, comma-separated in write order.

    A review-cycle change reads as `review_cycle_days: <old> -> <new>`, with `none`
    for no cycle.
    """
    parts = []
    for field in fields:
        if field == "review_cycle_days":
            parts.append(
                f"review_cycle_days: {_cycle_text(old_cycle)} -> "
                f"{_cycle_text(data['review_cycle_days'])}"
            )
        else:
            parts.append(field)
    return ", ".join(parts)


class ProcessDefinitionPostgresRepository:
    """PostgreSQL repository for the process_definitions table.

    create, update and delete also record an audit row on the same cursor as the
    write, so the write and its audit trail commit or roll back together; a
    review-cycle change reads as `review_cycle_days: <old> -> <new>`, with `none`
    for no cycle.
    """

    def list_all(self) -> list[dict]:
        with get_cursor() as cur:
            cur.execute("SELECT * FROM process_definitions ORDER BY created_at DESC")
            return [_row_to_dict(r) for r in cur.fetchall()]

    def get_by_id(self, entity_id: str) -> dict | None:
        with get_cursor() as cur:
            cur.execute("SELECT * FROM process_definitions WHERE id = %s", (entity_id,))
            row = cur.fetchone()
            return _row_to_dict(row) if row else None

    def create(self, data: dict, actor: str | None = None) -> dict:
        new_id = data.get("id", _generate_id())
        now = datetime.now(timezone.utc)
        with get_cursor() as cur:
            cur.execute(
                "INSERT INTO process_definitions (id, name, process_key, version, description, status, review_cycle_days, created_at, updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    new_id,
                    data.get("name"),
                    data.get("process_key"),
                    data.get("version"),
                    data.get("description"),
                    data.get("status"),
                    data.get("review_cycle_days"),
                    now,
                    now,
                ),
            )
            if (
                actor
            ):  # same cursor: the write and its audit row commit or roll back together
                record_audit(
                    cur,
                    actor,
                    "create",
                    "process_definitions",
                    new_id,
                    detail=(
                        f"review_cycle_days: none -> {_cycle_text(data.get('review_cycle_days'))}"
                        if data.get("review_cycle_days") is not None
                        else None
                    ),
                )
        return self.get_by_id(new_id)

    def update(
        self, entity_id: str, data: dict, actor: str | None = None
    ) -> dict | None:
        updatable = (
            "name",
            "process_key",
            "version",
            "description",
            "status",
            "review_cycle_days",
        )
        fields = [k for k in updatable if k in data]
        if not fields:
            return self.get_by_id(entity_id)
        set_clauses = [f"{f} = %s" for f in fields]
        set_clauses.append("updated_at = %s")
        values = [data[f] for f in fields]
        values.append(datetime.now(timezone.utc))
        with get_cursor() as cur:
            old_cycle = None
            if "review_cycle_days" in fields:
                # read the current cycle in this transaction before the update,
                # so the audit detail names what the change replaced
                cur.execute(
                    "SELECT review_cycle_days FROM process_definitions WHERE id = %s FOR UPDATE",
                    (entity_id,),
                )
                row = cur.fetchone()
                if row is not None:
                    old_cycle = row["review_cycle_days"]
            cur.execute(
                f"UPDATE process_definitions SET {', '.join(set_clauses)} WHERE id = %s",
                values + [entity_id],
            )
            if actor and cur.rowcount > 0:  # audit only a write that actually happened
                record_audit(
                    cur,
                    actor,
                    "update",
                    "process_definitions",
                    entity_id,
                    detail=_update_detail(fields, old_cycle, data),
                )
        return self.get_by_id(entity_id)

    def delete(self, entity_id: str, actor: str | None = None) -> bool:
        with get_cursor() as cur:
            cur.execute("DELETE FROM process_definitions WHERE id = %s", (entity_id,))
            deleted = cur.rowcount > 0
            if actor and deleted:
                record_audit(cur, actor, "delete", "process_definitions", entity_id)
            return deleted
