"""Removing a pipeline.

A removal is refused while a load sequence still loads the pipeline or
one of its runs is still loading; otherwise the pipeline, its delta
cursors and every step of it that belongs to no load sequence go in
one transaction, while its runs and the rows they loaded stay.
"""

from app.audit.recorder import record_audit
from app.db.connection import get_cursor


class InUseError(Exception):
    """A pipeline is still in use, so removing it is refused."""


def _counted(names: list[str], one: str, many: str) -> str:
    """The count and names of *names*, alphabetically, first three shown.

    Past three, the rest are counted as ``and N more``. *one* and *many*
    are the singular and plural forms of what is counted.
    """
    ordered = sorted(names)
    shown = ", ".join(ordered[:3])
    if len(ordered) > 3:
        shown += f" and {len(ordered) - 3} more"
    return f"{len(ordered)} {one if len(ordered) == 1 else many} ({shown})"


def remove_pipeline(pipeline_id: str, actor: str | None = None) -> bool:
    """Remove one pipeline, returning False when there is no such pipeline.

    The pipeline row is locked first. A load sequence that still loads
    it, or a run of it still loading, raises :class:`InUseError` and
    changes nothing. Otherwise the pipeline's delta cursors and its
    steps belonging to no load sequence go with it, in the same
    transaction as the audit entry naming the pipeline.
    """
    if not pipeline_id or "\x00" in pipeline_id:
        return False
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, name FROM pipelines WHERE id = %s FOR UPDATE",
            (pipeline_id,),
        )
        pipeline = cur.fetchone()
        if pipeline is None:
            return False
        cur.execute(
            "SELECT ls.id, ls.name FROM sequence_steps ss "
            "JOIN load_sequences ls ON ls.id = ss.sequence_id "
            "WHERE ss.pipeline_id = %s AND ss.sequence_id IS NOT NULL "
            "GROUP BY ls.id, ls.name ORDER BY ls.name, ls.id",
            (pipeline_id,),
        )
        names = [row["name"] for row in cur.fetchall()]
        if names:
            raise InUseError(
                f"Pipeline '{pipeline['name']}' is used by "
                f"{_counted(names, 'load sequence', 'load sequences')}. "
                f"Take it out of {'its' if len(names) == 1 else 'their'} "
                "steps first."
            )
        cur.execute(
            "SELECT 1 FROM runs WHERE pipeline_id = %s AND status = 'running' "
            "LIMIT 1",
            (pipeline_id,),
        )
        if cur.fetchone() is not None:
            raise InUseError(
                f"Pipeline '{pipeline['name']}' is loading now. "
                "Remove it once the load has ended."
            )
        cur.execute("DELETE FROM delta_cursors WHERE pipeline_id = %s", (pipeline_id,))
        cur.execute(
            "DELETE FROM sequence_steps WHERE pipeline_id = %s "
            "AND sequence_id IS NULL",
            (pipeline_id,),
        )
        cur.execute("DELETE FROM pipelines WHERE id = %s", (pipeline_id,))
        if actor:
            record_audit(
                cur,
                actor,
                "delete",
                "pipelines",
                pipeline_id,
                detail=pipeline["name"],
            )
        return True
