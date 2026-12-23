"""Detail-table answers for dashboard items.

A table tile shows rows, not a series: its display fields are the columns,
and its rows are the newest ones, each a list of cells in column order.
"""

import json
import math
from datetime import date, datetime

from app.dashboard.chart_edit import _ACTIVE_FLAG_STATUSES, field_kind
from app.ingest import time_grain

ROWS = 50

_CELL_MAX = 120


def is_table(item) -> bool:
    """Whether *item* is a table: its type is ``table`` and its aggregation
    is ``none`` or empty."""
    if not isinstance(item, dict):
        return False
    aggregation = item.get("aggregation")
    return item.get("item_type") == "table" and (
        aggregation is None or str(aggregation).strip().lower() in ("", "none")
    )


def _name(entry) -> str:
    if isinstance(entry, dict):
        return str(entry.get("name") or entry.get("field_name") or "")
    if isinstance(entry, (list, tuple)):
        return str(entry[0]) if entry else ""
    return str(entry)


def _kind(entry) -> str:
    if isinstance(entry, dict):
        if entry.get("data_type") is not None:
            return field_kind(entry.get("data_type"))
        if isinstance(entry.get("kind"), str) and entry.get("kind"):
            return entry["kind"]
        return "other"
    if isinstance(entry, (list, tuple)) and len(entry) > 1:
        second = entry[1]
        if isinstance(second, str) and second in ("number", "date", "text", "other"):
            return second
        return field_kind(second if isinstance(second, str) else None)
    return "other"


def _column(entry) -> dict:
    return {"name": _name(entry), "kind": _kind(entry)}


def _truncate(text: str) -> str:
    if len(text) > _CELL_MAX:
        return text[: _CELL_MAX - 1] + "…"
    return text


def _cell(value, kind: str):
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else json.dumps(value)
    if isinstance(value, str):
        text = value
        if kind == "date":
            moment = time_grain.named_moment(text)
            if moment is not None:
                text = moment
        return _truncate(text)
    if isinstance(value, (dict, list, tuple, set)):
        try:
            text = json.dumps(value, default=str)
        except (TypeError, ValueError):
            text = str(value)
        return _truncate(text)
    if isinstance(value, (datetime, date)):
        if kind == "date":
            moment = time_grain.named_moment(value)
            if moment is not None:
                return moment
        return _truncate(str(value))
    return _truncate(str(value))


def answer(item, shown, withheld, rows, total_rows, date_field) -> dict:
    """The answer over *rows*, the newest of *total_rows* rows.

    *shown* is the item's display fields in column order and *rows* each a
    list of values in that order; every value becomes a cell by ``_cell``.
    *withheld* names the display fields left out for an active PII flag, and
    *date_field* names the field the rows order by, or None when they do
    not.

    When *shown* names a dataset, the active PII flags are re-read before
    any cell is made, so a flag committed while the rows were fetched
    leaves its column out, by name, instead of surfacing its values.
    """
    shown_entries = list(shown or [])
    withheld_list = list(withheld or [])
    keep_indices = list(range(len(shown_entries)))
    dataset_ids = {
        entry["dataset_id"]
        for entry in shown_entries
        if isinstance(entry, dict) and entry.get("dataset_id")
    }
    if len(dataset_ids) == 1:
        from app.db.connection import get_cursor

        with get_cursor() as cur:
            cur.execute(
                "SELECT DISTINCT discovered_field_id FROM pii_flags "
                "WHERE dataset_id = %s AND status IN %s "
                "AND discovered_field_id IS NOT NULL",
                (next(iter(dataset_ids)), _ACTIVE_FLAG_STATUSES),
            )
            flagged_ids = {row["discovered_field_id"] for row in cur.fetchall()}
        if flagged_ids:
            kept_entries = []
            kept_indices = []
            for index, entry in enumerate(shown_entries):
                entry_id = entry.get("id") if isinstance(entry, dict) else None
                if entry_id in flagged_ids:
                    name = _name(entry)
                    if name not in withheld_list:
                        withheld_list.append(name)
                else:
                    kept_entries.append(entry)
                    kept_indices.append(index)
            shown_entries = kept_entries
            keep_indices = kept_indices
    columns = [_column(entry) for entry in shown_entries]
    formatted_rows = []
    for row in rows or []:
        if isinstance(row, dict):
            values = [row.get(column["name"]) for column in columns]
        elif isinstance(row, (list, tuple)):
            values = [
                row[index] if index < len(row) else None for index in keep_indices
            ]
        else:
            values = [row]
        formatted_rows.append(
            [
                _cell(values[index] if index < len(values) else None, column["kind"])
                for index, column in enumerate(columns)
            ]
        )
    return {
        "item_id": item.get("id") if isinstance(item, dict) else None,
        "title": item.get("title") if isinstance(item, dict) else None,
        "item_type": item.get("item_type") if isinstance(item, dict) else None,
        "aggregation": "none",
        "dimension": None,
        "measure": None,
        "sample_size": total_rows,
        "series": [],
        "buckets_total": 0,
        "truncated": total_rows > len(formatted_rows),
        "grid_col_span": item.get("grid_col_span") if isinstance(item, dict) else None,
        "grid_row_span": item.get("grid_row_span") if isinstance(item, dict) else None,
        "columns": columns,
        "rows": formatted_rows,
        "withheld_columns": withheld_list,
        "sorted_by": date_field if date_field else None,
    }


def newest_of(rows, shown, date_field) -> list:
    """The first ``ROWS`` of a live sample's *rows*, in column order.

    Each returned row is a list of cells in the order of *shown*.  With a
    *date_field*, the rows order by the day that field names, latest first,
    rows naming no date last, rows of one day keeping the source's order;
    without one, every row keeps the source's order.
    """
    names = [_name(entry) for entry in shown or []]
    columns = [_column(entry) for entry in shown or []]
    decorated = []
    for index, row in enumerate(rows or []):
        if isinstance(row, dict):
            values = [row.get(name) for name in names]
            raw_date = row.get(date_field) if date_field else None
        elif isinstance(row, (list, tuple)):
            values = list(row)
            raw_date = None
            if date_field and date_field in names:
                position = names.index(date_field)
                if position < len(values):
                    raw_date = values[position]
        else:
            values = [row]
            raw_date = None
        day = time_grain.named_date(raw_date) if date_field else None
        decorated.append((day, index, values))
    if date_field:
        decorated.sort(
            key=lambda entry: (
                entry[0] is None,
                -entry[0].toordinal() if entry[0] is not None else 0,
            )
        )
    selected = decorated[:ROWS]
    return [
        [
            _cell(values[index] if index < len(values) else None, column["kind"])
            for index, column in enumerate(columns)
        ]
        for _, _, values in selected
    ]
