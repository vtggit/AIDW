"""Whole-list replacement of a load sequence's steps.

A sequence's steps are set as one complete ordered list rather than by
editing rows one at a time: membership in the submitted list decides
whether a step is kept, added, or removed, and its position is its
place in that list. Setting the list in a single transaction keeps a
reorder, an insertion, and a removal from ever leaving the sequence in
an intermediate order that a run could pick up.
"""

from datetime import datetime, timezone
from uuid import uuid4

from app.audit.recorder import record_audit
from app.db.connection import get_cursor


class StepListError(ValueError):
    """A submitted step list names a step, a duplicate, or a pipeline that does not fit."""


class SequenceRunningError(Exception):
    """A step list was submitted while a run of the sequence is running."""


def _row_to_dict(row) -> dict:
    result = dict(row)
    for key in ("created_at", "updated_at"):
        if result.get(key) and isinstance(result[key], datetime):
            result[key] = result[key].isoformat()
    return result


def _fetch_steps(cur, sequence_id: str) -> list[dict]:
    cur.execute(
        "SELECT * FROM sequence_steps WHERE sequence_id = %s "
        "ORDER BY order_index ASC, created_at ASC, id ASC",
        (sequence_id,),
    )
    return [_row_to_dict(row) for row in cur.fetchall()]


def _entry_value(entry, name: str):
    if isinstance(entry, dict):
        return entry.get(name)
    return getattr(entry, name, None)


def _has_nul(value) -> bool:
    return isinstance(value, str) and "\x00" in value


def read_steps(sequence_id: str) -> list[dict] | None:
    """Return a sequence's steps in order, or None when there is no such sequence."""
    if _has_nul(sequence_id):
        return None
    with get_cursor() as cur:
        cur.execute("SELECT 1 FROM load_sequences WHERE id = %s", (sequence_id,))
        if cur.fetchone() is None:
            return None
        return _fetch_steps(cur, sequence_id)


def set_steps(sequence_id: str, entries, actor: str) -> list[dict] | None:
    """Replace a sequence's steps with ``entries``, in their order.

    Returns the new list as :func:`read_steps` returns it, or None when
    there is no such sequence. Raises :class:`StepListError` for an entry
    that cannot be honoured and :class:`SequenceRunningError` while a
    run of the sequence is running; either leaves the database unchanged.
    """
    if _has_nul(sequence_id):
        return None
    if hasattr(entries, "steps"):
        entries = entries.steps
    entries = list(entries)

    with get_cursor() as cur:
        cur.execute(
            "SELECT id FROM load_sequences WHERE id = %s FOR UPDATE",
            (sequence_id,),
        )
        if cur.fetchone() is None:
            return None

        cur.execute(
            "SELECT 1 FROM sequence_runs WHERE sequence_id = %s AND status = 'running' LIMIT 1",
            (sequence_id,),
        )
        if cur.fetchone() is not None:
            raise SequenceRunningError(
                "This load sequence is running. Change its steps once the run has ended."
            )

        existing = {row["id"]: row for row in _fetch_steps(cur, sequence_id)}

        pipelines: dict[str, dict] = {}
        plan: list[dict] = []
        seen_ids: set[str] = set()
        for entry in entries:
            entry_id = _entry_value(entry, "id")
            pipeline_id = _entry_value(entry, "pipeline_id")
            if bool(entry_id) == bool(pipeline_id):
                raise StepListError(
                    "Exactly one of 'id' and 'pipeline_id' must be given, not both."
                )
            if entry_id:
                if entry_id in seen_ids:
                    raise StepListError(f"Step '{entry_id}' is in the list twice.")
                seen_ids.add(entry_id)
                if _has_nul(entry_id) or entry_id not in existing:
                    raise StepListError(
                        f"Step '{entry_id}' is not a step of this load sequence."
                    )
                plan.append({"kind": "keep", "row": existing[entry_id]})
            else:
                if _has_nul(pipeline_id) or pipeline_id not in pipelines:
                    if _has_nul(pipeline_id):
                        raise StepListError(f"Pipeline '{pipeline_id}' not found.")
                    cur.execute(
                        "SELECT id, name FROM pipelines WHERE id = %s",
                        (pipeline_id,),
                    )
                    row = cur.fetchone()
                    if row is None:
                        raise StepListError(f"Pipeline '{pipeline_id}' not found.")
                    pipelines[pipeline_id] = dict(row)
                plan.append(
                    {
                        "kind": "add",
                        "pipeline_id": pipeline_id,
                        "name": pipelines[pipeline_id]["name"],
                    }
                )

        cur.execute(
            "UPDATE sequence_steps SET order_index = NULL WHERE sequence_id = %s",
            (sequence_id,),
        )
        if seen_ids:
            placeholders = ", ".join("%s" for _ in seen_ids)
            cur.execute(
                f"DELETE FROM sequence_steps WHERE sequence_id = %s "
                f"AND id NOT IN ({placeholders})",
                (sequence_id, *sorted(seen_ids)),
            )
        else:
            cur.execute(
                "DELETE FROM sequence_steps WHERE sequence_id = %s",
                (sequence_id,),
            )

        for position, item in enumerate(plan):
            now = datetime.now(timezone.utc)
            if item["kind"] == "keep":
                cur.execute(
                    "UPDATE sequence_steps SET order_index = %s, updated_at = %s "
                    "WHERE id = %s",
                    (position, now, item["row"]["id"]),
                )
            else:
                cur.execute(
                    "INSERT INTO sequence_steps "
                    "(id, name, sequence_id, pipeline_id, label, order_index, "
                    "created_at, updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                    (
                        str(uuid4()),
                        item["name"],
                        sequence_id,
                        item["pipeline_id"],
                        None,
                        position,
                        now,
                        now,
                    ),
                )

        if plan:
            labels = []
            for item in plan:
                if item["kind"] == "keep":
                    labels.append(
                        item["row"].get("label") or item["row"].get("name") or ""
                    )
                else:
                    labels.append(item["name"])
            detail = "steps: " + ", ".join(labels)
        else:
            detail = "steps: none"
        record_audit(cur, actor, "update", "load_sequences", sequence_id, detail=detail)

        return _fetch_steps(cur, sequence_id)
