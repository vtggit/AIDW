"""Proof for issue #1069 — the database adds up the time series.

One test against the test database: the series is summed where the rows live — the
cursor sees one row per named day and one for every row that names no date, however
many rows are landed, and no payload — and the figures answer as the row-level parser
does: the same dates, the same numbers (a measure is a number when aggregate_series
takes it for one, and only then), an average that means the rows, and a suppressed
subject in no figure.
"""

import uuid
from datetime import datetime, timezone

import pytest

from app.db.connection import get_cursor
from app.governance.hashing import subject_key_hash
from app.ingest.landing import aggregate_series, aggregate_time_series, upsert_payloads
from tests.test_dashboard_item_data import _dataset_id, _discover

_PEPPER = "time-series-proof-pepper"

# The fifth day of the landing: the OData V2 rows live on it.
_DAY5 = datetime(2026, 11, 5, tzinfo=timezone.utc)
_DAY5_MS = int(_DAY5.timestamp() * 1000)


class _CountingCursor:
    """A cursor that counts the rows it hands over; the rest passes through."""

    def __init__(self, wrapped):
        self._wrapped = wrapped
        self.rows_handed_over = 0

    def execute(self, query, params=None):
        return self._wrapped.execute(query, params)

    def fetchall(self):
        rows = self._wrapped.fetchall()
        self.rows_handed_over += len(rows)
        return rows

    def fetchone(self):
        row = self._wrapped.fetchone()
        if row is not None:
            self.rows_handed_over += 1
        return row


def _row(key: str, order_date: object, freight: object) -> dict:
    return {
        "business_key": key,
        "payload": {"OrderDate": order_date, "Freight": freight, "ShipCountry": "USA"},
    }


def _land(ds: str, rows: list[dict]) -> None:
    """Replace this dataset's landed rows, so each case stands on its own."""
    with get_cursor() as cur:
        cur.execute("DELETE FROM ingested_payloads WHERE dataset_id = %s", (ds,))
        upsert_payloads(cur, ds, rows)


def _single_point(ds: str, value: object, expected_day: str) -> None:
    """One landed row: its value sits in the one point of the day it names."""
    _land(ds, [_row("one", value, 1)])
    with get_cursor() as cur:
        result = aggregate_time_series(cur, ds, "OrderDate", "count")
    assert result["series"] == [[expected_day, 1]], repr(value)
    assert result["grain"] == "day"
    assert result["total_rows"] == 1 and result["undated_rows"] == 0


def _no_point(ds: str, value: object) -> None:
    """One landed row: its value names no date, so it is counted, never charted."""
    _land(ds, [_row("one", value, 1)])
    with get_cursor() as cur:
        result = aggregate_time_series(cur, ds, "OrderDate", "count")
    assert result["series"] == [], repr(value)
    assert result["grain"] is None
    assert result["total_rows"] == 1 and result["undated_rows"] == 1


def test_issue1069_freeform(client, admin_headers, monkeypatch):
    sid = _discover(client, admin_headers, monkeypatch)
    ds = _dataset_id(sid)

    # ------------------------------------------- two thousand seven hundred rows
    # 1,200 ISO date-times, each with a time of its own, on three days; 1,200 OData V2
    # dates, each with a time of its own, on the fifth day; 300 texts that are no date,
    # each a different one.  Every freight is 1, so the sums are the row counts.
    rows = [
        _row(f"iso{day_index * 400 + i}", f"{day}T{i // 60:02d}:{i % 60:02d}", 1)
        for day_index, day in enumerate(("2026-11-01", "2026-11-02", "2026-11-03"))
        for i in range(400)
    ]
    rows += [_row(f"v2{i}", f"/Date({_DAY5_MS + i})/", 1) for i in range(1200)]
    rows += [_row(f"ud{i}", f"no date {i}", 1) for i in range(300)]
    assert len(rows) == 2700
    _land(ds, rows)

    # The cursor counts what the database hands over: one row per named day and one for
    # the rows that name no date — 2,700 rows landed, at most ten handed over.
    with get_cursor() as cur:
        counter = _CountingCursor(cur)
        result = aggregate_time_series(
            counter, ds, "OrderDate", "sum", measure="Freight"
        )
    assert counter.rows_handed_over <= 10
    assert result["grain"] == "day"
    assert result["series"] == [
        ["2026-11-01", 400],
        ["2026-11-02", 400],
        ["2026-11-03", 400],
        ["2026-11-04", 0],  # the fourth day: a gap the axis still draws
        ["2026-11-05", 1200],
    ]
    assert result["total_rows"] == 2700
    assert result["undated_rows"] == 300
    assert result["buckets_total"] == 5
    assert result["refreshed_at"] is not None
    datetime.fromisoformat(result["refreshed_at"])

    # ------------------------------------------------- one row at a time, in a point
    # 2026-11-04, with and without spaces around it.
    _single_point(ds, "2026-11-04", "2026-11-04")
    _single_point(ds, " 2026-11-04 ", "2026-11-04")
    # Date-times with T or a space, with and without seconds.
    _single_point(ds, "2026-11-04T10:20:30", "2026-11-04")
    _single_point(ds, "2026-11-04T10:20", "2026-11-04")
    _single_point(ds, "2026-11-04 10:20:30", "2026-11-04")
    _single_point(ds, "2026-11-04 10:20", "2026-11-04")
    # ... with the offsets Z, -05:00 and +0930: the day is the one printed.
    _single_point(ds, "2026-11-04T10:20:30Z", "2026-11-04")
    _single_point(ds, "2026-11-04T10:20:30-05:00", "2026-11-04")
    _single_point(ds, "2026-11-04T10:20:30+0930", "2026-11-04")
    # 29 February 2024: the leap day the calendar allows.
    _single_point(ds, "2024-02-29", "2024-02-29")
    # V2 dates: the last millisecond of a day, midnight with +0000, and -1, which is the
    # last day of 1969.
    _single_point(ds, f"/Date({_DAY5_MS + 86_399_999})/", "2026-11-05")
    _single_point(ds, f"/Date({_DAY5_MS}+0000)/", "2026-11-05")
    _single_point(ds, "/Date(-1)/", "1969-12-31")
    # The first and the last day allowed, in 1901 and 2199.
    _single_point(ds, "1901-01-01", "1901-01-01")
    _single_point(ds, "2199-12-31", "2199-12-31")

    # ----------------------------------------------- one row at a time, in no point
    _no_point(ds, None)  # null
    _no_point(ds, "")  # an empty string
    _no_point(ds, "soon")
    _no_point(ds, "2026-02-30")  # 30 February
    _no_point(ds, "2026-13-01")  # month 13
    _no_point(ds, "2026-11-04T25:00:00")  # 25 o'clock
    _no_point(ds, "2026-11-04 trailing text")  # text after a date
    _no_point(ds, "/Date(1764460800000)/ Nov-2025")  # ... or after a V2 date
    _no_point(ds, "/Date(99999999999999999)/")  # a V2 date beyond the calendar
    _no_point(ds, "0001-01-01")  # 1 January of the year 1
    _no_point(ds, "1900-12-31")  # the last day of 1900
    _no_point(ds, "9999-12-31")  # 31 December 9999
    _no_point(ds, 20261104)  # a number
    _no_point(ds, True)  # true
    _no_point(ds, ["2026-11-04"])  # a list

    # ------------------------------------------------------------------ the numbers
    # A measure is a number when aggregate_series takes it for one, and only then:
    # 4.5 + "4.5" + "-2" + 1000 + "1e3" join the sum, the rest join no figure, and every row
    # is still counted.
    _land(
        ds,
        [
            _row("n1", "2026-11-01", 4.5),
            _row("n2", "2026-11-01", "4.5"),
            _row("n3", "2026-11-01", "-2"),
            _row("n4", "2026-11-02", 1000),
            _row("n5", "2026-11-03", "1e3"),
            _row("n6", "2026-11-03", " 7 "),
            _row("n7", "2026-11-03", "+5"),
            _row("n8", "2026-11-03", "NaN"),
            _row("n9", "2026-11-03", "INF"),
            _row("n10", "2026-11-03", "n/a"),
            _row("n11", "2026-11-03", ""),
            _row("n12", "2026-11-03", None),
            _row("n13", "2026-11-03", True),
        ],
    )
    with get_cursor() as cur:
        over_time = aggregate_time_series(
            cur, ds, "OrderDate", "sum", measure="Freight"
        )
        across = aggregate_series(cur, ds, "ShipCountry", "sum", measure="Freight")
    assert over_time["series"] == [
        ["2026-11-01", 7.0],
        ["2026-11-02", 1000.0],
        ["2026-11-03", 1000.0],
    ]
    assert over_time["total_rows"] == 13 and over_time["undated_rows"] == 0
    assert sum(point[1] for point in over_time["series"]) == 2007.0
    # ... and aggregate_series over the same rows answers the same total.
    assert across["series"] == [["USA", 2007.0]]
    assert across["total_rows"] == 13

    # ----------------------------------------------------------------- an average
    # Day by day, an average is the mean of the day's rows that hold a number; the row
    # without one is still counted, and its day draws no mean.
    _land(
        ds,
        [
            _row("a1", "2026-12-01", 10),
            _row("a2", "2026-12-01", 20),
            _row("a3", "2026-12-02", 100),
            _row("a4", "2026-12-03", None),
        ],
    )
    with get_cursor() as cur:
        by_day = aggregate_time_series(cur, ds, "OrderDate", "avg", measure="Freight")
    assert by_day["series"] == [
        ["2026-12-01", 15.0],
        ["2026-12-02", 100.0],
        ["2026-12-03", None],
    ]
    assert by_day["total_rows"] == 4 and by_day["undated_rows"] == 0

    # ... and a period of several days is the mean of the rows that hold a number in it,
    # not the mean of the days: (10 + 20 + 100) / 3, not (15 + 100) / 2.
    _land(
        ds,
        [
            _row("a1", "2026-12-01", 10),
            _row("a2", "2026-12-01", 20),
            _row("a3", "2026-12-02", 100),
            _row("a0", "2026-02-15", 5),  # anchors the other end of the axis
        ],
    )
    with get_cursor() as cur:
        by_month = aggregate_time_series(cur, ds, "OrderDate", "avg", measure="Freight")
    assert by_month["grain"] == "month"
    months = {point[0]: point[1] for point in by_month["series"]}
    assert months["2026-02"] == 5.0
    assert months["2026-12"] == 43.3333
    assert months["2026-07"] is None  # a month without a number draws no mean

    # ------------------------------------------------- a suppressed subject's row
    monkeypatch.setenv("AIDW_SUPPRESSION_PEPPER", _PEPPER)
    _land(
        ds,
        [
            _row("p1", "2026-05-01", 10),
            _row("p2", "2026-05-02", 20),
            _row("p3", "2026-05-03", 30),
        ],
    )
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO suppression_entries (id, name, key_hash, dataset_id, "
            "created_at, updated_at) VALUES (%s, 'erased', %s, %s, NOW(), NOW())",
            (uuid.uuid4().hex, subject_key_hash(ds, "p3"), ds),
        )
        summed = aggregate_time_series(cur, ds, "OrderDate", "sum", measure="Freight")
        counted = aggregate_time_series(cur, ds, "OrderDate", "count")
    # In no figure at all: not in a point, not in the rows, and its day ends the axis.
    assert summed["series"] == [["2026-05-01", 10.0], ["2026-05-02", 20.0]]
    assert summed["total_rows"] == 2 and summed["undated_rows"] == 0
    assert counted["total_rows"] == 2
    assert counted["series"] == [["2026-05-01", 1], ["2026-05-02", 1]]
    with get_cursor() as cur:
        cur.execute("DELETE FROM suppression_entries WHERE dataset_id = %s", (ds,))

    # ------------------------------------------------------ an unknown aggregation
    with get_cursor() as cur, pytest.raises(ValueError):
        aggregate_time_series(cur, ds, "OrderDate", "median")
