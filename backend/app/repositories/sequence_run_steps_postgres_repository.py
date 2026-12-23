"""PostgreSQL repository for sequence_run_steps."""

from datetime import datetime, timezone
from uuid import uuid4

from app.db.connection import get_cursor
from app.repositories.runs_postgres_repository import _row_to_dict


def _generate_id() -> str:
    return str(uuid4())


class SequenceRunStepPostgresRepository:
    """PostgreSQL repository for the sequence_run_steps table."""

    def list_all(self) -> list[dict]:
        with get_cursor() as cur:
            cur.execute("SELECT * FROM sequence_run_steps ORDER BY created_at DESC")
            return [_row_to_dict(r) for r in cur.fetchall()]

    def get_by_id(self, entity_id: str) -> dict | None:
        with get_cursor() as cur:
            cur.execute("SELECT * FROM sequence_run_steps WHERE id = %s", (entity_id,))
            row = cur.fetchone()
            return _row_to_dict(row) if row else None

    def list_by_run_id(self, run_id: str) -> list[dict]:
        """The step rows of one run, in the order they were recorded."""
        with get_cursor() as cur:
            cur.execute(
                "SELECT * FROM sequence_run_steps "
                "WHERE run_id = %s ORDER BY created_at ASC, id ASC",
                (run_id,),
            )
            return [_row_to_dict(r) for r in cur.fetchall()]

    def create(self, data: dict) -> dict:
        new_id = data.get("id", _generate_id())
        now = datetime.now(timezone.utc)
        with get_cursor() as cur:
            cur.execute(
                "INSERT INTO sequence_run_steps (id, name, run_id, step_id, status, started_at, finished_at, error_detail, created_at, updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
                (
                    new_id,
                    data.get("name"),
                    data.get("run_id"),
                    data.get("step_id"),
                    data.get("status"),
                    data.get("started_at"),
                    data.get("finished_at"),
                    data.get("error_detail"),
                    now,
                    now,
                ),
            )
        return self.get_by_id(new_id)

    def update(self, entity_id: str, data: dict) -> dict | None:
        updatable = (
            "name",
            "run_id",
            "step_id",
            "status",
            "started_at",
            "finished_at",
            "error_detail",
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
                f"UPDATE sequence_run_steps SET {', '.join(set_clauses)} WHERE id = %s",
                values + [entity_id],
            )
        return self.get_by_id(entity_id)

    def delete(self, entity_id: str) -> bool:
        with get_cursor() as cur:
            cur.execute("DELETE FROM sequence_run_steps WHERE id = %s", (entity_id,))
            return cur.rowcount > 0
