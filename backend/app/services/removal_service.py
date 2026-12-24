"""Removing a pipeline, a source or a dataset.

A pipeline removal is refused while a load sequence still loads the
pipeline or one of its runs is still loading; otherwise the pipeline,
its delta cursors and every step of it that belongs to no load
sequence go in one transaction, while its runs and the rows they
loaded stay.

A source removal is refused while one of its datasets is still used
or holds an erasure. Otherwise the source takes everything built on
it with it, in one transaction: a connection, credential, test or
discovery run belongs to no other source, and a dataset's fields,
profiles, flags and retention policies, and the suggestions made for
it, mean nothing once the dataset itself is gone.

A dataset removal is refused while an erasure concerns it or a
pipeline loads it or a tile shows it. Otherwise the dataset takes
its suggestions and their fields, and its loaded rows, with it in
one transaction, while its source stays for the next discovery.
"""

import uuid
from datetime import datetime, timezone

from app.audit.recorder import record_audit
from app.db.connection import get_cursor


class InUseError(Exception):
    """A removal is refused while something still uses what it removes.

    ``uses`` keeps the pipelines and tiles that block a removal in one
    list, with the pipelines and tiles also kept separately, while
    ``loaded_rows`` and ``erasures`` keep their own lists, so a caller
    that catches the error can ask for the kind of use it needs.
    """

    def __init__(
        self,
        message: str,
        *,
        uses: list[str] | None = None,
        pipelines: list[str] | None = None,
        tiles: list[str] | None = None,
        loaded_rows: list[str] | None = None,
        erasures: list[str] | None = None,
    ):
        super().__init__(message)
        self.pipelines = list(pipelines) if pipelines else []
        self.tiles = list(tiles) if tiles else []
        self.loaded_rows = list(loaded_rows) if loaded_rows else []
        self.erasures = list(erasures) if erasures else []
        self.uses = list(uses) if uses is not None else self.pipelines + self.tiles
        self.pipeline_names = self.pipelines
        self.tile_names = self.tiles
        self.loaded_row_datasets = self.loaded_rows
        self.erasure_datasets = self.erasures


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


def _record_delete_audit(
    cur, actor: str | None, entity_type: str, entity_id: str, name: str
) -> None:
    """Write one delete audit entry naming the record, on *cur*.

    A named actor goes through :func:`record_audit`, which also writes
    its matching ``audit_log`` row. An anonymous removal has no actor
    to put in that row's not-null ``actor_sub``, so it writes the
    ``audit_logs`` entry directly, with the actor left null.
    """
    if actor is not None:
        record_audit(cur, actor, "delete", entity_type, entity_id, detail=name)
        return
    now = datetime.now(timezone.utc)
    cur.execute(
        "INSERT INTO audit_logs (id, name, actor, action, entity_type, "
        "entity_id, detail, created_at, updated_at) "
        "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
        (
            uuid.uuid4().hex,
            f"delete {entity_type}",
            None,
            "delete",
            entity_type,
            str(entity_id),
            name,
            now,
            now,
        ),
    )


def _erasure_datasets(cur, dataset_ids: list[str]) -> list[str]:
    """The names of the datasets in *dataset_ids* an erasure concerns.

    An erasure concerns a dataset when a done erasure in
    ``suppression_entries`` or a requested one in ``deletion_requests``
    names it.
    """
    if not dataset_ids:
        return []
    cur.execute(
        "SELECT DISTINCT d.id, d.name FROM datasets d "
        "WHERE d.id = ANY(%s) AND ("
        "EXISTS (SELECT 1 FROM suppression_entries se "
        "WHERE se.dataset_id = d.id) OR "
        "EXISTS (SELECT 1 FROM deletion_requests dr "
        "WHERE dr.dataset_id = d.id))",
        (dataset_ids,),
    )
    return sorted(row["name"] for row in cur.fetchall())


def _pipelines_and_tiles(cur, dataset_ids: list[str]) -> tuple[list[str], list[str]]:
    """The pipeline and tile names using any dataset in *dataset_ids*.

    A tile shows a dataset by one of its suggestions or by one of
    its fields bound to the tile; a field with a link also shows the
    dataset that link starts from. The two lists are returned in the
    order found, pipelines first.
    """
    if not dataset_ids:
        return [], []
    cur.execute(
        "SELECT p.name FROM pipelines p WHERE p.dataset_id = ANY(%s)",
        (dataset_ids,),
    )
    pipeline_names = [row["name"] for row in cur.fetchall()]
    cur.execute(
        "SELECT di.id, COALESCE(NULLIF(di.title, ''), di.name) "
        "AS display_name FROM dashboard_items di "
        "WHERE di.source_suggestion_id IN ("
        "SELECT s.id FROM suggestions s "
        "WHERE s.dataset_id = ANY(%s)) OR EXISTS ("
        "SELECT 1 FROM dashboard_item_fields dif "
        "JOIN discovered_fields df "
        "ON df.id = dif.discovered_field_id "
        "WHERE dif.dashboard_item_id = di.id "
        "AND df.dataset_id = ANY(%s)) "
        "OR EXISTS ("
        "SELECT 1 FROM dashboard_item_fields dif "
        "JOIN dataset_links l ON l.id = dif.link_id "
        "WHERE dif.dashboard_item_id = di.id "
        "AND l.dataset_id = ANY(%s)) "
        "GROUP BY di.id, di.title, di.name",
        (dataset_ids, dataset_ids, dataset_ids),
    )
    tile_names = [row["display_name"] for row in cur.fetchall()]
    return pipeline_names, tile_names


def _delete_suggestions(cur, dataset_ids: list[str]) -> None:
    """Delete the suggestions made for the datasets in *dataset_ids*.

    Their suggestion fields go first, including a field bound to one
    of the datasets' fields even when its suggestion belongs to
    another dataset.
    """
    if not dataset_ids:
        return
    cur.execute(
        "DELETE FROM suggestion_fields WHERE suggestion_id IN ("
        "SELECT s.id FROM suggestions s "
        "WHERE s.dataset_id = ANY(%s)) OR discovered_field_id IN ("
        "SELECT df.id FROM discovered_fields df "
        "WHERE df.dataset_id = ANY(%s))",
        (dataset_ids, dataset_ids),
    )
    cur.execute(
        "DELETE FROM suggestions WHERE dataset_id = ANY(%s)",
        (dataset_ids,),
    )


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


def remove_dataset(dataset_id: str, actor: str | None = None) -> bool:
    """Remove one dataset, returning False when there is no such dataset.

    The dataset row is locked first. An erasure concerning it, done
    or only asked for, raises :class:`InUseError` and changes
    nothing: an erasure's key_hash folds in the dataset's id, so
    without its record the erased subject would be loaded again
    under a fresh dataset. A pipeline that loads it or a tile that
    shows it likewise raises :class:`InUseError` and changes
    nothing.

    Otherwise the dataset, its suggestions and their fields, and
    its rows in ``ingested_records`` and ``ingested_payloads`` go
    in one transaction, and the audit entry naming the dataset and
    its loaded payload rows goes with them. Its fields, profiles,
    flags and retention policies go by the schema's cascades. The
    source stays, so its next discovery finds the dataset again,
    without rows.
    """
    if not dataset_id or "\x00" in dataset_id:
        return False
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, name FROM datasets WHERE id = %s FOR UPDATE",
            (dataset_id,),
        )
        dataset = cur.fetchone()
        if dataset is None:
            return False
        erasure_names = _erasure_datasets(cur, [dataset_id])
        if erasure_names:
            raise InUseError(
                f"Dataset '{dataset['name']}' cannot be removed: an "
                "erasure concerns it, and without its record the "
                "erased subject would be loaded again.",
                erasures=erasure_names,
            )
        pipeline_names, tile_names = _pipelines_and_tiles(cur, [dataset_id])
        if pipeline_names or tile_names:
            parts = []
            if pipeline_names:
                parts.append(_counted(pipeline_names, "pipeline", "pipelines"))
            if tile_names:
                parts.append(_counted(tile_names, "tile", "tiles"))
            raise InUseError(
                f"Dataset '{dataset['name']}' is in use: "
                f"{', '.join(parts)}. Remove those first.",
                pipelines=pipeline_names,
                tiles=tile_names,
            )
        cur.execute(
            "SELECT COUNT(*) AS n FROM ingested_payloads WHERE dataset_id = %s",
            (dataset_id,),
        )
        loaded_rows = cur.fetchone()["n"]
        _delete_suggestions(cur, [dataset_id])
        cur.execute(
            "DELETE FROM ingested_records WHERE dataset_id = %s",
            (dataset_id,),
        )
        cur.execute(
            "DELETE FROM ingested_payloads WHERE dataset_id = %s",
            (dataset_id,),
        )
        cur.execute("DELETE FROM datasets WHERE id = %s", (dataset_id,))
        _record_delete_audit(
            cur,
            actor,
            "datasets",
            dataset_id,
            f"{dataset['name']}, loaded rows: {loaded_rows}",
        )
        return True


def remove_source(source_id: str, actor: str | None = None) -> bool:
    """Remove one source, returning False when there is no such source.

    The source's row and its datasets' rows are locked first, and the
    in-use check runs only under those locks, held through the deletes
    and the commit. A dataset that holds an erasure, is used by a
    pipeline or a tile, or holds loaded rows raises
    :class:`InUseError` and changes nothing.

    Everything built on the source goes with it, because once the
    source and its datasets are gone those records would only point
    at ids that no longer exist: the suggestions for the datasets
    and their fields, the datasets themselves, and the dataset's
    fields, profiles, flags and retention policies, then the
    connections, credentials, settings, connection tests and
    discovery runs, and the source last. The source and each
    dataset, connection and credential gets one audit entry naming
    the record, since its id alone says nothing once it is gone.
    """
    if not source_id or "\x00" in source_id:
        return False
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, name FROM sources WHERE id = %s FOR UPDATE",
            (source_id,),
        )
        source = cur.fetchone()
        if source is None:
            return False
        cur.execute(
            "SELECT id, name FROM datasets WHERE source_id = %s "
            "ORDER BY id FOR UPDATE",
            (source_id,),
        )
        datasets = cur.fetchall()
        dataset_ids = [row["id"] for row in datasets]
        cur.execute(
            "SELECT id, name FROM source_connections WHERE source_id = %s "
            "ORDER BY id",
            (source_id,),
        )
        connections = cur.fetchall()
        cur.execute(
            "SELECT id, name FROM source_credentials WHERE source_id = %s "
            "ORDER BY id",
            (source_id,),
        )
        credentials = cur.fetchall()

        if dataset_ids:
            erasure_names = _erasure_datasets(cur, dataset_ids)
            if erasure_names:
                raise InUseError(
                    f"Source '{source['name']}' cannot be removed: an "
                    f"erasure concerns "
                    f"{_counted(erasure_names, 'dataset', 'datasets')}, "
                    "and without its record the erased subject would "
                    "be loaded again.",
                    erasures=erasure_names,
                )

            pipeline_names, tile_names = _pipelines_and_tiles(cur, dataset_ids)
            cur.execute(
                "SELECT DISTINCT d.id, d.name FROM datasets d "
                "WHERE d.id = ANY(%s) AND ("
                "EXISTS (SELECT 1 FROM ingested_payloads ip "
                "WHERE ip.dataset_id = d.id) OR "
                "EXISTS (SELECT 1 FROM ingested_records ir "
                "WHERE ir.dataset_id = d.id))",
                (dataset_ids,),
            )
            loaded_row_names = [row["name"] for row in cur.fetchall()]
            if pipeline_names or tile_names or loaded_row_names:
                parts = []
                if pipeline_names:
                    parts.append(_counted(pipeline_names, "pipeline", "pipelines"))
                if tile_names:
                    parts.append(_counted(tile_names, "tile", "tiles"))
                if loaded_row_names:
                    parts.append(
                        _counted(
                            loaded_row_names,
                            "dataset with loaded rows",
                            "datasets with loaded rows",
                        )
                    )
                raise InUseError(
                    f"Source '{source['name']}' is in use: "
                    f"{', '.join(parts)}. Remove those first.",
                    pipelines=pipeline_names,
                    tiles=tile_names,
                    loaded_rows=loaded_row_names,
                )

        if dataset_ids:
            _delete_suggestions(cur, dataset_ids)
            cur.execute(
                "DELETE FROM field_profiles WHERE discovered_field_id IN ("
                "SELECT df.id FROM discovered_fields df "
                "WHERE df.dataset_id = ANY(%s))",
                (dataset_ids,),
            )
            cur.execute(
                "DELETE FROM pii_flags WHERE dataset_id = ANY(%s) OR "
                "discovered_field_id IN ("
                "SELECT df.id FROM discovered_fields df "
                "WHERE df.dataset_id = ANY(%s))",
                (dataset_ids, dataset_ids),
            )
            cur.execute(
                "DELETE FROM retention_policies WHERE dataset_id = ANY(%s)",
                (dataset_ids,),
            )
            cur.execute(
                "DELETE FROM discovered_fields WHERE dataset_id = ANY(%s)",
                (dataset_ids,),
            )
            cur.execute(
                "DELETE FROM datasets WHERE id = ANY(%s)",
                (dataset_ids,),
            )
        cur.execute(
            "DELETE FROM source_connections WHERE source_id = %s",
            (source_id,),
        )
        cur.execute(
            "DELETE FROM source_credentials WHERE source_id = %s",
            (source_id,),
        )
        cur.execute(
            "DELETE FROM odata_service_configs WHERE source_id = %s",
            (source_id,),
        )
        cur.execute(
            "DELETE FROM connection_tests WHERE source_id = %s",
            (source_id,),
        )
        cur.execute(
            "DELETE FROM discovery_runs WHERE source_id = %s",
            (source_id,),
        )
        cur.execute("DELETE FROM sources WHERE id = %s", (source_id,))
        for dataset in datasets:
            _record_delete_audit(cur, actor, "datasets", dataset["id"], dataset["name"])
        for connection in connections:
            _record_delete_audit(
                cur,
                actor,
                "source_connections",
                connection["id"],
                connection["name"],
            )
        for credential in credentials:
            _record_delete_audit(
                cur,
                actor,
                "source_credentials",
                credential["id"],
                credential["name"],
            )
        _record_delete_audit(cur, actor, "sources", source_id, source["name"])
        return True
