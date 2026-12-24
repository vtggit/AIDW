"""Dataset overview read: one statement for every dataset.

Each entry carries ``loads_by``: null when ``change_date_field`` picks no
field, and otherwise ``{"name": <field name>, "change_date": <bool>}``,
where ``change_date`` is ``is_change_date`` of the picked field, so a pick
made only by the ``any-date`` fallback reports false. The fields offered
to the rule are the ones a load sees, in the order it sees them: the
dataset's ``discovered_fields`` by ``field_position`` (nulls last), then
by name, without a field whose ``last_seen_run_id`` is set and differs
from the dataset's own ``last_seen_run_id``, when the dataset has one.
``INGEST_CHANGE_FIELD`` is read when the overview is read, as the rule
reads it, so the answer follows the setting in force at that read.
"""

from datetime import datetime

from app.db.connection import get_cursor
from app.ingest.change_date import change_date_field, is_change_date

_OVERVIEW_SQL = """
WITH field_counts AS (
    SELECT dataset_id, COUNT(*) AS n
    FROM discovered_fields
    WHERE dataset_id IS NOT NULL
    GROUP BY dataset_id
),
load_fields AS (
    SELECT
        df.dataset_id,
        json_agg(
            json_build_object(
                'name', df.name,
                'data_type', df.data_type,
                'is_key', df.is_key,
                'last_seen_run_id', df.last_seen_run_id
            )
            ORDER BY df.field_position NULLS LAST, df.name
        ) AS load_fields
    FROM discovered_fields df
    WHERE df.dataset_id IS NOT NULL
    GROUP BY df.dataset_id
),
row_counts AS (
    SELECT dataset_id, COUNT(*) AS n
    FROM ingested_payloads
    WHERE dataset_id IS NOT NULL
    GROUP BY dataset_id
),
pipeline_agg AS (
    SELECT
        p.dataset_id,
        json_agg(
            json_build_object(
                'id', p.id,
                'name', p.name,
                'is_enabled', COALESCE(p.is_enabled, TRUE)
            )
        ) AS pipelines
    FROM pipelines p
    WHERE p.dataset_id IS NOT NULL
    GROUP BY p.dataset_id
),
last_load AS (
    SELECT DISTINCT ON (p.dataset_id)
        p.dataset_id,
        n.status,
        COALESCE(n.capped, FALSE) AS capped,
        n.finished_at,
        n.error_detail
    FROM pipelines p
    CROSS JOIN LATERAL (
        SELECT r.id, r.status, r.capped, r.finished_at, r.error_detail
        FROM runs r
        WHERE r.pipeline_id = p.id AND r.status IN ('succeeded', 'failed')
        ORDER BY r.finished_at DESC NULLS LAST, r.id DESC
        LIMIT 1
    ) n
    WHERE p.dataset_id IS NOT NULL
    ORDER BY p.dataset_id, n.finished_at DESC NULLS LAST, n.id DESC
),
tile_agg AS (
    SELECT
        ds.id AS dataset_id,
        (
            SELECT json_agg(
                json_build_object(
                    'id', di.id,
                    'name', COALESCE(NULLIF(di.title, ''), di.name),
                    'dashboard_name', d.name
                )
            )
            FROM dashboard_items di
            LEFT JOIN dashboards d ON d.id = di.dashboard_id
            WHERE di.source_suggestion_id IN (
                SELECT s.id FROM suggestions s WHERE s.dataset_id = ds.id
            )
            OR di.id IN (
                SELECT dif.dashboard_item_id
                FROM dashboard_item_fields dif
                JOIN discovered_fields df ON df.id = dif.discovered_field_id
                WHERE df.dataset_id = ds.id
            )
            OR di.id IN (
                SELECT dif.dashboard_item_id
                FROM dashboard_item_fields dif
                JOIN dataset_links l ON l.id = dif.link_id
                WHERE l.dataset_id = ds.id
            )
        ) AS tiles
    FROM datasets ds
)
SELECT
    ds.id,
    ds.name,
    ds.source_id,
    s.name AS source_name,
    COALESCE(fc.n, 0) AS fields,
    COALESCE(rc.n, 0) AS rows,
    COALESCE(pa.pipelines, '[]'::json) AS pipelines,
    COALESCE(ta.tiles, '[]'::json) AS tiles,
    COALESCE(lf.load_fields, '[]'::json) AS load_fields,
    ds.last_seen_run_id AS dataset_last_seen_run_id,
    ll.status AS last_load_status,
    ll.capped AS last_load_capped,
    ll.finished_at AS last_load_finished_at,
    ll.error_detail AS last_load_error_detail
FROM datasets ds
LEFT JOIN sources s ON s.id = ds.source_id
LEFT JOIN field_counts fc ON fc.dataset_id = ds.id
LEFT JOIN load_fields lf ON lf.dataset_id = ds.id
LEFT JOIN row_counts rc ON rc.dataset_id = ds.id
LEFT JOIN pipeline_agg pa ON pa.dataset_id = ds.id
LEFT JOIN tile_agg ta ON ta.dataset_id = ds.id
LEFT JOIN last_load ll ON ll.dataset_id = ds.id
"""


def _sort_key(entry: dict) -> tuple[str, str]:
    return ((entry.get("name") or "").lower(), entry.get("id") or "")


def _finished_at(value):
    if value is not None and isinstance(value, datetime):
        return value.isoformat()
    return value


def _loads_by(row) -> dict | None:
    fields = [
        field for field in (row.get("load_fields") or []) if isinstance(field, dict)
    ]
    dataset_last_seen = row.get("dataset_last_seen_run_id")
    if dataset_last_seen is not None:
        fields = [
            field
            for field in fields
            if field.get("last_seen_run_id") is None
            or field.get("last_seen_run_id") == dataset_last_seen
        ]
    picked = change_date_field(fields)
    if picked is None:
        return None
    return {"name": picked.get("name"), "change_date": is_change_date(picked)}


def read_overview() -> list[dict]:
    """Return one overview entry per dataset, from a single statement.

    A tile is listed under a dataset when its suggestion or one of its
    fields belongs to that dataset, and also under the dataset a field's
    link starts from, so a tile grouped through a link is listed under
    both datasets.
    """
    with get_cursor() as cur:
        cur.execute(_OVERVIEW_SQL)
        rows = cur.fetchall()

    overview: list[dict] = []
    for row in rows:
        pipelines = sorted(
            (
                {
                    "id": pipeline["id"],
                    "name": pipeline["name"],
                    "is_enabled": bool(pipeline.get("is_enabled", True)),
                }
                for pipeline in (row["pipelines"] or [])
            ),
            key=_sort_key,
        )
        tiles = sorted(
            (
                {
                    "id": tile["id"],
                    "name": tile["name"],
                    "dashboard_name": tile.get("dashboard_name"),
                }
                for tile in (row["tiles"] or [])
            ),
            key=_sort_key,
        )
        if row["last_load_status"] is None:
            last_load = None
        else:
            last_load = {
                "status": row["last_load_status"],
                "capped": bool(row["last_load_capped"]),
                "finished_at": _finished_at(row["last_load_finished_at"]),
                "error_detail": row["last_load_error_detail"],
            }
        overview.append(
            {
                "id": row["id"],
                "name": row["name"],
                "source_id": row["source_id"],
                "source_name": row["source_name"],
                "fields": int(row["fields"]),
                "rows": int(row["rows"]),
                "pipelines": pipelines,
                "tiles": tiles,
                "last_load": last_load,
                "loads_by": _loads_by(row),
            }
        )
    overview.sort(key=_sort_key)
    return overview
