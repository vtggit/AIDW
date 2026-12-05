"""PostgreSQL repository for sequence_runs."""

from datetime import datetime, timezone
from uuid import uuid4

from app.db.connection import get_cursor
from app.repositories.runs_postgres_repository import _row_to_dict


def _generate_id() -> str:
    return str(uuid4())


class SequenceRunPostgresRepository:
    """PostgreSQL repository for the sequence_runs table."""

    def list_all(
        self,
        limit: int | None = None,
        offset: int | None = None,
        status: str | None = None,
        sequence_id: str | None = None,
    ) -> list[dict]:
        where, params = _filtered_where(status=status, sequence_id=sequence_id)
        sql = f"SELECT * FROM sequence_runs{where}"
        # ORDER BY created_at DESC only — no id tiebreaker, so the windowed listing
        # preserves the existing endpoint ordering exactly.
        sql += " ORDER BY created_at DESC"
        if limit is not None:
            sql += " LIMIT %s"
            params.append(limit)
        if offset is not None:
            sql += " OFFSET %s"
            params.append(offset)
        with get_cursor() as cur:
            cur.execute(sql, tuple(params))
            return [_row_to_dict(r) for r in cur.fetchall()]

    def count(self, status: str | None = None, sequence_id: str | None = None) -> int:
        where, params = _filtered_where(status=status, sequence_id=sequence_id)
        sql = f"SELECT COUNT(*) AS n FROM sequence_runs{where}"
        with get_cursor() as cur:
            cur.execute(sql, tuple(params))
            row = cur.fetchone()
            return int(row["n"])

    def get_by_id(self, entity_id: str) -> dict | None:
        with get_cursor() as cur:
            cur.execute("SELECT * FROM sequence_runs WHERE id = %s", (entity_id,))
            row = cur.fetchone()
            return _row_to_dict(row) if row else None

    def create(self, data: dict) -> dict:
        new_id = data.get("id", _generate_id())
        now = datetime.now(timezone.utc)
        with get_cursor() as cur:
            cur.execute(
                "INSERT INTO sequence_runs (id, name, sequence_id, status, started_at, finished_at, triggered_by, created_at, updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    new_id,
                    data.get("name"),
                    data.get("sequence_id"),
                    data.get("status"),
                    data.get("started_at"),
                    data.get("finished_at"),
                    data.get("triggered_by"),
                    now,
                    now,
                ),
            )
        return self.get_by_id(new_id)

    def update(self, entity_id: str, data: dict) -> dict | None:
        updatable = (
            "name",
            "sequence_id",
            "status",
            "started_at",
            "finished_at",
            "triggered_by",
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
                f"UPDATE sequence_runs SET {', '.join(set_clauses)} WHERE id = %s",
                values + [entity_id],
            )
        return self.get_by_id(entity_id)

    def delete(self, entity_id: str) -> bool:
        with get_cursor() as cur:
            cur.execute("DELETE FROM sequence_runs WHERE id = %s", (entity_id,))
            return cur.rowcount > 0


def _filtered_where(
    status: str | None = None, sequence_id: str | None = None
) -> tuple[str, list]:
    """The shared WHERE clause of the filtered listing and its count, so the
    window and the header always agree on what is filtered."""
    params: list = []
    clauses: list[str] = []
    if status is not None:
        clauses.append("status = %s")
        params.append(status)
    if sequence_id is not None:
        clauses.append("sequence_id = %s")
        params.append(sequence_id)
    if not clauses:
        return "", params
    return " WHERE " + " AND ".join(clauses), params
