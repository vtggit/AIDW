"""Pure cursor-based functions for payload upsert and aggregation.

Each one operates on a passed psycopg2 cursor — no connection management, no
HTTP, stdlib + psycopg2 only.  Suppression exclusion mirrors the logic in
``app.dashboard.data_service``: a row is excluded when
``app.governance.hashing.subject_key_hash`` of its ``business_key`` matches an
active ``suppression_entries`` entry for that dataset.
"""

from __future__ import annotations

import math
import uuid
from typing import Any

from psycopg2.extras import Json, execute_values

from app.ingest import time_grain

# The most rows one INSERT writes: ingest sends a page's op-log rows and their payloads
# in batches of up to this many.
BATCH_ROWS = 500


def upsert_payloads(cur: Any, dataset_id: str, rows: list[dict[str, object]]) -> int:
    """Insert or update payloads for *dataset_id*.

    Each element of *rows* must carry ``business_key`` (str) and ``payload``
    (dict).  The rows are written in order, batched by distinct business key:
    one ``INSERT ... ON CONFLICT (dataset_id, business_key) DO UPDATE`` per
    batch of at most ``BATCH_ROWS`` rows, flushed before a row whose key the
    batch already holds and at the end — so a repeated key is written twice,
    in order, and its name stays the first row's, because the conflict updates
    only the payload and the times.  Idempotent re-ingest never duplicates.

    Returns the number of rows written.
    """
    if not rows:
        return 0

    sql = (
        "INSERT INTO ingested_payloads (id, name, dataset_id, business_key, payload, "
        "ingested_at, created_at, updated_at) VALUES %s "
        "ON CONFLICT (dataset_id, business_key) DO UPDATE SET "
        "payload = EXCLUDED.payload, ingested_at = EXCLUDED.ingested_at, "
        "updated_at = EXCLUDED.updated_at"
    )
    values: list[tuple[object, ...]] = []
    row_template = "(%s, %s, %s, %s, %s, NOW(), NOW(), NOW())"
    keys: set[str] = set()
    for row in rows:
        payload_dict = row["payload"]
        business_key = str(row["business_key"])
        if len(values) == BATCH_ROWS or business_key in keys:
            execute_values(
                cur, sql, values, template=row_template, page_size=BATCH_ROWS
            )
            values = []
            keys = set()
        name = payload_dict.get("name", "") if isinstance(payload_dict, dict) else ""
        values.append(
            (uuid.uuid4().hex, name, dataset_id, business_key, Json(payload_dict))
        )
        keys.add(business_key)
    execute_values(cur, sql, values, template=row_template, page_size=BATCH_ROWS)
    return len(rows)


def _suppressed_hashes(cur: Any, dataset_id: str) -> set[str]:
    """The active suppression key hashes on file for *dataset_id*."""
    cur.execute(
        "SELECT key_hash FROM suppression_entries WHERE dataset_id = %s",
        (dataset_id,),
    )
    return {row["key_hash"] for row in cur.fetchall()}


def _kept_row_ids(
    cur: Any, dataset_id: str, suppressed_hashes: set[str]
) -> tuple[str, ...] | None:
    """Ids of this dataset's landed rows whose subject is NOT suppressed.

    ``None`` when the dataset has no suppression entries, so a caller adds no id filter and
    hashing never runs (no pepper needed).  With entries the pepper is required and a
    missing one raises — fail closed rather than serve an erased subject.
    """
    if not suppressed_hashes:
        return None

    from app.governance.hashing import subject_key_hash

    cur.execute(
        "SELECT id, business_key FROM ingested_payloads WHERE dataset_id = %s",
        (dataset_id,),
    )
    return tuple(
        r["id"]
        for r in cur.fetchall()
        if subject_key_hash(dataset_id, r["business_key"]) not in suppressed_hashes
    )


def _payload_field(payload: object, key: str) -> object:
    """payload[key]; a payload that is not a JSON object has no fields."""
    return payload.get(key) if isinstance(payload, dict) else None


def _number(value: object) -> float | None:
    """The measure value as a float, or None when it is not a finite number.

    A source writes measures as numbers or as text; anything else — and an IEEE special
    that would poison a whole aggregate — joins no sum, average or denominator.
    """
    if not isinstance(value, (int, float, str)) or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def aggregate_series(
    cur: Any,
    dataset_id: str,
    dimension: str,
    agg: str,
    measure: str | None = None,
    top_n: int = 20,
) -> dict[str, object]:
    """Compute an aggregation series over the FULL landed payloads in SQL.

    Parameters
    ----------
    cur : psycopg2 cursor (RealDictCursor)
        Active cursor for query execution.
    dataset_id : str
        Scope to a single dataset.
    dimension : str
        JSONB key inside ``payload`` used as the series label.
    agg : {"count", "sum", "avg"}
        Aggregation function.  ``sum`` and ``avg`` require *measure*.
    measure : str or None
        JSONB key whose value is cast to numeric for sum/avg.
    top_n : int
        Maximum number of explicit buckets; remaining tail becomes [Other, …].

    Returns a dict with keys:
        series      – list of [label, value] pairs (value-desc, label-asc tiebreak);
                      an avg bucket holding no number carries a None value
        total_rows  – COUNT of landed rows after suppression exclusion
        buckets_total – pre-cap distinct-label count
        refreshed_at – MAX(ingested_at) as ISO-8601 string or None
    """
    if agg not in ("count", "sum", "avg"):
        raise ValueError(f"Unsupported aggregation: {agg}")
    if agg in ("sum", "avg") and measure is None:
        raise ValueError("measure is required for sum/avg aggregations")

    ids_filter = _kept_row_ids(cur, dataset_id, _suppressed_hashes(cur, dataset_id))

    # Placeholder order is TEXTUAL in psycopg2: the bucket query binds
    # label(dimension) -> agg(measure x3) -> where(dataset_id, ids), so the
    # measure params must sit between dimension and the where params — binding
    # them onto a shared list in build order was run 9's TypeError.
    where_clauses: list[str] = ["ip.dataset_id = %s"]
    where_params: list[object] = [dataset_id]

    if ids_filter is not None:
        if len(ids_filter) == 0:
            return {
                "series": [],
                "total_rows": 0,
                "buckets_total": 0,
                "refreshed_at": None,
            }
        where_clauses.append("ip.id IN %s")
        where_params.append(ids_filter)

    where_sql = " AND ".join(where_clauses)

    measure_params: list[object] = []
    if agg == "count":
        agg_expr = "COUNT(*) AS val"
    else:
        fn = "SUM" if agg == "sum" else "AVG"
        inner = (
            f"{fn}(CASE WHEN (ip.payload->>%s) IS NOT NULL "
            f"AND (ip.payload->>%s) ~ '^-?[0-9]+(\\.[0-9]+)?$' "
            f"THEN (ip.payload->>%s)::numeric END)"
        )
        # a sum of no number is 0; a mean of no number has no value, so it stays None
        agg_expr = f"COALESCE({inner}, 0) AS val" if agg == "sum" else f"{inner} AS val"
        measure_params = [measure, measure, measure]

    bucket_query = f"""
        SELECT COALESCE(NULLIF(ip.payload->>%s, ''), '(blank)') AS label, {agg_expr}
        FROM ingested_payloads ip
        WHERE {where_sql}
        GROUP BY label
        ORDER BY val DESC, label ASC
    """
    cur.execute(bucket_query, [dimension] + measure_params + where_params)
    buckets = cur.fetchall()
    buckets.sort(
        key=lambda b: (-float(b["val"]) if b["val"] is not None else 0.0, b["label"])
    )

    total_query = f"SELECT COUNT(*) AS n FROM ingested_payloads ip WHERE {where_sql}"
    cur.execute(total_query, where_params)
    total_rows = cur.fetchone()["n"]

    refresh_query = f"SELECT MAX(ingested_at) AS max_ingested FROM ingested_payloads ip WHERE {where_sql}"
    cur.execute(refresh_query, where_params)
    row = cur.fetchone()
    refreshed_at = row["max_ingested"].isoformat() if row["max_ingested"] else None

    series: list[list[object]] = []
    tail_sum = 0.0
    has_tail = False

    if len(buckets) > top_n:
        for i, b in enumerate(buckets):
            label = b["label"]
            if i < top_n:
                series.append(
                    [label, float(b["val"]) if b["val"] is not None else None]
                )
            else:
                tail_sum += float(b["val"]) if b["val"] is not None else 0.0
                has_tail = True

        if has_tail:
            series.append(["Other", tail_sum])
    else:
        for b in buckets:
            series.append(
                [b["label"], float(b["val"]) if b["val"] is not None else None]
            )

    return {
        "series": series,
        "total_rows": total_rows,
        "buckets_total": len(buckets),
        "refreshed_at": refreshed_at,
    }


def aggregate_total(
    cur: Any,
    dataset_id: str,
    agg: str,
    measure: str | None = None,
) -> dict[str, object]:
    """One figure over the FULL landed payloads of *dataset_id*.

    The axis-less sibling of ``aggregate_series``: instead of a point per label it
    answers the whole row set with a single value — the row count for ``count``,
    the sum or the mean of the numbers in *measure* for ``sum`` and ``avg``.  It
    uses the same numeric extraction expression and the same suppression-filtered
    row set as ``aggregate_series``, so an axis-less total cannot diverge from a
    series over the same data on numeric parsing.  A sum over no number is 0; a
    mean over no number is None.

    Returns a dict with keys:
        value        – the figure (None only for a mean over no number)
        total_rows   – COUNT of landed rows after suppression exclusion
        refreshed_at – MAX(ingested_at) as ISO-8601 string or None
    """
    if agg not in ("count", "sum", "avg"):
        raise ValueError(f"Unsupported aggregation: {agg}")
    if agg in ("sum", "avg") and measure is None:
        raise ValueError("measure is required for sum/avg aggregations")

    ids_filter = _kept_row_ids(cur, dataset_id, _suppressed_hashes(cur, dataset_id))

    where_clauses: list[str] = ["ip.dataset_id = %s"]
    where_params: list[object] = [dataset_id]

    if ids_filter is not None:
        if len(ids_filter) == 0:
            return {
                "value": 0 if agg == "count" else (0.0 if agg == "sum" else None),
                "total_rows": 0,
                "refreshed_at": None,
            }
        where_clauses.append("ip.id IN %s")
        where_params.append(ids_filter)

    where_sql = " AND ".join(where_clauses)

    measure_params: list[object] = []
    if agg == "count":
        agg_expr = "COUNT(*)"
    else:
        fn = "SUM" if agg == "sum" else "AVG"
        agg_expr = (
            f"{fn}(CASE WHEN (ip.payload->>%s) IS NOT NULL "
            f"AND (ip.payload->>%s) ~ '^-?[0-9]+(\\.[0-9]+)?$' "
            f"THEN (ip.payload->>%s)::numeric END)"
        )
        measure_params = [measure, measure, measure]

    cur.execute(
        f"SELECT {agg_expr} AS val, COUNT(*) AS n, MAX(ip.ingested_at) AS max_ingested "
        f"FROM ingested_payloads ip WHERE {where_sql}",
        measure_params + where_params,
    )
    row = cur.fetchone()

    if agg == "count":
        value: float | int | None = int(row["n"])
    elif agg == "sum":
        value = float(row["val"]) if row["val"] is not None else 0.0
    else:
        value = float(row["val"]) if row["val"] is not None else None

    return {
        "value": value,
        "total_rows": int(row["n"]),
        "refreshed_at": (
            row["max_ingested"].isoformat() if row["max_ingested"] else None
        ),
    }


def aggregate_time_series(
    cur: Any,
    dataset_id: str,
    dimension: str,
    agg: str,
    measure: str | None = None,
) -> dict[str, object]:
    """Aggregate the FULL landed payloads into a chronological series over one date field.

    Where ``aggregate_series`` answers with the biggest labels, this answers with every
    calendar period between the earliest and the latest date the rows name — empty periods
    included — so the chart's X axis is a real axis.  The date a payload value names is
    ``app.ingest.time_grain.named_date`` of it; a row naming no date is counted, never charted.

    Returns the keys of ``aggregate_series`` — ``series`` (chronological ``[label, value]``
    pairs), ``total_rows``, ``buckets_total`` (the number of points) and ``refreshed_at`` —
    plus the axis: ``grain`` (None when no row names a date) and ``undated_rows``.
    Suppressed subjects are in no figure at all, as in ``aggregate_series``.
    """
    if agg not in ("count", "sum", "avg"):
        raise ValueError(f"Unsupported aggregation: {agg}")
    if agg in ("sum", "avg") and measure is None:
        raise ValueError("measure is required for sum/avg aggregations")

    kept = _kept_row_ids(cur, dataset_id, _suppressed_hashes(cur, dataset_id))
    if kept is not None and not kept:
        return {
            "series": [],
            "total_rows": 0,
            "buckets_total": 0,
            "refreshed_at": None,
            "grain": None,
            "undated_rows": 0,
        }

    query = "SELECT payload, ingested_at FROM ingested_payloads WHERE dataset_id = %s"
    params: list[object] = [dataset_id]
    if kept is not None:
        query += " AND id IN %s"
        params.append(kept)
    cur.execute(query, tuple(params))
    rows = cur.fetchall()

    samples = [
        (
            time_grain.named_date(_payload_field(row["payload"], dimension)),
            _number(_payload_field(row["payload"], measure)) if measure else None,
        )
        for row in rows
    ]
    series, grain, undated_rows = time_grain.points(samples, agg)
    refreshed = max((r["ingested_at"] for r in rows if r["ingested_at"]), default=None)

    return {
        "series": series,
        "total_rows": len(rows),
        "buckets_total": len(series),
        "refreshed_at": refreshed.isoformat() if refreshed else None,
        "grain": grain,
        "undated_rows": undated_rows,
    }
