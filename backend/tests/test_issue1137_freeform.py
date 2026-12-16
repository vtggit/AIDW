"""Proof for issue #1137 — the window dates the rows where they are added up.

One test against the test database.  Ten rows land in one dataset with the date shapes a
requested window meets: the first day of a closed March 2026, an offset date-time inside
it, the OData V2 ``/Date(ms)/`` form on its last day, a date padded with spaces, a row
before it, a row after it (the newest), no date, the ``0001-01-01`` placeholder, and the
text ``soon``; one row inside the window holds a measure that is no number.

Read through a cursor that records each statement with its parameters, the three landing
aggregates answer March in ONE pass: the statement that adds the rows up is the one that
dates each row, so no statement returns row ids to Python or binds a list of them, and a
window costs two dates however many rows it holds.  The plan of those statements strips a
row's text once.  The figures, the window's ends, a window open at its start, one that holds
no row, no window at all and a suppressed subject all answer as they did — and
``refreshed_at`` still marks the newest row, which lies outside every window.
"""

import uuid
from datetime import date

from app.db.connection import get_cursor
from app.governance.hashing import subject_key_hash
from app.ingest import landing, time_grain
from app.ingest.landing import (
    aggregate_series,
    aggregate_time_series,
    aggregate_total,
    upsert_payloads,
)
from tests.test_dashboard_item_data import _dataset_id, _discover

_PEPPER = "one-pass-proof-pepper"

# (business_key, OrderDate, Freight, ShipCountry, ingested_at)
# o1..o5 fall inside the closed March 2026 window: 5 rows, 4 of them holding a number
# (10 + 20 + 30 + 5 = 65, mean 16.25) split France 30 / UK 20 / USA 15.  o2 is the subject
# the last case erases, and o7 is the newest row — outside every window below.
_ROWS = [
    ("o1", "2026-03-01", 10.0, "USA", "2026-03-01T00:00:00+00:00"),
    ("o2", "2026-03-20T14:30:00+02:00", 20.0, "UK", "2026-03-20T00:00:00+00:00"),
    ("o3", "/Date(1774958400000)/", 30.0, "France", "2026-03-31T00:00:00+00:00"),
    ("o4", "  2026-03-15  ", 5.0, "USA", "2026-03-15T00:00:00+00:00"),
    ("o5", "2026-03-10", "n/a", "UK", "2026-03-10T00:00:00+00:00"),
    ("o6", "2026-02-10", 40.0, "USA", "2026-02-10T00:00:00+00:00"),
    ("o7", "2026-04-02", 50.0, "UK", "2026-04-02T00:00:00+00:00"),
    ("o8", None, 60.0, "France", "2026-03-05T00:00:00+00:00"),
    ("o9", "0001-01-01T00:00:00", 70.0, "USA", "2026-03-06T00:00:00+00:00"),
    ("o10", "soon", 80.0, "UK", "2026-03-07T00:00:00+00:00"),
]
NEWEST_REFRESHED = "2026-04-02T00:00:00+00:00"

MARCH = time_grain.Period("OrderDate", date(2026, 3, 1), date(2026, 3, 31))
OPEN_START = time_grain.Period("OrderDate", None, date(2026, 3, 31))
EMPTY = time_grain.Period("OrderDate", date(2027, 1, 1), date(2027, 1, 31))

# What one call binds is its statements' own shape: the window two dates, the measure its
# extraction, the scope the dataset — never one more parameter per row a window holds, so a
# period over 100,000 rows stays far from PostgreSQL's 65,535 bind-parameter limit.
_MAX_BINDS = 32

# What one call hands over is a figure per bucket, per day and per refresh — never a row.
_MAX_ROWS = 40

# The days of March that hold a row.
_MARCH_DAYS = ["2026-03-01", "2026-03-10", "2026-03-15", "2026-03-20", "2026-03-31"]


class _RecordingCursor:
    """A cursor that keeps every statement it runs, with its parameters.

    It counts the rows it hands over too; everything else passes through to the cursor
    it wraps.
    """

    def __init__(self, wrapped):
        self._wrapped = wrapped
        self.calls: list[tuple[str, object]] = []
        self.rows = 0

    def execute(self, query, params=None):
        self.calls.append((query, params))
        return self._wrapped.execute(query, params)

    def fetchall(self):
        rows = self._wrapped.fetchall()
        self.rows += len(rows)
        return rows

    def fetchone(self):
        row = self._wrapped.fetchone()
        if row is not None:
            self.rows += 1
        return row


def _land(ds: str) -> None:
    """Replace this dataset's landed rows, the newest one outside every window."""
    with get_cursor() as cur:
        cur.execute("DELETE FROM ingested_payloads WHERE dataset_id = %s", (ds,))
        upsert_payloads(
            cur,
            ds,
            [
                {
                    "business_key": key,
                    "payload": {
                        "OrderId": key,
                        "OrderDate": day,
                        "Freight": freight,
                        "ShipCountry": country,
                    },
                }
                for key, day, freight, country, _ingested in _ROWS
            ],
        )
        for key, _day, _freight, _country, ingested in _ROWS:
            cur.execute(
                "UPDATE ingested_payloads SET ingested_at = %s "
                "WHERE dataset_id = %s AND business_key = %s",
                (ingested, ds, key),
            )


def _run(fn, *args, **kwargs):
    """One call over the landed rows: its answer, its statements, its rows handed over."""
    with get_cursor() as cur:
        recorder = _RecordingCursor(cur)
        answer = fn(recorder, *args, **kwargs)
    return answer, list(recorder.calls), recorder.rows


def _assert_one_pass(calls, rows, window):
    """The window is a date predicate of the statement that adds rows up, not an id list.

    No statement binds a list or a tuple, so what a call binds is its statements' own size
    however many rows the window holds.  A statement that binds an end of the window is one
    that adds rows up — none of them returns the window's row ids — and some statement binds
    the window.  Together the call hands over figures, never a row.
    """
    first, last = window
    binds_window = 0
    for query, params in calls:
        values = list(params or [])
        assert not any(isinstance(v, (list, tuple)) for v in values), query
        assert len(values) <= _MAX_BINDS, query
        assert query.count("%s") <= _MAX_BINDS, query
        if first in values or last in values:
            adds_rows_up = any(fn in query for fn in ("COUNT(", "SUM(", "AVG("))
            assert adds_rows_up, f"a window end binds a statement of its own: {query}"
        if first in values and last in values:
            binds_window += 1
    assert binds_window, f"no statement binds the window: {calls}"
    assert rows <= _MAX_ROWS, f"the call handed over {rows} rows"


def _assert_stripped_once(calls):
    """A plan strips a row's text at most once per strip its statement writes."""
    with get_cursor() as cur:
        for query, params in calls:
            cur.execute("EXPLAIN (VERBOSE, COSTS OFF) " + query, params)
            plan = "\n".join(list(row.values())[0] for row in cur.fetchall())
            written = query.upper().count("REGEXP_REPLACE(")
            planned = plan.upper().count("REGEXP_REPLACE(")
            assert planned <= written, query


def test_issue1137_freeform(client, admin_headers, monkeypatch):
    sid = _discover(client, admin_headers, monkeypatch)
    ds = _dataset_id(sid)
    _land(ds)

    # The row ids of a window never leave the database: no helper hands them back.
    assert not hasattr(landing, "_period_row_ids")

    # ------------------------------------------------------------------ March 2026
    # The count, the sum and the mean of the window, and the categories it splits into:
    # one pass over the rows, each dated by the statement that adds them up.
    counted, march_calls, march_rows = _run(aggregate_total, ds, "count", period=MARCH)
    assert counted == {
        "value": 5,
        "total_rows": 5,
        "refreshed_at": NEWEST_REFRESHED,
    }
    summed, summed_calls, summed_rows = _run(
        aggregate_total, ds, "sum", measure="Freight", period=MARCH
    )
    assert summed == {
        "value": 65.0,
        "total_rows": 5,
        "refreshed_at": NEWEST_REFRESHED,
    }
    # The row whose measure is 'n/a' is a row and not a number: 65 over 4 of them.
    averaged, averaged_calls, averaged_rows = _run(
        aggregate_total, ds, "avg", measure="Freight", period=MARCH
    )
    assert averaged == {
        "value": 16.25,
        "total_rows": 5,
        "refreshed_at": NEWEST_REFRESHED,
    }
    by_country, country_calls, country_rows = _run(
        aggregate_series, ds, "ShipCountry", "sum", measure="Freight", period=MARCH
    )
    assert by_country["series"] == [["France", 30.0], ["UK", 20.0], ["USA", 15.0]]
    assert by_country["total_rows"] == 5 and by_country["buckets_total"] == 3
    assert by_country["refreshed_at"] == NEWEST_REFRESHED

    # The time chart spans the window: 31 days with a row on each of 1, 10, 15, 20 and 31
    # March.  Its rows are the window's, so it has no undated row: the placeholder, the
    # missing date and the prose are outside the window, and the date past its end is not
    # counted as undated either.
    over_time, time_calls, time_rows = _run(
        aggregate_time_series, ds, "OrderDate", "count", period=MARCH
    )
    assert over_time["grain"] == "day"
    assert over_time["undated_rows"] == 0
    assert over_time["total_rows"] == 5 and over_time["buckets_total"] == 31
    assert over_time["refreshed_at"] == NEWEST_REFRESHED
    charted = {point[0]: point[1] for point in over_time["series"]}
    assert len(charted) == 31
    assert [day for day, rows in charted.items() if rows] == _MARCH_DAYS
    assert all(rows == 1 for rows in charted.values() if rows)

    for calls, rows in (
        (march_calls, march_rows),
        (summed_calls, summed_rows),
        (averaged_calls, averaged_rows),
        (country_calls, country_rows),
        (time_calls, time_rows),
    ):
        _assert_one_pass(calls, rows, MARCH.bounds())
        _assert_stripped_once(calls)

    # -------------------------------------------------- a window open at its start
    # The open end reaches the calendar's edge, and still the placeholder date, the
    # missing one and the prose stay out.
    open_start, open_calls, open_rows = _run(
        aggregate_total, ds, "count", period=OPEN_START
    )
    assert open_start == {
        "value": 6,
        "total_rows": 6,
        "refreshed_at": NEWEST_REFRESHED,
    }
    open_chart, open_chart_calls, open_chart_rows = _run(
        aggregate_time_series, ds, "OrderDate", "count", period=OPEN_START
    )
    assert open_chart["total_rows"] == 6 and open_chart["undated_rows"] == 0
    for calls, rows in ((open_calls, open_rows), (open_chart_calls, open_chart_rows)):
        _assert_one_pass(calls, rows, OPEN_START.bounds())
        _assert_stripped_once(calls)

    # ------------------------------------------------ January 2027, which holds none
    # The refresh query still runs, and every answer is empty rather than the older rows'.
    empty_count, _, _ = _run(aggregate_total, ds, "count", period=EMPTY)
    assert empty_count == {
        "value": 0,
        "total_rows": 0,
        "refreshed_at": NEWEST_REFRESHED,
    }
    empty_sum, _, _ = _run(aggregate_total, ds, "sum", measure="Freight", period=EMPTY)
    assert empty_sum == {
        "value": 0.0,
        "total_rows": 0,
        "refreshed_at": NEWEST_REFRESHED,
    }
    empty_mean, _, _ = _run(aggregate_total, ds, "avg", measure="Freight", period=EMPTY)
    assert empty_mean == {
        "value": None,
        "total_rows": 0,
        "refreshed_at": NEWEST_REFRESHED,
    }
    empty_series, _, _ = _run(
        aggregate_series, ds, "ShipCountry", "sum", measure="Freight", period=EMPTY
    )
    assert empty_series == {
        "series": [],
        "total_rows": 0,
        "buckets_total": 0,
        "refreshed_at": NEWEST_REFRESHED,
    }
    empty_chart, empty_chart_calls, empty_chart_rows = _run(
        aggregate_time_series, ds, "OrderDate", "count", period=EMPTY
    )
    assert empty_chart == {
        "series": [],
        "total_rows": 0,
        "buckets_total": 0,
        "refreshed_at": NEWEST_REFRESHED,
        "grain": None,
        "undated_rows": 0,
    }
    refreshed_by = [q for q, _p in empty_chart_calls if "MAX(ingested_at)" in q]
    assert refreshed_by, "an empty window answers without the refresh query"
    _assert_one_pass(empty_chart_calls, empty_chart_rows, EMPTY.bounds())
    _assert_stripped_once(empty_chart_calls)

    # ------------------------------------------------------------------- no window
    # Every landed row counts, the ones naming no date counted and never charted.
    everything, _, _ = _run(aggregate_total, ds, "count")
    assert everything == {
        "value": 10,
        "total_rows": 10,
        "refreshed_at": NEWEST_REFRESHED,
    }
    plain_chart, plain_chart_calls, _ = _run(
        aggregate_time_series, ds, "OrderDate", "count"
    )
    assert plain_chart["total_rows"] == 10
    assert plain_chart["undated_rows"] == 3  # no date, the placeholder, and prose
    assert sum(point[1] for point in plain_chart["series"]) == 7
    _assert_stripped_once(plain_chart_calls)

    # ------------------------------------------------------- one subject suppressed
    # The scope stays while the window moves: the erased subject is in no March figure,
    # and its country keeps the row that is left, which holds no number.
    monkeypatch.setenv("AIDW_SUPPRESSION_PEPPER", _PEPPER)
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO suppression_entries (id, name, key_hash, dataset_id, "
            "created_at, updated_at) VALUES (%s, 'erased', %s, %s, NOW(), NOW())",
            (uuid.uuid4().hex, subject_key_hash(ds, "o2"), ds),
        )
    try:
        suppressed, _, _ = _run(aggregate_total, ds, "count", period=MARCH)
        assert suppressed["value"] == 4 and suppressed["total_rows"] == 4
        suppressed_sum, suppressed_calls, _ = _run(
            aggregate_total, ds, "sum", measure="Freight", period=MARCH
        )
        assert suppressed_sum == {
            "value": 45.0,
            "total_rows": 4,
            "refreshed_at": NEWEST_REFRESHED,
        }
        # The scope narrows with an id list of its own; the window still dates rows
        # inside the statement that adds them up, its text stripped once.
        _assert_stripped_once(suppressed_calls)
        suppressed_mean, _, _ = _run(
            aggregate_total, ds, "avg", measure="Freight", period=MARCH
        )
        assert suppressed_mean["value"] == 15.0
        suppressed_country, _, _ = _run(
            aggregate_series,
            ds,
            "ShipCountry",
            "sum",
            measure="Freight",
            period=MARCH,
        )
        assert suppressed_country["series"] == [
            ["France", 30.0],
            ["USA", 15.0],
            ["UK", 0.0],
        ]
        assert suppressed_country["total_rows"] == 4
    finally:
        with get_cursor() as cur:
            cur.execute("DELETE FROM suppression_entries WHERE dataset_id = %s", (ds,))
