"""Chart data for dashboard items (interim in-API egress path).

Resolves a dashboard item's role-tagged fields to its dataset, fetches a sampled data page
from the live source (the same egress seam profiling uses), and aggregates it into a labeled
series the warehouse UI can draw. There is deliberately no local row store to query yet — the
Milestone-6 typed landing tables carry the payload columns; when they land, only the row
source here changes (SQL over the landing table replaces the live sample).

RTBF (#76): a chart is value-level output — the group labels ARE row values — so unlike
profiling (which keeps the non-personal COUNTS full-sample and filters only the value
columns), suppressed subjects are dropped from the ENTIRE aggregation, totals included, and
``sample_size`` is reported POST-suppression: the erased subject is invisible, not visibly
redacted (a pre/post pair would telegraph exactly how many rows were erased). The
suppression list is read AFTER the live fetch (matching profiling's ordering) so an erasure
committed during the fetch window still applies. Same fail-closed contract as
profiling/ingest: hashing happens only when the dataset actually has suppression entries
(no pepper needed otherwise), and a missing pepper then raises rather than serving the
erased subject. Key derivation (is_key fields in field_position order) matches ingest
exactly, so the hashes line up with what the erasure recorded.

PII: an item referencing a field with an ACTIVE flag ('flagged' or 'confirmed') is withheld
outright — charts must never surface a PII field's values, and a pending review reads as
PII until decided (mirrors profiling's detect-before-write withholding).

Tables: a tile whose type is ``table`` and whose aggregation is ``none`` or empty
answers differently.  Its columns are its display fields, one left out and named in
``withheld_columns`` for every active PII flag on it; when none is left it is
withheld outright, as above.  Its rows are the newest ones, each a list of cells
in column order, ordered by the day its date field names — the item's temporal
field, else the dataset's first date field with no active flag — or by load
order when there is none.  A dataset with landed rows answers from them, as a
chart's landed answer does; any other answers from the live sample, once erased
subjects are dropped and a requested window applied.  A requested window is
answered as for a chart, and ``compare=previous`` answers ``comparison`` null.
"""

import logging
import math
import urllib.parse
import urllib.request
from datetime import date

from app.dashboard import chart_edit, detail_table
from app.dashboard.currency import currency_field
from app.db.connection import get_cursor
from app.egress.http import fetch_bytes, for_source
from app.governance.hashing import subject_key_hash
from app.ingest import time_grain
from app.ingest.landing import (
    LinkedField,
    aggregate_series,
    aggregate_time_series,
    aggregate_total,
    newest_rows,
    totals_by_currency,
)
from app.ingest.mapper import business_key, parse_rows

logger = logging.getLogger(__name__)

_SAMPLE_SIZE = 200  # same sampled-page cap as profiling
_MAX_BUCKETS = 20  # series cap; the remainder is reported via buckets_total/truncated
_MAX_CURRENCIES = 200  # a figure's per-currency breakdown caps its entries here
_LABEL_MAX = 120
# data_type suffixes that name a calendar date: the field a requested period can filter by
_DATE_TYPES = {"Date", "DateTime", "DateTimeOffset"}


class ChartDataError(Exception):
    """A chart-data precondition failed (unchartable item, withheld field, fetch failure)."""


class LiveFetchDisabled(Exception):
    """The live egress path is refused: the caller disallows live fetching, and the
    item's dataset has no landed rows to answer from."""


def _fetch_rows(url: str) -> bytes:
    """Fetch a raw data page. Factored out so tests can substitute a fixture without the network."""
    return fetch_bytes(url, timeout=30)


def _numeric(v):
    """float(value) or None — charts skip missing/unparseable measure values.

    A JSON integer beyond float's range overflows the conversion with
    OverflowError; it skips the row like any other unparseable value. An IEEE
    special (OData writes NaN, INF, -INF as strings) would poison an aggregate,
    so it skips like a missing value.
    """
    if v is None:
        return None
    try:
        number = float(v)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def _label(v) -> str:
    """String projection of a dimension value for a series label (None gets its own bucket)."""
    s = "(blank)" if v is None else str(v)
    return s[:_LABEL_MAX]


def _series(rows: list[dict], agg: str, dimension: dict | None, measure: dict | None):
    """Aggregate sampled rows into [(label, value)] pairs plus the pre-cap bucket count.

    No dimension = KPI shape: a single point over the whole sample. With a dimension the
    pairs sort biggest-first, with the label as a deterministic tiebreak; a temporal
    axis never reaches here — item_data folds it through time_grain.points.
    """
    if dimension is None:
        if agg == "count":
            return [(None, len(rows))], 1
        nums = [
            n for n in (_numeric(r.get(measure["name"])) for r in rows) if n is not None
        ]
        if agg == "sum":
            return [(None, round(sum(nums), 4))], 1
        if not nums:  # avg over zero parseable values has no honest single point
            return [], 0
        return [(None, round(sum(nums) / len(nums), 4))], 1

    groups: dict[str, list[float]] = {}
    for r in rows:
        lbl = _label(r.get(dimension["name"]))
        if agg == "count":
            acc = groups.setdefault(lbl, [0.0, 0])
            acc[0] += 1
        else:
            n = _numeric(r.get(measure["name"]))
            if n is None:
                continue
            acc = groups.setdefault(lbl, [0.0, 0])
            acc[0] += n
            acc[1] += 1
    if agg == "count":
        pairs = [(k, int(v[0])) for k, v in groups.items()]
    elif agg == "sum":
        pairs = [(k, round(v[0], 4)) for k, v in groups.items()]
    else:
        pairs = [(k, round(v[0] / v[1], 4)) for k, v in groups.items() if v[1]]

    pairs.sort(key=lambda p: (-p[1], p[0]))  # biggest buckets first, label tiebreak
    return pairs[:_MAX_BUCKETS], len(pairs)


def _currencies(rows: list[dict], agg: str, measure: str, currency: str) -> list[dict]:
    """The live sample's ``"currencies"``: one entry per currency the rows' measure
    is stated in — its sum or mean for *agg*, and the rows behind it — over the
    same rows the series aggregates, so a figure and its breakdown cannot
    diverge. A row whose measure is no number is in no entry; rows with no
    currency, or a blank one, share the entry whose currency is None. Most rows
    first, then by name, with None last; at most 200 entries, as on the landed
    path (``app.ingest.landing.totals_by_currency``).
    """
    groups: dict[str | None, list[float]] = {}
    for r in rows:
        number = _numeric(r.get(measure))
        if number is None:
            continue
        c = r.get(currency)
        if c is not None and not isinstance(c, str):
            c = str(c)
        if c is None or c == "":
            c = None
        groups.setdefault(c, []).append(number)
    entries = [
        {
            "currency": c,
            "value": (
                round(sum(nums), 4) if agg == "sum" else round(sum(nums) / len(nums), 4)
            ),
            "rows": len(nums),
        }
        for c, nums in groups.items()
    ]
    entries.sort(key=lambda e: (-e["rows"], e["currency"] is None, e["currency"] or ""))
    return entries[:_MAX_CURRENCIES]


def _previous_comparison(
    prev_period: time_grain.Period,
    current_value: float | int | None,
    previous_value: float | int | None,
    previous_total_rows: int,
) -> dict:
    """The ``"comparison"`` of a single figure against the equal window before it.

    The delta needs both figures; the percentage also needs a nonzero previous value —
    either missing answers None for it.
    """
    if current_value is not None and previous_value is not None:
        delta = round(current_value - previous_value, 4)
        delta_pct = (
            round(((current_value - previous_value) / abs(previous_value)) * 100.0, 2)
            if previous_value != 0
            else None
        )
    else:
        delta = None
        delta_pct = None
    return {
        "previous_period": {
            "field": prev_period.field,
            "from": prev_period.first.isoformat(),
            "to": prev_period.last.isoformat(),
        },
        "previous_value": previous_value,
        "previous_total_rows": previous_total_rows,
        "delta": delta,
        "delta_pct": delta_pct,
    }


def _last_load(cur, dataset_id: str) -> dict | None:
    """The landed answer's ``"last_load"``: the dataset's newest finished run over
    all of its pipelines — finished means status succeeded or failed, and the newest
    is the one with the latest finished_at (a finished run without one sorts after
    any with one) — as ``{"status", "capped", "finished_at"}``, finished_at the
    run's stored value in ISO format, or None when the run has none. None when the
    dataset has no finished run: pending and running runs, and runs of other
    datasets, never count."""
    cur.execute(
        "SELECT r.status, r.capped, r.finished_at "
        "FROM runs r JOIN pipelines p ON p.id = r.pipeline_id "
        "WHERE p.dataset_id = %s AND r.status IN ('succeeded', 'failed') "
        "ORDER BY r.finished_at DESC NULLS LAST, r.created_at DESC, r.id DESC "
        "LIMIT 1",
        (dataset_id,),
    )
    row = cur.fetchone()
    if row is None:
        return None
    finished_at = row["finished_at"]
    if finished_at is not None and not isinstance(finished_at, str):
        finished_at = finished_at.isoformat()
    return {
        "status": row["status"],
        "capped": bool(row["capped"]),
        "finished_at": finished_at,
    }


def _flagged_ids(cur, dataset_id: str) -> set:
    cur.execute(
        "SELECT DISTINCT discovered_field_id FROM pii_flags WHERE dataset_id = %s "
        "AND status IN %s AND discovered_field_id IS NOT NULL",
        (dataset_id, chart_edit._ACTIVE_FLAG_STATUSES),
    )
    return {row["discovered_field_id"] for row in cur.fetchall()}


def _dataset_fields(cur, dataset_id: str) -> list[dict]:
    cur.execute(
        "SELECT id, name, data_type FROM discovered_fields "
        "WHERE dataset_id = %s ORDER BY field_position NULLS LAST, name",
        (dataset_id,),
    )
    return [dict(row) for row in cur.fetchall()]


def _table_selection(fields: list[dict], dataset_fields: list[dict], flagged: set):
    by_id = {field["id"]: field for field in dataset_fields}
    shown: list[dict] = []
    withheld: list[str] = []
    for field in fields:
        if field["field_role"] != "display":
            continue
        if field["id"] in flagged:
            withheld.append(field["name"])
            continue
        enriched = dict(field)
        if field["id"] in by_id:
            enriched["data_type"] = by_id[field["id"]].get("data_type")
        shown.append(enriched)
    return shown, withheld


def _table_date_field(fields: list[dict], dataset_fields: list[dict], flagged: set):
    for field in fields:
        if field["field_role"] == "temporal" and field["id"] not in flagged:
            return field["name"]
    for candidate in dataset_fields:
        if candidate.get("data_type") is None:
            continue
        if candidate["data_type"].rsplit(".", 1)[-1] not in _DATE_TYPES:
            continue
        if candidate["id"] in flagged:
            continue
        return candidate["name"]
    return None


def _table_period(first, last, date_field_name):
    if first is None and last is None:
        return None, None, False
    if date_field_name is None:
        return None, None, True
    period = time_grain.Period(date_field_name, first, last)
    period_info = {
        "field": date_field_name,
        "from": first.isoformat() if first is not None else None,
        "to": last.isoformat() if last is not None else None,
    }
    return period, period_info, True


def _withheld_error(withheld: list[str]) -> ChartDataError:
    return ChartDataError(
        "withheld: field(s) "
        + ", ".join(sorted(withheld))
        + " carry an active PII flag"
    )


def _table_item_data(
    item,
    fields: list[dict],
    dataset_id: str,
    ds,
    conn,
    has_landed: bool,
    allow_live_fetch: bool,
    first,
    last,
    compare,
) -> dict:
    agg = (item.get("aggregation") or "").lower()
    display = [field for field in fields if field["field_role"] == "display"]
    if not display:
        raise ChartDataError(f"aggregation '{agg or 'none'}' is not chartable")
    with get_cursor() as cur:
        flagged = _flagged_ids(cur, dataset_id)
        dataset_fields = _dataset_fields(cur, dataset_id)
    shown, withheld = _table_selection(fields, dataset_fields, flagged)
    if not shown:
        raise _withheld_error(withheld)
    date_field_name = _table_date_field(fields, dataset_fields, flagged)
    period, period_info, has_window = _table_period(first, last, date_field_name)
    compare_previous = compare == "previous"

    if has_landed:
        with get_cursor() as cur:
            result = newest_rows(
                cur,
                dataset_id,
                [field["name"] for field in shown],
                detail_table.ROWS,
                date_field=date_field_name,
                period=period,
            )
            answer = detail_table.answer(
                item,
                shown,
                withheld,
                result["rows"],
                result["total_rows"],
                date_field_name,
            )
            answer["total_rows"] = result["total_rows"]
            answer["refreshed_at"] = result["refreshed_at"]
            answer["source"] = "landed"
            answer["last_load"] = _last_load(cur, dataset_id)
        if has_window:
            answer["period"] = period_info
        if compare_previous:
            answer["comparison"] = None
        return answer

    if not allow_live_fetch:
        raise LiveFetchDisabled(
            "live chart data is disabled (set ENABLE_INAPI_EGRESS=true to enable the "
            "interim in-API egress path)"
        )
    if conn is None or not (conn.get("endpoint") or "").strip():
        raise ChartDataError("source has no source_connections endpoint to fetch from")
    base = conn["endpoint"].rstrip("/")
    url = f"{base}/{urllib.parse.quote(ds['name'])}?$top={_SAMPLE_SIZE}&$format=json"
    try:
        with for_source(ds["source_id"]):
            rows = parse_rows(_fetch_rows(url))
    except Exception:
        logger.exception("chart-data fetch failed for dataset %s", ds["name"])
        raise ChartDataError("could not fetch data from the source")

    with get_cursor() as cur:
        flagged = _flagged_ids(cur, dataset_id)
        dataset_fields = _dataset_fields(cur, dataset_id)
        cur.execute(
            "SELECT name FROM discovered_fields WHERE dataset_id = %s AND is_key "
            "ORDER BY field_position NULLS LAST, name",
            (dataset_id,),
        )
        key_field_names = [row["name"] for row in cur.fetchall()]
        cur.execute(
            "SELECT key_hash FROM suppression_entries WHERE dataset_id = %s",
            (dataset_id,),
        )
        suppressed = {row["key_hash"] for row in cur.fetchall()}
    shown, withheld = _table_selection(fields, dataset_fields, flagged)
    if not shown:
        raise _withheld_error(withheld)
    date_field_name = _table_date_field(fields, dataset_fields, flagged)
    period, period_info, has_window = _table_period(first, last, date_field_name)

    if suppressed:
        kept = []
        for row in rows:
            bk = business_key(row, key_field_names)
            if bk is not None and subject_key_hash(dataset_id, bk) in suppressed:
                continue
            kept.append(row)
        rows = kept
    if period is not None:
        rows = [row for row in rows if period.holds(row.get(period.field))]
    answer = detail_table.answer(
        item,
        shown,
        withheld,
        detail_table.newest_of(rows, shown, date_field_name),
        len(rows),
        date_field_name,
    )
    if has_window:
        answer["period"] = period_info
    if compare_previous:
        answer["comparison"] = None
    return answer


def item_data(
    item_id: str,
    allow_live_fetch: bool = True,
    first: date | None = None,
    last: date | None = None,
    compare: str | None = None,
) -> dict:
    """Aggregate a sampled data page into the item's chart series.

    With *first* or *last* the chart is drawn over that window of the item's date field
    (its own temporal field, else the dataset's first non-PII date field) and the answer
    carries ``"period"``; with neither it is unchanged and carries no such key. A dataset
    with no usable non-PII date field is not filtered and answers ``"period": None``.
    With *compare* 'previous', a single-figure item over a window that has a preceding
    window of equal length also carries ``"comparison"`` — the same figure over that
    preceding window, the delta and its percentage; a dimensioned item, a windowed
    item without a usable date field, and a first-of-the-calendar window answer
    ``"comparison": None``; with no *compare* the key is absent.

    The landed answer additionally carries ``"last_load"``: the dataset's newest
    finished run over all of its pipelines — status succeeded or failed, the newest
    by finished_at — as ``{"status", "capped", "finished_at"}``, finished_at the
    run's own value in ISO format, or None when the run has none; None when no run
    of the dataset has finished (pending and running runs never count). The
    live-sample answer carries no such key.

    A sum or a mean whose measure has a currency field among the dataset's fields
    — a text field named currency, as ``app.dashboard.currency`` reads it —
    additionally carries ``"currencies"``: one entry per currency the figure is
    stated in, ``{"currency", "value", "rows"}`` — the same figure in that
    currency, its sum or mean, and the rows behind it — the rows that state no
    currency, or a blank one, sharing the entry whose currency is None; most
    rows first, then by name, with None last, at most 200 entries. A measure
    that names a currency itself goes by the field whose owner its name carries
    in full, every other money measure by the first currency field without an
    owner. The key is absent for a count, for a measure with no currency field,
    and for an item whose axis is that currency field, each of its points
    standing for one currency; a currency field with an active PII flag is not
    read, and its key is then absent. The live sample computes the key over its
    own rows, the landed answer over the landed ones — the same rows the figure
    aggregates.

    A table item — its type is ``table`` and its aggregation is ``none`` or
    empty — answers with rows instead of a series: its ``columns`` are its
    display fields, each with its kind, and its ``rows`` are the newest
    ``detail_table.ROWS`` of them, each a list of cells in column order, with
    ``dimension`` and ``measure`` null, an empty ``series``, ``buckets_total``
    0, and ``sample_size`` the total row count after suppression and any
    window.  A display field with an active PII flag is left out and named in
    ``withheld_columns``; when none is left the item is withheld outright, as
    for a chart, and a table with no display field is not chartable.  The rows
    order by the day the item's temporal field, else the dataset's first
    date field with no active flag, names, latest first, and ``sorted_by``
    names that field or is null when there is none.  A dataset with landed
    rows answers from them, carrying ``total_rows``, ``refreshed_at``,
    ``source`` and ``last_load`` as a chart's landed answer does; any other
    answers from the live sample.  A requested window is answered as for a
    chart, and with *compare* 'previous' the answer carries
    ``"comparison": None``.

    Raises LookupError if the item doesn't exist, ChartDataError when it can't be charted
    (no resolvable dataset, PII-withheld field, unchartable aggregation, fetch failure),
    LiveFetchDisabled when the live fetch is disallowed and no landed rows answer,
    and RuntimeError — fail closed — when suppression entries exist but the pepper is missing.
    """
    with get_cursor() as cur:
        cur.execute("SELECT * FROM dashboard_items WHERE id = %s", (item_id,))
        item = cur.fetchone()
        if item is None:
            raise LookupError("dashboard item not found")
        agg = (item.get("aggregation") or "").lower()

        cur.execute(
            "SELECT dif.field_role, dif.link_id, df.id, df.name, df.dataset_id "
            "FROM dashboard_item_fields dif "
            "JOIN discovered_fields df ON df.id = dif.discovered_field_id "
            "WHERE dif.dashboard_item_id = %s "
            "ORDER BY df.field_position NULLS LAST, df.name",
            (item_id,),
        )
        fields = [dict(r) for r in cur.fetchall()]

        dimension = next(
            (f for f in fields if f["field_role"] == "dimension"), None
        ) or next((f for f in fields if f["field_role"] == "temporal"), None)
        measure = next((f for f in fields if f["field_role"] == "measure"), None)

        linked: dict | None = None
        linked_fields = [f for f in fields if f.get("link_id")]
        if linked_fields:
            # Only the axis field may carry a link, and only when the link
            # leads to the field's own dataset; the tile's dataset is then
            # the dataset the link starts from.
            if (
                dimension is None
                or len(linked_fields) != 1
                or linked_fields[0] is not dimension
            ):
                raise ChartDataError("item fields span multiple datasets")
            cur.execute(
                "SELECT id, name, dataset_id, linked_dataset_id, fields, "
                "linked_fields FROM dataset_links WHERE id = %s",
                (dimension["link_id"],),
            )
            link_row = cur.fetchone()
            if (
                link_row is None
                or link_row["linked_dataset_id"] != dimension["dataset_id"]
                or any(
                    f["dataset_id"] != link_row["dataset_id"]
                    for f in fields
                    if f is not dimension
                )
            ):
                raise ChartDataError("item fields span multiple datasets")
            cur.execute(
                "SELECT name FROM discovered_fields WHERE dataset_id = %s "
                "AND is_key ORDER BY field_position NULLS LAST, name",
                (link_row["linked_dataset_id"],),
            )
            key_order = [r["name"] for r in cur.fetchall()]
            pairs = list(zip(link_row["fields"] or [], link_row["linked_fields"] or []))
            source_by_linked = {
                linked_name: source_name for source_name, linked_name in pairs
            }
            key: list[str] = []
            for linked_name in key_order:
                source_name = source_by_linked.get(linked_name)
                if source_name is not None and source_name not in key:
                    key.append(source_name)
            for source_name, _linked_name in pairs:
                if source_name not in key:
                    key.append(source_name)
            linked = {
                "name": link_row["name"],
                "dataset_id": link_row["linked_dataset_id"],
                "key": tuple(key),
                "field": LinkedField(
                    dimension["name"], link_row["linked_dataset_id"], tuple(key)
                ),
            }
            dataset_id = link_row["dataset_id"]
        else:
            dataset_ids = {f["dataset_id"] for f in fields}
            if len(dataset_ids) > 1:
                raise ChartDataError("item fields span multiple datasets")
            dataset_id = next(iter(dataset_ids), None)
        if dataset_id is None:
            # field-less item (e.g. a row-count KPI): resolve the dataset via its suggestion
            cur.execute(
                "SELECT dataset_id FROM suggestions WHERE id = %s",
                (item.get("source_suggestion_id"),),
            )
            row = cur.fetchone()
            dataset_id = row["dataset_id"] if row else None
        if dataset_id is None:
            raise ChartDataError(
                "item has no fields or source suggestion to resolve a dataset"
            )

        cur.execute(
            "SELECT id, name, source_id FROM datasets WHERE id = %s", (dataset_id,)
        )
        ds = cur.fetchone()
        if ds is None:
            raise ChartDataError("item dataset no longer exists")
        linked_ds = None
        if linked is not None:
            cur.execute(
                "SELECT id, name, source_id FROM datasets WHERE id = %s",
                (linked["dataset_id"],),
            )
            linked_ds = cur.fetchone()
            if linked_ds is None:
                raise ChartDataError("item fields span multiple datasets")

        cur.execute(
            "SELECT endpoint FROM source_connections WHERE source_id = %s "
            "ORDER BY created_at LIMIT 1",
            (ds["source_id"],),
        )
        conn = cur.fetchone()

        cur.execute(
            "SELECT EXISTS(SELECT 1 FROM ingested_payloads WHERE dataset_id = %s) AS has_rows",
            (dataset_id,),
        )
        has_landed = cur.fetchone()["has_rows"]
        has_linked_landed = None
        if linked is not None:
            cur.execute(
                "SELECT EXISTS(SELECT 1 FROM ingested_payloads WHERE dataset_id = %s) AS has_rows",
                (linked["dataset_id"],),
            )
            has_linked_landed = cur.fetchone()["has_rows"]

        if detail_table.is_table(item):
            return _table_item_data(
                item,
                fields,
                dataset_id,
                ds,
                conn,
                has_landed,
                allow_live_fetch,
                first,
                last,
                compare,
            )

        # withhold outright when ANY referenced field carries an active PII flag
        flag_dataset_ids = [dataset_id]
        if linked is not None:
            flag_dataset_ids.append(linked["dataset_id"])
        cur.execute(
            "SELECT DISTINCT discovered_field_id FROM pii_flags WHERE dataset_id IN %s "
            "AND status IN ('flagged', 'confirmed') AND discovered_field_id IS NOT NULL",
            (tuple(flag_dataset_ids),),
        )
        flagged = {r["discovered_field_id"] for r in cur.fetchall()}
        withheld = sorted(f["name"] for f in fields if f["id"] in flagged)
        if withheld:
            raise ChartDataError(
                "withheld: field(s) "
                + ", ".join(withheld)
                + " carry an active PII flag"
            )

        # Period field for a requested window: the item's own temporal field, else the
        # dataset's first date-typed field in field order that carries no active PII
        # flag.  No such field means the window filters nothing.
        period_field_name: str | None = None
        dataset_fields: list[dict] | None = None
        if first is not None or last is not None:
            temporal_field = next(
                (f for f in fields if f["field_role"] == "temporal"), None
            )
            if temporal_field is not None:
                period_field_name = temporal_field["name"]
            else:
                cur.execute(
                    "SELECT id, name, data_type FROM discovered_fields "
                    "WHERE dataset_id = %s ORDER BY field_position NULLS LAST, name",
                    (dataset_id,),
                )
                dataset_fields = [dict(r) for r in cur.fetchall()]
                for cand in dataset_fields:
                    if cand["data_type"] is None:
                        continue
                    if cand["data_type"].rsplit(".", 1)[-1] not in _DATE_TYPES:
                        continue
                    if cand["id"] in flagged:
                        continue
                    period_field_name = cand["name"]
                    break

        # The field that states the measure's currency, read for a sum or a mean — a
        # count reads what it reads today — out of the dataset's fields in their
        # order; a currency field with an active PII flag is not read at all.
        currency_name: str | None = None
        if agg in ("sum", "avg") and measure is not None:
            if dataset_fields is None:
                cur.execute(
                    "SELECT id, name, data_type FROM discovered_fields "
                    "WHERE dataset_id = %s ORDER BY field_position NULLS LAST, name",
                    (dataset_id,),
                )
                dataset_fields = [dict(r) for r in cur.fetchall()]
            found = currency_field(
                measure["name"],
                [
                    {"name": f["name"], "data_type": f["data_type"]}
                    for f in dataset_fields
                    if f["id"] not in flagged
                ],
            )
            # an axis on the currency field draws one point per currency: its
            # answer carries no breakdown
            # A linked axis is a field of another dataset, so a shared name
            # with the measure's own currency field does not make it that field.
            if found is not None and (
                dimension is None or linked is not None or dimension["name"] != found
            ):
                currency_name = found

    if agg not in ("count", "sum", "avg"):
        raise ChartDataError(f"aggregation '{agg or 'none'}' is not chartable")
    if agg in ("sum", "avg") and measure is None:
        raise ChartDataError(f"aggregation '{agg}' needs a measure field")

    if linked is not None and (not has_landed or not has_linked_landed):
        missing = ds if not has_landed else linked_ds
        raise ChartDataError(
            f"{missing['name']} has no loaded rows yet, and grouping by the "
            f"{dimension['name']} of {linked_ds['name']} needs them"
        )

    period: time_grain.Period | None = None
    period_info: dict | None = None
    if first is not None or last is not None:
        if period_field_name is not None:
            period = time_grain.Period(period_field_name, first, last)
            period_info = {
                "field": period_field_name,
                "from": first.isoformat() if first is not None else None,
                "to": last.isoformat() if last is not None else None,
            }

    # The equal window directly before the requested one: only a single-figure item
    # over a window the calendar can step back from has a comparison to compute.
    compare_previous = compare == "previous"
    prev_period = (
        period.previous()
        if compare_previous and dimension is None and period is not None
        else None
    )
    comparison: dict | None = None

    # LANDED path (#258): when the warehouse HOLDS this dataset's payloads, aggregate the
    # FULL landed data in SQL — no live sample, no fetch. Suppression exclusion happens
    # inside the aggregate_* functions (same key_hash + dataset_id rule, same fail-closed
    # pepper). A temporal axis goes to aggregate_time_series, which charts every calendar
    # period in the span instead of the biggest labels, and reports its grain plus the
    # rows that name no date. An axis-less item goes to aggregate_total — one figure over
    # the same row set an adjacent series aggregates, so the two cannot diverge. Datasets
    # never ingested (no landed rows) fall through to the live-sample path unchanged.
    if has_landed:
        with get_cursor() as cur:
            temporal = dimension is not None and dimension["field_role"] == "temporal"
            if dimension is None:
                agg_result = aggregate_total(
                    cur,
                    dataset_id,
                    agg,
                    measure["name"] if measure else None,
                    period=period,
                )
                value = agg_result["value"]
                # a mean over no number has no honest single point, as on the sample path
                series = (
                    [
                        {
                            "label": item.get("title") or item.get("name") or agg,
                            "value": value,
                        }
                    ]
                    if value is not None
                    else []
                )
                buckets_total = len(series)
                if prev_period is not None:
                    # the same suppression scope the current figure already spans
                    prev_result = aggregate_total(
                        cur,
                        dataset_id,
                        agg,
                        measure["name"] if measure else None,
                        period=prev_period,
                    )
                    comparison = _previous_comparison(
                        prev_period,
                        value,
                        prev_result["value"],
                        prev_result["total_rows"],
                    )
            else:
                measure_name = measure["name"] if measure else None
                dimension_arg = (
                    linked["field"] if linked is not None else dimension["name"]
                )
                if temporal:
                    agg_result = aggregate_time_series(
                        cur,
                        dataset_id,
                        dimension_arg,
                        agg,
                        measure_name,
                        period=period,
                    )
                else:
                    agg_result = aggregate_series(
                        cur,
                        dataset_id,
                        dimension_arg,
                        agg,
                        measure_name,
                        top_n=_MAX_BUCKETS,
                        period=period,
                    )
                series = [
                    {"label": lbl, "value": val} for lbl, val in agg_result["series"]
                ]
                buckets_total = agg_result["buckets_total"]
            landed = {
                "item_id": item["id"],
                "title": item.get("title"),
                "item_type": item.get("item_type"),
                "aggregation": agg,
                "dimension": dimension["name"] if dimension else None,
                "measure": measure["name"] if measure else None,
                # post-suppression by design (same no-telegraph rule as the sample path)
                "sample_size": agg_result["total_rows"],
                "series": series,
                "buckets_total": buckets_total,
                "truncated": buckets_total > len(series),
                "total_rows": agg_result["total_rows"],
                "refreshed_at": agg_result["refreshed_at"],
                "source": "landed",
                "last_load": _last_load(cur, dataset_id),
                "grid_col_span": item.get("grid_col_span"),
                "grid_row_span": item.get("grid_row_span"),
            }
            if linked is not None:
                landed["linked"] = {
                    "name": linked["name"],
                    "dataset": linked_ds["name"],
                    "unlinked_rows": agg_result["unlinked_rows"],
                }
            if currency_name is not None:
                # the same rows the figure aggregates: same window, same rule for
                # erased subjects, same text that is a number
                landed["currencies"] = totals_by_currency(
                    cur,
                    dataset_id,
                    agg,
                    measure["name"],
                    currency_name,
                    period=period,
                )
            if temporal:
                landed["grain"] = agg_result["grain"]
                landed["undated_rows"] = agg_result["undated_rows"]
            if first is not None or last is not None:
                landed["period"] = period_info
            if compare_previous:
                landed["comparison"] = comparison
        return landed

    if not allow_live_fetch:
        raise LiveFetchDisabled(
            "live chart data is disabled (set ENABLE_INAPI_EGRESS=true to enable the "
            "interim in-API egress path)"
        )

    if conn is None or not (conn.get("endpoint") or "").strip():
        raise ChartDataError("source has no source_connections endpoint to fetch from")
    base = conn["endpoint"].rstrip("/")
    url = f"{base}/{urllib.parse.quote(ds['name'])}?$top={_SAMPLE_SIZE}&$format=json"
    try:
        with for_source(ds["source_id"]):
            rows = parse_rows(_fetch_rows(url))
    except Exception:
        # detail stays server-side (mirrors profiling) — no upstream error text to callers
        logger.exception("chart-data fetch failed for dataset %s", ds["name"])
        raise ChartDataError("could not fetch data from the source")

    # RTBF: the suppression list is read AFTER the fetch (matching profiling's ordering) so
    # an erasure committed while the fetch was in flight still applies to this response.
    with get_cursor() as cur:
        cur.execute(
            "SELECT name FROM discovered_fields WHERE dataset_id = %s AND is_key "
            "ORDER BY field_position NULLS LAST, name",
            (dataset_id,),
        )
        key_field_names = [r["name"] for r in cur.fetchall()]
        cur.execute(
            "SELECT key_hash FROM suppression_entries WHERE dataset_id = %s",
            (dataset_id,),
        )
        suppressed = {r["key_hash"] for r in cur.fetchall()}

    # Drop erased subjects from the WHOLE aggregation (see module docstring) — hash only
    # when entries exist; a missing pepper then raises (fail closed) in subject_key_hash.
    if suppressed:
        kept = []
        for r in rows:
            bk = business_key(r, key_field_names)
            if bk is not None and subject_key_hash(dataset_id, bk) in suppressed:
                continue  # erased subject: excluded from the chart entirely
            kept.append(r)
        rows = kept

    # The comparison reads its window out of the same post-suppression sample, before
    # the current window's filter drops the preceding days' rows from it.
    if prev_period is not None:
        previous_rows = [r for r in rows if prev_period.holds(r.get(prev_period.field))]

    # A requested window keeps only the rows whose period field names a date inside it,
    # before any aggregation, so the sample and the landed path count the same rows.
    if period is not None:
        rows = [r for r in rows if period.holds(r.get(period.field))]

    temporal = dimension is not None and dimension["field_role"] == "temporal"
    if temporal:
        # the live sample folds the axis through the same time_grain.points the
        # landed path uses, so both draw the same grain, periods and labels
        samples = [
            (
                time_grain.named_date(r.get(dimension["name"])),
                _numeric(r.get(measure["name"])) if measure else None,
            )
            for r in rows
        ]
        points, grain, undated_rows = time_grain.points(samples, agg, period)
        series = [{"label": lbl, "value": val} for lbl, val in points]
        buckets_total = len(series)
    else:
        pairs, buckets_total = _series(rows, agg, dimension, measure)
        title = item.get("title") or item.get("name") or agg
        series = [
            {"label": title if lbl is None else lbl, "value": val} for lbl, val in pairs
        ]
        if prev_period is not None:
            prev_pairs, _ = _series(previous_rows, agg, None, measure)
            comparison = _previous_comparison(
                prev_period,
                pairs[0][1] if pairs else None,
                prev_pairs[0][1] if prev_pairs else None,
                len(previous_rows),
            )
    answer = {
        "item_id": item["id"],
        "title": item.get("title"),
        "item_type": item.get("item_type"),
        "aggregation": agg,
        "dimension": dimension["name"] if dimension else None,
        "measure": measure["name"] if measure else None,
        # post-suppression by design: never telegraphs how many rows were erased
        "sample_size": len(rows),
        "series": series,
        "buckets_total": buckets_total,
        "truncated": buckets_total > len(series),
        "grid_col_span": item.get("grid_col_span"),
        "grid_row_span": item.get("grid_row_span"),
    }
    if currency_name is not None:
        # the same rows the figure aggregates: post-suppression, post-window
        answer["currencies"] = _currencies(rows, agg, measure["name"], currency_name)
    if temporal:
        answer["grain"] = grain
        answer["undated_rows"] = undated_rows
    if first is not None or last is not None:
        answer["period"] = period_info
    if compare_previous:
        answer["comparison"] = comparison
    return answer
