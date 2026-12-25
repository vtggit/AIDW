"""PostgreSQL repository for load_sequences."""

from datetime import datetime, timezone
from uuid import uuid4

from app.audit.recorder import record_audit
from app.db.connection import get_cursor


def _generate_id() -> str:
    return str(uuid4())


_LAST_RUN_JOIN = """
LEFT JOIN LATERAL (
    SELECT
        sr.id AS last_run_id,
        COALESCE(sr.status, 'pending') AS last_run_status,
        sr.started_at AS last_run_started_at,
        sr.finished_at AS last_run_finished_at,
        sr.error_detail AS last_run_error_detail
    FROM sequence_runs sr
    WHERE sr.sequence_id = ls.id
    ORDER BY sr.created_at DESC, sr.id DESC
    LIMIT 1
) lr ON TRUE
"""


def _row_to_dict(row) -> dict:
    d = dict(row)
    for key in (
        "last_fired_at",
        "created_at",
        "updated_at",
        "last_run_started_at",
        "last_run_finished_at",
    ):
        if d.get(key) and isinstance(d[key], datetime):
            d[key] = d[key].isoformat()
    last_run_id = d.pop("last_run_id", None)
    last_run_status = d.pop("last_run_status", None)
    last_run_started_at = d.pop("last_run_started_at", None)
    last_run_finished_at = d.pop("last_run_finished_at", None)
    last_run_error_detail = d.pop("last_run_error_detail", None)
    if last_run_id is None:
        d["last_run"] = None
    else:
        d["last_run"] = {
            "id": last_run_id,
            "status": last_run_status,
            "started_at": last_run_started_at,
            "finished_at": last_run_finished_at,
            "error_detail": last_run_error_detail,
        }
    return d


class LoadSequencePostgresRepository:
    """PostgreSQL repository for the load_sequences table."""

    def list_all(
        self, limit: int | None = None, offset: int | None = None
    ) -> list[dict]:
        sql = (
            "SELECT ls.*, lr.last_run_id, lr.last_run_status, "
            "lr.last_run_started_at, lr.last_run_finished_at, lr.last_run_error_detail "
            f"FROM load_sequences ls {_LAST_RUN_JOIN} ORDER BY ls.created_at DESC"
        )
        params: list = []
        if limit is not None:
            sql += " LIMIT %s"
            params.append(limit)
        if offset is not None:
            sql += " OFFSET %s"
            params.append(offset)
        with get_cursor() as cur:
            cur.execute(sql, tuple(params))
            return [_row_to_dict(r) for r in cur.fetchall()]

    def count(self) -> int:
        with get_cursor() as cur:
            cur.execute("SELECT COUNT(*) AS n FROM load_sequences")
            row = cur.fetchone()
            return int(row["n"])

    def get_by_id(self, entity_id: str) -> dict | None:
        with get_cursor() as cur:
            cur.execute(
                "SELECT ls.*, lr.last_run_id, lr.last_run_status, "
                "lr.last_run_started_at, lr.last_run_finished_at, lr.last_run_error_detail "
                f"FROM load_sequences ls {_LAST_RUN_JOIN} WHERE ls.id = %s",
                (entity_id,),
            )
            row = cur.fetchone()
            return _row_to_dict(row) if row else None

    def create(self, data: dict, actor: str | None = None) -> dict:
        new_id = data.get("id", _generate_id())
        now = datetime.now(timezone.utc)
        with get_cursor() as cur:
            cur.execute(
                "INSERT INTO load_sequences (id, name, description, schedule_cadence, schedule_enabled, last_fired_at, created_at, updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    new_id,
                    data.get("name"),
                    data.get("description"),
                    data.get("schedule_cadence"),
                    data.get("schedule_enabled"),
                    data.get("last_fired_at"),
                    now,
                    now,
                ),
            )
            if (
                actor
            ):  # same cursor: the write and its audit row commit or roll back together
                record_audit(cur, actor, "create", "load_sequences", new_id)
        return self.get_by_id(new_id)

    def update(
        self, entity_id: str, data: dict, actor: str | None = None
    ) -> dict | None:
        updatable = (
            "name",
            "description",
            "schedule_cadence",
            "schedule_enabled",
            "last_fired_at",
        )
        fields = [k for k in updatable if k in data]
        if not fields:
            return self.get_by_id(entity_id)
        set_clauses = [f"{f} = %s" for f in fields]
        set_clauses.append("updated_at = %s")
        values = [data[f] for f in fields]
        values.append(datetime.now(timezone.utc))
        with get_cursor() as cur:
            cur.execute(
                f"UPDATE load_sequences SET {', '.join(set_clauses)} WHERE id = %s",
                values + [entity_id],
            )
            if actor and cur.rowcount > 0:  # audit only a write that actually happened
                record_audit(
                    cur,
                    actor,
                    "update",
                    "load_sequences",
                    entity_id,
                    detail=", ".join(fields),
                )
        return self.get_by_id(entity_id)

    def delete(self, entity_id: str, actor: str | None = None) -> bool:
        with get_cursor() as cur:
            cur.execute("DELETE FROM load_sequences WHERE id = %s", (entity_id,))
            deleted = cur.rowcount > 0
            if actor and deleted:
                record_audit(cur, actor, "delete", "load_sequences", entity_id)
            return deleted
