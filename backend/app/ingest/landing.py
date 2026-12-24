"""Pure cursor-based functions for payload upsert and aggregation.

Each one operates on a passed psycopg2 cursor — no connection management, no
HTTP, stdlib + psycopg2 only.  Suppression exclusion mirrors the logic in
``app.dashboard.data_service``: a row is excluded when
``app.governance.hashing.subject_key_hash`` of its ``business_key`` matches an
active ``suppression_entries`` entry for that dataset.
"""

from __future__ import annotations

import json
import math
import re
import uuid
from dataclasses import dataclass
from datetime import date
from typing import Any

from psycopg2.extras import Json, execute_values

from app.ingest import time_grain
from app.ingest.mapper import business_key_sql

# The most rows one INSERT writes: ingest sends a page's op-log rows and their payloads
# in batches of up to this many.
BATCH_ROWS = 500

# The text that is a number for a landed measure: an integer, or a decimal point and
# digits, with an optional exponent — ``e`` or ``E``, then one or two digits with an
# optional ``+``, or a ``-`` and one to three digits — and nothing else.  The exponent
# is bounded, and so is the integer part, in step with a positive exponent: at
# most 308 digits with no positive exponent, 299 with an exponent up to 9, and
# 209 with one up to 99, with the fraction holding at most 1000 digits.  The
# integer part and a positive exponent never pass 308 digits together, so a
# figure over these texts stays finite and JSON can carry it.  The
# landed sums, means and counts extract with the same expression, so a value that is a
# number for one of them is a number for all of them.
# PostgreSQL caps a repetition count at 255, so the longer integer parts are two
# counts joined, and the fraction is four counts joined.
_INT_308 = r"[0-9]{1,255}[0-9]{0,53}"
_INT_299 = r"[0-9]{1,255}[0-9]{0,44}"
_FRAC = r"(?:\.[0-9]{1,255}[0-9]{0,255}[0-9]{0,255}[0-9]{0,235})?"
_NUMBER_TEXT = "|".join(
    [
        r"^-?" + _INT_308 + _FRAC + r"(?:[eE]-[0-9]{1,3})?$",
        r"^-?" + _INT_299 + _FRAC + r"[eE]\+?[0-9]$",
        r"^-?" + _INT_299 + _FRAC + r"[eE]\+?0[0-9]$",
        r"^-?[0-9]{1,209}" + _FRAC + r"[eE]\+?[1-9][0-9]$",
    ]
)


def _number_case(alias: str, measure: str) -> tuple[str, list[object]]:
    """(expression, params): the measure's text as a number, or NULL when it is none."""
    return (
        f"CASE WHEN ({alias}.payload->>%s) IS NOT NULL "
        f"AND ({alias}.payload->>%s) ~ %s "
        f"THEN ({alias}.payload->>%s)::numeric END",
        [measure, measure, _NUMBER_TEXT, measure],
    )


# The characters PostgreSQL text and jsonb cannot hold: NUL and lone surrogates.
_REFUSED = re.compile(r"[\x00\ud800-\udfff]")

# The most characters written in a landed row's name column.
_NAME_MAX = 255


def storable(value: Any) -> Any:
    """Return *value* in a form PostgreSQL jsonb can hold.

    A text loses every U+0000 and every lone surrogate (U+D800 to U+DFFF);
    every other character stays, a whole pair included (Python holds that
    as one character).  A float that is not finite becomes its own text,
    as ``json.dumps`` writes it: ``NaN``, ``Infinity`` or ``-Infinity``.
    An object and a list are gone through at every depth, and an object's
    field names are cleaned like any text.  Anything else is returned as
    it is.

    One such value would fail the page it is on, and with it every later
    run of the dataset.
    """
    if isinstance(value, str):
        return _REFUSED.sub("", value)
    if isinstance(value, float) and not math.isfinite(value):
        return json.dumps(value)
    if isinstance(value, dict):
        return {
            storable(key) if isinstance(key, str) else key: storable(item)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [storable(item) for item in value]
    return value


def upsert_payloads(cur: Any, dataset_id: str, rows: list[dict[str, object]]) -> int:
    """Insert or update payloads for *dataset_id*.

    Each element of *rows* must carry ``business_key`` (str) and ``payload``
    (dict).  The rows are written in order, batched by distinct business key:
    one ``INSERT ... ON CONFLICT (dataset_id, business_key) DO UPDATE`` per
    batch of at most ``BATCH_ROWS`` rows, flushed before a row whose key the
    batch already holds and at the end — so a repeated key is written twice,
    in order, and its name stays the first row's, because the conflict updates
    only the payload and the times.  Idempotent re-ingest never duplicates.
    The name written is the payload's ``name`` as text, cut to
    ``_NAME_MAX`` characters, or an empty text when the payload has no
    ``name`` or it is null.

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
        raw_name = payload_dict.get("name") if isinstance(payload_dict, dict) else None
        name = "" if raw_name is None else str(raw_name)[:_NAME_MAX]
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


# The window over a dated row set (see ``_dated_source``): both ends inclusive, so a row whose
# field names the first or the last day of the window counts.  It reads the ``day`` column of
# the single relation it filters, at whatever level that relation sits.
_WINDOW = " WHERE day BETWEEN %s AND %s"


@dataclass(frozen=True)
class LinkedField:
    """A dimension or date field read from another dataset through a link.

    *name* is the field over there and *dataset_id* the dataset it belongs
    to. *key* holds the fields of the rows here that name the key over
    there, in the key's order, so a row here joins to the one row over
    there whose ``business_key`` is those fields joined with ``|``.
    """

    name: str
    dataset_id: str
    key: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        object.__setattr__(self, "key", tuple(self.key or ()))


def _linked_join(
    alias: str, linked: LinkedField, linked_kept_ids: object = None
) -> tuple[str, list[object]]:
    """(join clause, params): LEFT JOIN the linked dataset's rows onto *alias*.

    The joined row is the one of *linked.dataset_id* whose business key
    is *business_key_sql* of *linked.key* over *alias*'s payload. When
    *linked_kept_ids* is given, only those linked rows join — the
    suppression exclusion of the linked dataset; an empty tuple joins
    none. ``None`` joins every row of the linked dataset.
    """
    clause = (
        f" LEFT JOIN ingested_payloads lp ON lp.dataset_id = %s "
        f"AND lp.business_key = {business_key_sql(f'{alias}.payload', len(linked.key))}"
    )
    params: list[object] = [linked.dataset_id, *linked.key]
    if linked_kept_ids is not None:
        if not linked_kept_ids:
            clause += " AND FALSE"
        else:
            clause += " AND lp.id IN %s"
            params.append(tuple(linked_kept_ids))  # type: ignore[arg-type]
    return clause, params


def _linked_source(
    linked: LinkedField, linked_kept_ids: object = None
) -> tuple[str, list[object]]:
    """(source, params): the landed rows with the linked row's payload carried along.

    The source is aliased ``ip`` and exposes the row's own ``id``,
    ``dataset_id`` and ``payload``, plus ``linked_payload`` — the joined
    row's payload, or NULL when no row over there leads from this one.
    """
    join_clause, join_params = _linked_join("ip", linked, linked_kept_ids)
    source = (
        "(SELECT ip.id, ip.dataset_id, ip.payload, ip.ingested_at, "
        f"lp.payload AS linked_payload FROM ingested_payloads ip{join_clause}) ip"
    )
    return source, join_params


def _dated_source(
    field: str | LinkedField,
    source: str,
    source_params: list[object],
    where_sql: str,
    where_params: list[object],
    extra_columns: tuple[str, ...] | list[str] | None = None,
    linked_kept_ids: object = None,
    **_kwargs: object,
) -> tuple[str, list[object]]:
    """(from_sql, params): *source*'s rows as ``ip(day, payload)``, ``day`` the date *field* names.

    ``day`` is the SQL twin of ``named_date`` — ``named_date_sql`` over ``strip_text_sql`` of
    the field — so the same shapes, clock/calendar checks and MIN_YEAR..MAX_YEAR bounds
    apply, and a text that names no day (a 0001-01-01 placeholder, prose, NULL) answers NULL.
    A window is then ``_WINDOW`` on a row of this source.

    *source* is the relation to read, aliased ``ip``, with the params it binds —
    ``ingested_payloads ip`` for the landed rows; *where_sql* with *where_params*, when given,
    is the predicate that scopes it (the dataset and the suppression exclusion).  The strip is
    a subquery of its own and ``OFFSET 0`` keeps PostgreSQL from folding it into the
    expressions that read ``s``, so a row's text is stripped once however often the statement
    dates it.  The params answer the placeholders in the order the text binds them.

    *extra_columns* names further columns of *source* to carry along, in
    order, after ``payload``; each is selected as ``ip.<name>`` from the
    inner subquery and again from the outer one, so a statement reading the
    source keeps them alongside ``day``.

    With a *LinkedField*, ``day`` dates the linked row's field instead:
    the source is joined to the one row of the linked dataset whose
    business key the row names, and a row that leads nowhere dates to
    NULL. The result also carries ``linked_payload``, the joined row's
    payload or NULL. When the source already carries a ``linked_payload``
    column the date reads from it; otherwise the join is made here, with
    *linked_kept_ids* restricting it as ``_linked_join`` does.
    """
    if extra_columns is None:
        for alias in ("carry", "carry_columns", "extra", "columns"):
            if alias in _kwargs:
                extra_columns = _kwargs.pop(alias)
                break
    if linked_kept_ids is None:
        for alias in ("linked_kept", "linked_ids", "kept_linked_ids"):
            if alias in _kwargs:
                linked_kept_ids = _kwargs.pop(alias)
                break
    if _kwargs:
        raise TypeError(f"unexpected keyword argument(s): {', '.join(sorted(_kwargs))}")
    extra = tuple(extra_columns or ())
    for column in extra:
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", column):
            raise ValueError(f"invalid extra column: {column!r}")
    is_linked = isinstance(field, LinkedField)
    field_name = field.name if is_linked else field
    prejoined = is_linked and "linked_payload" in source
    join_clause = ""
    join_params: list[object] = []
    if is_linked and not prejoined:
        if "linked_payload" not in extra:
            extra = extra + ("linked_payload",)
        join_clause, join_params = _linked_join("ip", field, linked_kept_ids)
        strip_basis = "lp.payload->>%s"
    elif is_linked:
        strip_basis = "ip.linked_payload->>%s"
    else:
        strip_basis = "ip.payload->>%s"
    day_sql, day_params = time_grain.named_date_sql()
    strip_sql, strip_params = time_grain.strip_text_sql(strip_basis)
    scope = f" WHERE {where_sql}" if where_sql else ""
    if is_linked and not prejoined:
        inner_extra = "".join(
            (
                ", lp.payload AS linked_payload"
                if column == "linked_payload"
                else f", ip.{column} AS {column}"
            )
            for column in extra
        )
    else:
        inner_extra = "".join(f", ip.{column} AS {column}" for column in extra)
    outer_extra = "".join(f", ip.{column}" for column in extra)
    from_sql = (
        f"(SELECT {day_sql} AS day, ip.payload{outer_extra} FROM "
        f"(SELECT ip.payload, {strip_sql} AS s{inner_extra} FROM {source}{join_clause}{scope} OFFSET 0) ip) ip"
    )
    return (
        from_sql,
        [
            *day_params,
            field_name,
            *strip_params,
            *source_params,
            *join_params,
            *where_params,
        ],
    )


def aggregate_series(
    cur: Any,
    dataset_id: str,
    dimension: str | LinkedField,
    agg: str,
    measure: str | None = None,
    top_n: int = 20,
    period: time_grain.Period | None = None,
) -> dict[str, object]:
    """Compute an aggregation series over the FULL landed payloads in SQL.

    Parameters
    ----------
    cur : psycopg2 cursor (RealDictCursor)
        Active cursor for query execution.
    dataset_id : str
        Scope to a single dataset.
    dimension : str or LinkedField
        JSONB key inside ``payload`` used as the series label, or a
        ``LinkedField`` whose label is read from the row over there.
    agg : {"count", "sum", "avg"}
        Aggregation function.  ``sum`` and ``avg`` require *measure*.
    measure : str or None
        JSONB key whose value is cast to numeric for sum/avg.
    top_n : int
        Maximum number of explicit buckets; remaining tail becomes [Other, …].
    period : time_grain.Period or None
        When given, only non-suppressed rows whose *period* field names a date inside
        its bounds count; *refreshed_at* still marks the dataset's newest non-suppressed
        row, inside or out of the window.

    Returns a dict with keys:
        series      – list of [label, value] pairs (value-desc, label-asc tiebreak);
                      for avg, a category whose rows hold no number draws no point,
                      so it is in neither the series nor the bucket count
        total_rows  – COUNT of landed rows after suppression (and period) exclusion
        buckets_total – pre-cap distinct-label count (for avg, only the labels
                      holding a number count)
        refreshed_at – MAX(ingested_at) as ISO-8601 string or None
        unlinked_rows – with a ``LinkedField`` only: how many of ``total_rows``
                       lead to no row over there.
    """
    if agg not in ("count", "sum", "avg"):
        raise ValueError(f"Unsupported aggregation: {agg}")
    if agg in ("sum", "avg") and measure is None:
        raise ValueError("measure is required for sum/avg aggregations")

    is_linked = isinstance(dimension, LinkedField)
    ids_filter = _kept_row_ids(cur, dataset_id, _suppressed_hashes(cur, dataset_id))

    # Placeholder order is TEXTUAL in psycopg2: the bucket query binds
    # label(dimension) -> agg(measure x4, x8 for avg) -> scope(dataset_id, ids) ->
    # window(first, last), so the measure params must sit between dimension and the scope
    # params — binding them onto a shared list in build order was run 9's TypeError.
    where_clauses: list[str] = ["ip.dataset_id = %s"]
    where_params: list[object] = [dataset_id]

    if ids_filter is not None:
        if len(ids_filter) == 0:
            result: dict[str, object] = {
                "series": [],
                "total_rows": 0,
                "buckets_total": 0,
                "refreshed_at": None,
            }
            if is_linked:
                result["unlinked_rows"] = 0
            return result
        where_clauses.append("ip.id IN %s")
        where_params.append(ids_filter)

    where_sql = " AND ".join(where_clauses)
    linked_kept_ids = None
    if is_linked:
        linked_kept_ids = _kept_row_ids(
            cur, dimension.dataset_id, _suppressed_hashes(cur, dimension.dataset_id)
        )
    # where_sql is the SUPPRESSION scope: refreshed_at spans it, in or out of the
    # period.  The buckets and the total span the period too, when one is requested: the
    # statement that adds the rows up dates each row by ``period.field``, in the subquery
    # ``_dated_source`` opens to strip that row's text once — so a window costs the two
    # dates it binds instead of the ids of the rows it holds.
    if is_linked:
        linked_source, linked_params = _linked_source(dimension, linked_kept_ids)
        from_sql = f"FROM {linked_source} WHERE {where_sql}"
        from_params: list[object] = [*linked_params, *where_params]
    else:
        from_sql = f"FROM ingested_payloads ip WHERE {where_sql}"
        from_params = list(where_params)
    window = ""
    window_params: list[object] = []
    if period is not None:
        if is_linked:
            source, from_params = _dated_source(
                period.field,
                linked_source,
                linked_params,
                where_sql,
                where_params,
                extra_columns=("linked_payload",),
            )
        else:
            source, from_params = _dated_source(
                period.field, "ingested_payloads ip", [], where_sql, where_params
            )
        from_sql = f"FROM {source}"
        window, window_params = _WINDOW, list(period.bounds())

    case_expr, case_params = _number_case("ip", measure)
    measure_params: list[object] = []
    if agg == "count":
        agg_expr = "COUNT(*) AS val"
    elif agg == "sum":
        # a sum of no number is 0
        agg_expr = f"COALESCE(SUM({case_expr}), 0) AS val"
        measure_params = case_params
    else:
        # the mean of a bucket is its numbers summed over how many there are, so
        # the bucket query carries both; a bucket holding no number has no average
        agg_expr = f"SUM({case_expr}) AS val, COUNT({case_expr}) AS n"
        measure_params = case_params * 2

    if is_linked:
        bucket_query = f"""
            SELECT COALESCE(NULLIF(ip.linked_payload->>%s, ''), '(blank)') AS label,
                   {agg_expr},
                   SUM(CASE WHEN ip.linked_payload IS NULL THEN 1 ELSE 0 END) AS unlinked
            {from_sql}
            {window}
            GROUP BY label
            ORDER BY val DESC, label ASC
        """
        label_params: list[object] = [dimension.name]
    else:
        bucket_query = f"""
            SELECT COALESCE(NULLIF(ip.payload->>%s, ''), '(blank)') AS label, {agg_expr}
            {from_sql}
            {window}
            GROUP BY label
            ORDER BY val DESC, label ASC
        """
        label_params = [dimension]
    cur.execute(
        bucket_query, label_params + measure_params + from_params + window_params
    )
    buckets = cur.fetchall()
    unlinked_rows = sum(int(b["unlinked"]) for b in buckets) if is_linked else 0
    if agg == "avg":
        # a bucket whose rows hold no number has no average: it leaves the series
        # and the bucket count, its rows staying in total_rows
        buckets = [
            {
                "label": b["label"],
                "val": float(b["val"]) / b["n"],
                "sum": b["val"],
                "n": b["n"],
            }
            for b in buckets
            if b["n"]
        ]
    buckets.sort(
        key=lambda b: (-float(b["val"]) if b["val"] is not None else 0.0, b["label"])
    )

    total_query = f"SELECT COUNT(*) AS n {from_sql}{window}"
    cur.execute(total_query, from_params + window_params)
    total_rows = cur.fetchone()["n"]

    refresh_query = f"SELECT MAX(ingested_at) AS max_ingested FROM ingested_payloads ip WHERE {where_sql}"
    cur.execute(refresh_query, where_params)
    row = cur.fetchone()
    refreshed_at = row["max_ingested"].isoformat() if row["max_ingested"] else None

    series: list[list[object]] = []
    if len(buckets) > top_n:
        head, tail = buckets[:top_n], buckets[top_n:]
        for b in head:
            series.append([b["label"], float(b["val"])])
        if agg == "avg":
            # Other is the mean of the rows its tail stands for: their numbers
            # summed, over how many numbers there are
            tail_n = sum(b["n"] for b in tail)
            other: float | None = (
                float(sum(b["sum"] for b in tail)) / tail_n if tail_n else None
            )
        else:
            # a count or a sum: Other is the total of the buckets it stands for
            other = sum(float(b["val"]) for b in tail)
        if other is not None:
            series.append(["Other", other])
    else:
        for b in buckets:
            series.append([b["label"], float(b["val"])])

    result = {
        "series": series,
        "total_rows": total_rows,
        "buckets_total": len(buckets),
        "refreshed_at": refreshed_at,
    }
    if is_linked:
        result["unlinked_rows"] = unlinked_rows
    return result


def aggregate_total(
    cur: Any,
    dataset_id: str,
    agg: str,
    measure: str | None = None,
    period: time_grain.Period | None = None,
) -> dict[str, object]:
    """One figure over the FULL landed payloads of *dataset_id*.

    The axis-less sibling of ``aggregate_series``: instead of a point per label it
    answers the whole row set with a single value — the row count for ``count``,
    the sum or the mean of the numbers in *measure* for ``sum`` and ``avg``.  It
    uses the same numeric extraction expression and the same suppression-filtered
    row set as ``aggregate_series``, so an axis-less total cannot diverge from a
    series over the same data on numeric parsing.  A sum over no number is 0; a
    mean over no number is None.
    With a *period*, the figure spans only the rows whose *period* field names a date
    inside its bounds (a zero-row window answers 0 for count, 0.0 for sum, None for
    avg); *refreshed_at* still marks the dataset's newest non-suppressed row, inside
    or out of the window.

    Returns a dict with keys:
        value        – the figure (None only for a mean over no number)
        total_rows   – COUNT of landed rows after suppression (and period) exclusion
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
    # where_sql is the SUPPRESSION scope: refreshed_at spans it, in or out of the
    # period.  The figure spans the period too, when one is requested: the statement that
    # adds the rows up dates each row by ``period.field``, in the subquery
    # ``_dated_source`` opens to strip that row's text once — so a window costs the two
    # dates it binds instead of the ids of the rows it holds, and a window holding no row is
    # answered by that same statement.
    from_sql = f"FROM ingested_payloads ip WHERE {where_sql}"
    from_params: list[object] = list(where_params)
    window = ""
    window_params: list[object] = []
    if period is not None:
        source, from_params = _dated_source(
            period.field, "ingested_payloads ip", [], where_sql, where_params
        )
        from_sql = f"FROM {source}"
        window, window_params = _WINDOW, list(period.bounds())

    measure_params: list[object] = []
    if agg == "count":
        agg_expr = "COUNT(*)"
    else:
        case_expr, case_params = _number_case("ip", measure)
        fn = "SUM" if agg == "sum" else "AVG"
        agg_expr = f"{fn}({case_expr})"
        measure_params = case_params

    cur.execute(
        f"SELECT {agg_expr} AS val, COUNT(*) AS n {from_sql}{window}",
        measure_params + from_params + window_params,
    )
    row = cur.fetchone()
    cur.execute(
        "SELECT MAX(ingested_at) AS max_ingested "
        "FROM ingested_payloads ip WHERE " + where_sql,
        where_params,
    )
    refreshed = cur.fetchone()["max_ingested"]

    if agg == "count":
        value: float | int | None = int(row["n"])
    elif agg == "sum":
        value = float(row["val"]) if row["val"] is not None else 0.0
    else:
        value = float(row["val"]) if row["val"] is not None else None

    return {
        "value": value,
        "total_rows": int(row["n"]),
        "refreshed_at": (refreshed.isoformat() if refreshed else None),
    }


def _column_name(column: object) -> str:
    if isinstance(column, dict):
        return str(column.get("name") or "")
    if isinstance(column, (list, tuple)):
        return str(column[0]) if column else ""
    return str(column)


def newest_rows(
    cur: Any,
    dataset_id: str,
    columns: list[object],
    limit: int,
    date_field: str | None = None,
    period: time_grain.Period | None = None,
) -> dict[str, object]:
    """The newest *limit* landed rows of *dataset_id*, as lists of payload values.

    Each row is the payload's own JSON values in the order of *columns* (a
    missing field is None).  With a *date_field*, the rows order by the day
    that field names, latest first, rows naming no date last; within one
    day, and without a *date_field*, they order by ``ingested_at`` latest
    first, then by ``business_key`` ascending, so rows tied on both keys
    order deterministically.  With a *period*, only the rows its field dates
    inside its bounds count, in the rows and in ``total_rows`` alike.
    Suppressed subjects are in neither, as in ``aggregate_series``;
    ``refreshed_at`` still marks the dataset's newest non-suppressed row,
    inside or out of the period.
    """
    names = [_column_name(column) for column in columns or []]
    kept = _kept_row_ids(cur, dataset_id, _suppressed_hashes(cur, dataset_id))
    if kept is not None and not kept:
        return {"rows": [], "total_rows": 0, "refreshed_at": None}

    where_clauses: list[str] = ["ip.dataset_id = %s"]
    where_params: list[object] = [dataset_id]
    if kept is not None:
        where_clauses.append("ip.id IN %s")
        where_params.append(kept)
    where_sql = " AND ".join(where_clauses)

    carry = ("ingested_at", "business_key")
    if date_field:
        source, source_params = _dated_source(
            date_field,
            "ingested_payloads ip",
            [],
            where_sql,
            where_params,
            extra_columns=carry,
        )
        window = ""
        window_params: list[object] = []
        if period is not None:
            if period.field == date_field:
                window, window_params = _WINDOW, list(period.bounds())
            else:
                windowed, windowed_params = _dated_source(
                    period.field,
                    "ingested_payloads ip",
                    [],
                    where_sql,
                    where_params,
                    extra_columns=carry,
                )
                source, source_params = _dated_source(
                    date_field,
                    f"(SELECT ip.payload, ip.ingested_at, ip.business_key FROM {windowed}{_WINDOW}) ip",
                    [*windowed_params, *period.bounds()],
                    "",
                    [],
                    extra_columns=carry,
                )
    elif period is not None:
        source, source_params = _dated_source(
            period.field,
            "ingested_payloads ip",
            [],
            where_sql,
            where_params,
            extra_columns=carry,
        )
        window, window_params = _WINDOW, list(period.bounds())
    else:
        source, source_params = "ingested_payloads ip", list(where_params)
        window, window_params = "", []

    cur.execute(
        f"SELECT COUNT(*) AS n FROM {source}{window}",
        [*source_params, *window_params],
    )
    total_rows = int(cur.fetchone()["n"])

    cur.execute(
        "SELECT MAX(ingested_at) AS max_ingested "
        "FROM ingested_payloads ip WHERE " + where_sql,
        where_params,
    )
    refreshed = cur.fetchone()["max_ingested"]
    refreshed_at = refreshed.isoformat() if refreshed else None

    try:
        limit_value = int(limit)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        limit_value = 0
    if limit_value <= 0 or total_rows == 0:
        return {"rows": [], "total_rows": total_rows, "refreshed_at": refreshed_at}

    if date_field:
        order_by = "ORDER BY day DESC NULLS LAST, ingested_at DESC NULLS LAST, business_key ASC"
    else:
        order_by = "ORDER BY ingested_at DESC NULLS LAST, business_key ASC"
    select_list = ", ".join(
        f'ip.payload->%s AS "col{index}"' for index in range(len(names))
    )
    if not select_list:
        select_list = 'NULL AS "col0"'
    cur.execute(
        f"SELECT {select_list} FROM {source}{window} {order_by} LIMIT %s",
        [*names, *source_params, *window_params, limit_value],
    )
    rows = [
        [row[f"col{index}"] for index in range(len(names))] for row in cur.fetchall()
    ]
    return {"rows": rows, "total_rows": total_rows, "refreshed_at": refreshed_at}


def totals_by_currency(
    cur: Any,
    dataset_id: str,
    agg: str,
    measure: str,
    currency: str,
    period: time_grain.Period | None = None,
) -> list[dict[str, object]]:
    """The per-currency breakdown of the figure ``aggregate_total`` answers.

    One entry per currency the rows' *measure* is stated in,
    ``{"currency", "value", "rows"}``: the sum or the mean (for *agg* ``sum``
    and ``avg``) of the measure's numbers in that currency, and the rows behind
    it.  It stands on exactly the rows ``aggregate_total`` adds up with the
    same arguments — the same window, the same rule for erased subjects, the
    same text that is a number — so the entries add to the headline figure.
    A row whose measure is no number is in no entry, and a currency whose rows
    hold no number therefore has no entry of its own; rows with no currency, or
    a blank one, share the entry whose currency is None.  Most rows first, then
    by name, with None last; at most 200 entries.
    """
    if agg not in ("sum", "avg"):
        raise ValueError(f"Unsupported aggregation: {agg}")
    if not measure:
        raise ValueError("measure is required for sum/avg aggregations")
    if not currency:
        raise ValueError("currency is required")

    ids_filter = _kept_row_ids(cur, dataset_id, _suppressed_hashes(cur, dataset_id))
    if ids_filter is not None and not ids_filter:
        return []

    where_clauses: list[str] = ["ip.dataset_id = %s"]
    where_params: list[object] = [dataset_id]
    if ids_filter is not None:
        where_clauses.append("ip.id IN %s")
        where_params.append(ids_filter)

    where_sql = " AND ".join(where_clauses)
    # where_sql is the SUPPRESSION scope: the window, when one is requested,
    # dates each row by ``period.field`` in the subquery ``_dated_source`` opens,
    # so the breakdown spans the same rows the figure spans.
    from_sql = f"FROM ingested_payloads ip WHERE {where_sql}"
    from_params: list[object] = list(where_params)
    window = ""
    window_params: list[object] = []
    if period is not None:
        source, from_params = _dated_source(
            period.field, "ingested_payloads ip", [], where_sql, where_params
        )
        from_sql = f"FROM {source}"
        window, window_params = _WINDOW, list(period.bounds())

    # Placeholder order is TEXTUAL: the currency text, then the number
    # expression — twice, once per aggregate — then the scope, then the
    # window.
    case_expr, case_params = _number_case("ip", measure)
    cur.execute(
        f"SELECT NULLIF(ip.payload->>%s, '') AS c, "
        f"SUM({case_expr}) AS total, COUNT({case_expr}) AS n "
        f"{from_sql}{window} GROUP BY 1",
        [currency, *(case_params * 2), *from_params, *window_params],
    )

    entries: list[dict[str, object]] = []
    for row in cur.fetchall():
        n = int(row["n"])
        if not n:
            continue  # a currency whose rows hold no number is in no entry
        total = float(row["total"]) if row["total"] is not None else 0.0
        entries.append(
            {
                "currency": row["c"],
                "value": total if agg == "sum" else total / n,
                "rows": n,
            }
        )

    # most rows first, then by name, with the rows that state no currency last
    entries.sort(key=lambda e: (-e["rows"], e["currency"] is None, e["currency"] or ""))
    return entries[:200]


def aggregate_time_series(
    cur: Any,
    dataset_id: str,
    dimension: str | LinkedField,
    agg: str,
    measure: str | None = None,
    period: time_grain.Period | None = None,
) -> dict[str, object]:
    """Aggregate the FULL landed payloads into a chronological series over one date field.

    Where ``aggregate_series`` answers with the biggest labels, this answers with every
    calendar period between the earliest and the latest date the rows name — empty periods
    included — so the chart's X axis is a real axis.  The database dates each row with the
    SQL twin of ``app.ingest.time_grain.named_date`` of its dimension field, and hands back
    one row per named day — plus one for every row that names no date, however many are
    landed — so the payloads never leave it; a row naming no date is counted, never
    charted.  A measure is a number when ``aggregate_series`` takes it for one, and only
    then: the same extraction, so the two cannot diverge.
    With a *period*, only the rows its field dates inside its bounds are charted, and the
    axis spans the window's ends, not the rows'; a window over the charted field leaves no
    undated row.  *refreshed_at* still marks the dataset's newest non-suppressed
    row, inside or out of the window.

    Returns the keys of ``aggregate_series`` — ``series`` (chronological ``[label, value]``
    pairs), ``total_rows``, ``buckets_total`` (the number of points) and ``refreshed_at`` —
    plus the axis: ``grain`` (None when no row names a date) and ``undated_rows``.
    With a ``LinkedField`` dimension the date is read from the row over
    there, a row that leads nowhere counts as undated, and the answer also
    carries ``unlinked_rows``: how many of ``total_rows`` lead nowhere. A
    period whose field has the linked field's name dates by that date over
    there; any other period field dates by the rows here.
    Suppressed subjects are in no figure at all, as in ``aggregate_series``.
    """
    if agg not in ("count", "sum", "avg"):
        raise ValueError(f"Unsupported aggregation: {agg}")
    if agg in ("sum", "avg") and measure is None:
        raise ValueError("measure is required for sum/avg aggregations")

    is_linked = isinstance(dimension, LinkedField)
    kept = _kept_row_ids(cur, dataset_id, _suppressed_hashes(cur, dataset_id))
    if kept is not None and not kept:
        empty: dict[str, object] = {
            "series": [],
            "total_rows": 0,
            "buckets_total": 0,
            "refreshed_at": None,
            "grain": None,
            "undated_rows": 0,
        }
        if is_linked:
            empty["unlinked_rows"] = 0
        return empty

    if measure is None:
        num_sql, num_params = "NULL::numeric", []
    else:
        num_sql, num_params = _number_case("ip", measure)

    where_sql = "ip.dataset_id = %s"
    where_params: list[object] = [dataset_id]
    if kept is not None:
        where_sql += " AND ip.id IN %s"
        where_params.append(kept)

    linked_kept_ids = None
    if is_linked:
        linked_kept_ids = _kept_row_ids(
            cur, dimension.dataset_id, _suppressed_hashes(cur, dimension.dataset_id)
        )

    # where_sql is the SUPPRESSION scope: refreshed_at spans it, in or out of the period.
    # The chart spans the period too, when one is requested, in the one statement that adds
    # the rows up: ``_dated_source`` opens the subquery that strips a row's text once and
    # dates it by *dimension* for its bucket, and the window keeps the rows that same text
    # puts inside its bounds — a window over another field narrows the rows by that field's
    # own text first.  undated_rows is counted over the rows the window leaves, so a date
    # outside the window is never one of them.
    if is_linked:
        source, source_params = _dated_source(
            dimension,
            "ingested_payloads ip",
            [],
            where_sql,
            where_params,
            linked_kept_ids=linked_kept_ids,
        )
    else:
        source, source_params = _dated_source(
            dimension, "ingested_payloads ip", [], where_sql, where_params
        )
    window = ""
    window_params: list[object] = []
    if period is not None:
        if period.field == (dimension.name if is_linked else dimension):
            window, window_params = _WINDOW, list(period.bounds())
        else:
            windowed, windowed_params = _dated_source(
                period.field, "ingested_payloads ip", [], where_sql, where_params
            )
            if is_linked:
                source, source_params = _dated_source(
                    dimension,
                    f"(SELECT ip.payload FROM {windowed}{_WINDOW}) ip",
                    [*windowed_params, *period.bounds()],
                    "",
                    [],
                    linked_kept_ids=linked_kept_ids,
                )
            else:
                source, source_params = _dated_source(
                    dimension,
                    f"(SELECT ip.payload FROM {windowed}{_WINDOW}) ip",
                    [*windowed_params, *period.bounds()],
                    "",
                    [],
                )

    # Placeholder order is TEXTUAL in psycopg2: number -> dated source (strip, scope) ->
    # window.
    if is_linked:
        query = (
            "SELECT day, COUNT(*) AS n_rows, COALESCE(SUM(num), 0) AS num_sum, "
            "COUNT(num) AS num_count, "
            "SUM(CASE WHEN linked_payload IS NULL THEN 1 ELSE 0 END) AS n_unlinked "
            f"FROM (SELECT ip.day AS day, ip.linked_payload AS linked_payload, "
            f"{num_sql} AS num FROM {source}) per_row"
            f"{window} GROUP BY day"
        )
    else:
        query = (
            "SELECT day, COUNT(*) AS n_rows, COALESCE(SUM(num), 0) AS num_sum, "
            "COUNT(num) AS num_count "
            f"FROM (SELECT ip.day AS day, {num_sql} AS num FROM {source}) per_row"
            f"{window} GROUP BY day"
        )
    cur.execute(query, [*num_params, *source_params, *window_params])

    daily: list[tuple[date, int, float, int]] = []
    undated_rows = 0
    unlinked_rows = 0
    total_rows = 0
    for row in cur.fetchall():
        total_rows += int(row["n_rows"])
        if is_linked:
            unlinked_rows += int(row["n_unlinked"])
        if row["day"] is None:
            undated_rows += int(row["n_rows"])
        else:
            daily.append(
                (
                    row["day"],
                    int(row["n_rows"]),
                    float(row["num_sum"]),
                    int(row["num_count"]),
                )
            )
    cur.execute(
        "SELECT MAX(ingested_at) AS max_ingested "
        "FROM ingested_payloads ip WHERE " + where_sql,
        where_params,
    )
    refreshed = cur.fetchone()["max_ingested"]
    series, grain = time_grain.day_series(daily, agg, period)

    answer: dict[str, object] = {
        "series": series,
        "total_rows": total_rows,
        "buckets_total": len(series),
        "refreshed_at": refreshed.isoformat() if refreshed else None,
        "grain": grain,
        "undated_rows": undated_rows,
    }
    if is_linked:
        answer["unlinked_rows"] = unlinked_rows
    return answer
