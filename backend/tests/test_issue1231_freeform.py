"""Proof for issue #1231 — landed payloads are opened once, and stored inline.

One test against the test database.  Sixty rows each carry a text of
12,000 random letters and digits beside their fields, so no row fits a
page and PostgreSQL fetches its pieces every time it is opened.  Every
statement over ``ingested_payloads`` is run under ``EXPLAIN (ANALYZE,
BUFFERS, FORMAT JSON)`` first, with ``work_mem`` at 64kB and hash
aggregation off, and the top node's shared hit and read blocks are
counted against the pages of reading one field from every row.  The
figures, a link, and a table answer as they should and stay close to
that measure; the storage migration toasts rows while downgraded and
holds them inline at head.  The table's statistics are gathered once
the rows are in, so the plans come from these rows and not from rows
an earlier test left.
"""

import os
import random
import string
import subprocess
import sys
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import psycopg2
import psycopg2.extras
import pytest

from app.db.connection import get_connection_params, get_cursor
from app.ingest import time_grain
from app.ingest.landing import (
    LinkedField,
    aggregate_series,
    aggregate_time_series,
    aggregate_total,
    newest_rows,
    totals_by_currency,
    upsert_payloads,
)

_PARENT_REVISION = "0123_item_field_link"
_MEASURE_SQL = (
    "SELECT COUNT(payload->>'No') FROM ingested_payloads WHERE dataset_id = %s"
)


def _rid():
    return uuid.uuid4().hex


def _exec(sql, params=None):
    with get_cursor() as cur:
        cur.execute(sql, params)


def _make_dataset(name):
    dataset_id = _rid()
    _exec("INSERT INTO datasets (id, name) VALUES (%s, %s)", (dataset_id, name))
    return dataset_id


def _alembic(*args):
    """Run an alembic command against the test database."""
    backend_dir = Path(__file__).resolve().parents[1]
    env = {**os.environ, "DB_NAME": "aicrm_test_db"}
    subprocess.run(
        [
            sys.executable,
            "-m",
            "alembic",
            "-c",
            str(backend_dir / "alembic.ini"),
            *args,
        ],
        cwd=backend_dir,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )


def _explain_buffers(sql, params=None):
    """(shared hit + read blocks, temp written blocks) of one statement."""
    conn = psycopg2.connect(**get_connection_params())
    try:
        with conn.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
            cur.execute("SET LOCAL work_mem = '64kB'")
            cur.execute("SET LOCAL enable_hashagg = off")
            cur.execute("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + sql, params)
            plan = cur.fetchone()["QUERY PLAN"][0]
        conn.commit()
    finally:
        conn.close()
    top = plan["Plan"]
    return (
        top.get("Shared Hit Blocks", 0) + top.get("Shared Read Blocks", 0),
        top.get("Temp Written Blocks", 0),
    )


class _ExplainingCursor:
    """A cursor that explains every statement over ``ingested_payloads`` first."""

    def __init__(self, wrapped):
        self._wrapped = wrapped
        self.hit_read = 0
        self.temp_written = 0

    def execute(self, query, params=None):
        if (
            isinstance(query, str)
            and query.strip().upper().startswith("SELECT")
            and "ingested_payloads" in query
        ):
            blocks, temp = _explain_buffers(query, params)
            self.hit_read += blocks
            self.temp_written += temp
        return self._wrapped.execute(query, params)

    def fetchall(self):
        return self._wrapped.fetchall()

    def fetchone(self):
        return self._wrapped.fetchone()


def _run_measured(fn, *args, **kwargs):
    with get_cursor() as cur:
        cursor = _ExplainingCursor(cur)
        answer = fn(cursor, *args, **kwargs)
        return answer, cursor.hit_read, cursor.temp_written


def _assert_within(hit_read, temp_written, measure, factor, label):
    assert temp_written == 0, f"{label}: wrote temp blocks"
    assert hit_read <= factor * measure, (
        f"{label}: {hit_read} blocks against a measure of {measure} "
        f"(at most {factor} times)"
    )


def _blob(rng):
    return "".join(rng.choices(string.ascii_letters + string.digits, k=12000))


def _toast_size():
    with get_cursor() as cur:
        cur.execute(
            "SELECT pg_relation_size(reltoastrelid) AS n FROM pg_class "
            "WHERE relname = 'ingested_payloads'"
        )
        return int(cur.fetchone()["n"])


@pytest.mark.usefixtures("test_database", "test_env_setup")
def test_issue1231_freeform():
    rng = random.Random(1231)
    dataset_id = _make_dataset("issue1231-main")

    specs = []
    for index in range(60):
        spec = {
            "No": index + 1,
            "Region": ["Alpha", "Beta", "Gamma"][index % 3],
            "Amount": str(10 + index),
            "Day": f"2026-01-{index % 10 + 1:02d}",
            "OtherDate": f"2026-01-{(index + 5) % 10 + 1:02d}",
            "Currency": ["EUR", "USD", "GBP"][index % 3],
            "LinkKey": f"L{index % 15}" if index < 45 else f"X{index}",
            "Blob": _blob(rng),
        }
        specs.append(spec)

    with get_cursor() as cur:
        assert (
            upsert_payloads(
                cur,
                dataset_id,
                [
                    {"business_key": f"p{index}", "payload": spec}
                    for index, spec in enumerate(specs)
                ],
            )
            == 60
        )
        base = datetime(2026, 3, 1, tzinfo=timezone.utc)
        for index in range(60):
            cur.execute(
                "UPDATE ingested_payloads SET ingested_at = %s "
                "WHERE dataset_id = %s AND business_key = %s",
                (base + timedelta(hours=index), dataset_id, f"p{index}"),
            )

    # The plans the counts come from follow the table's statistics: gather
    # them from these rows, not from whatever rows autovacuum last saw.
    with get_cursor() as cur:
        cur.execute("ANALYZE ingested_payloads")

    measure, measure_temp = _explain_buffers(_MEASURE_SQL, (dataset_id,))
    assert measure > 0
    assert measure_temp == 0

    def amount(index):
        return 10 + index

    # A sum, and an average in a period.
    total, hit_read, temp = _run_measured(
        aggregate_total, dataset_id, "sum", measure="Amount"
    )
    assert total["value"] == pytest.approx(sum(amount(i) for i in range(60)))
    assert total["total_rows"] == 60
    _assert_within(hit_read, temp, measure, 1.25, "sum")

    period = time_grain.Period("Day", date(2026, 1, 3), date(2026, 1, 5))
    in_period = [
        i
        for i, s in enumerate(specs)
        if date.fromisoformat(s["Day"]) >= period.first
        and date.fromisoformat(s["Day"]) <= period.last
    ]
    mean, hit_read, temp = _run_measured(
        aggregate_total, dataset_id, "avg", measure="Amount", period=period
    )
    assert mean["total_rows"] == len(in_period) == 18
    assert mean["value"] == pytest.approx(
        sum(amount(i) for i in in_period) / len(in_period)
    )
    _assert_within(hit_read, temp, measure, 1.25, "average in a period")

    # A sum per label, and an average per label in a period.
    by_label = {}
    for index, spec in enumerate(specs):
        by_label[spec["Region"]] = by_label.get(spec["Region"], 0.0) + amount(index)
    series, hit_read, temp = _run_measured(
        aggregate_series, dataset_id, "Region", "sum", measure="Amount"
    )
    assert series["total_rows"] == 60
    assert dict(series["series"]) == pytest.approx(by_label)
    _assert_within(hit_read, temp, measure, 1.25, "sum per label")

    period2 = time_grain.Period("Day", date(2026, 1, 2), date(2026, 1, 4))
    sums, counts = {}, {}
    for index, spec in enumerate(specs):
        if period2.first <= date.fromisoformat(spec["Day"]) <= period2.last:
            sums[spec["Region"]] = sums.get(spec["Region"], 0.0) + amount(index)
            counts[spec["Region"]] = counts.get(spec["Region"], 0) + 1
    expected_avg = {k: sums[k] / counts[k] for k in sums}
    series, hit_read, temp = _run_measured(
        aggregate_series,
        dataset_id,
        "Region",
        "avg",
        measure="Amount",
        period=period2,
    )
    assert series["total_rows"] == sum(counts.values()) == 18
    assert dict(series["series"]) == pytest.approx(expected_avg)
    _assert_within(hit_read, temp, measure, 1.25, "average per label in a period")

    # A sum along the calendar, and the same with a period over another date.
    per_day = {}
    for index, spec in enumerate(specs):
        per_day[spec["Day"]] = per_day.get(spec["Day"], 0.0) + amount(index)
    over_time, hit_read, temp = _run_measured(
        aggregate_time_series, dataset_id, "Day", "sum", measure="Amount"
    )
    assert over_time["total_rows"] == 60
    assert over_time["undated_rows"] == 0
    assert dict(over_time["series"]) == pytest.approx(per_day)
    _assert_within(hit_read, temp, measure, 1.25, "sum along the calendar")

    period3 = time_grain.Period("OtherDate", date(2026, 1, 3), date(2026, 1, 5))
    filtered = [
        (index, spec)
        for index, spec in enumerate(specs)
        if period3.first <= date.fromisoformat(spec["OtherDate"]) <= period3.last
    ]
    axis = [
        date(2026, 1, 3),
        date(2026, 1, 4),
        date(2026, 1, 5),
    ]
    expected_axis = [
        [
            day.isoformat(),
            sum(amount(i) for i, s in filtered if date.fromisoformat(s["Day"]) == day),
        ]
        for day in axis
    ]
    over_time, hit_read, temp = _run_measured(
        aggregate_time_series,
        dataset_id,
        "Day",
        "sum",
        measure="Amount",
        period=period3,
    )
    assert over_time["total_rows"] == len(filtered)
    assert over_time["series"] == expected_axis
    _assert_within(
        hit_read,
        temp,
        measure,
        1.25,
        "sum along the calendar, period over another date",
    )

    # Totals by currency.
    currency_sums, currency_rows = {}, {}
    for index, spec in enumerate(specs):
        currency_sums[spec["Currency"]] = currency_sums.get(
            spec["Currency"], 0.0
        ) + amount(index)
        currency_rows[spec["Currency"]] = currency_rows.get(spec["Currency"], 0) + 1
    expected_currencies = [
        {"currency": name, "value": currency_sums[name], "rows": currency_rows[name]}
        for name in sorted(currency_sums, key=lambda n: (-currency_rows[n], n))
    ]
    entries, hit_read, temp = _run_measured(
        totals_by_currency, dataset_id, "sum", "Amount", "Currency"
    )
    assert entries == expected_currencies
    _assert_within(hit_read, temp, measure, 1.25, "totals by currency")

    # A link to a second dataset of such rows.
    linked_id = _make_dataset("issue1231-linked")
    linked_specs = []
    for j in range(15):
        linked_specs.append(
            {
                "LinkedLabel": "North" if j % 2 == 0 else "South",
                "LinkedDay": f"2026-01-{j % 10 + 1:02d}",
                "Blob": _blob(rng),
            }
        )
    with get_cursor() as cur:
        assert (
            upsert_payloads(
                cur,
                linked_id,
                [
                    {"business_key": f"L{j}", "payload": spec}
                    for j, spec in enumerate(linked_specs)
                ],
            )
            == 15
        )
    link = LinkedField("LinkedLabel", linked_id, ("LinkKey",))
    linked_sums = {}
    for index, spec in enumerate(specs):
        label = linked_specs[index % 15]["LinkedLabel"] if index < 45 else "(blank)"
        linked_sums[label] = linked_sums.get(label, 0.0) + amount(index)
    linked_series, hit_read, temp = _run_measured(
        aggregate_series, dataset_id, link, "sum", measure="Amount"
    )
    assert linked_series["total_rows"] == 60
    assert linked_series["unlinked_rows"] == 15
    assert dict(linked_series["series"]) == pytest.approx(linked_sums)
    _assert_within(hit_read, temp, measure, 3.2, "linked sum per label")

    linked_time, hit_read, temp = _run_measured(
        aggregate_time_series,
        dataset_id,
        LinkedField("LinkedDay", linked_id, ("LinkKey",)),
        "count",
    )
    assert linked_time["total_rows"] == 60
    assert linked_time["unlinked_rows"] == 15
    assert linked_time["undated_rows"] == 15
    _assert_within(hit_read, temp, measure, 3.2, "linked time series")

    # A table of six columns and five rows.
    columns = ["No", "Region", "Amount", "Day", "OtherDate", "Currency"]

    def cells(index):
        spec = specs[index]
        return [
            spec["No"],
            spec["Region"],
            spec["Amount"],
            spec["Day"],
            spec["OtherDate"],
            spec["Currency"],
        ]

    by_date, hit_read, temp = _run_measured(
        newest_rows, dataset_id, columns, 5, date_field="Day"
    )
    # Day descending, then ingested_at (hours since the base, by index)
    # descending: the six rows on the last day, newest loads first.
    expected = sorted(
        (i for i in range(60) if specs[i]["Day"] == "2026-01-10"),
        reverse=True,
    )[:5]
    assert by_date["total_rows"] == 60
    assert by_date["rows"] == [cells(i) for i in expected]
    _assert_within(hit_read, temp, measure, 1.4, "table by date")

    period_table = time_grain.Period("Day", date(2026, 1, 8), date(2026, 1, 10))
    in_table = [
        i
        for i, spec in enumerate(specs)
        if period_table.first <= date.fromisoformat(spec["Day"]) <= period_table.last
    ]
    by_period, hit_read, temp = _run_measured(
        newest_rows,
        dataset_id,
        columns,
        5,
        date_field="Day",
        period=period_table,
    )
    assert by_period["total_rows"] == len(in_table) == 18
    assert by_period["rows"] == [
        cells(i)
        for i in sorted(in_table, key=lambda i: (specs[i]["Day"], i), reverse=True)[:5]
    ]
    _assert_within(hit_read, temp, measure, 1.4, "table by date in a period")

    other_period = time_grain.Period("OtherDate", date(2026, 1, 3), date(2026, 1, 5))
    in_other = [
        i
        for i, spec in enumerate(specs)
        if other_period.first
        <= date.fromisoformat(spec["OtherDate"])
        <= other_period.last
    ]
    by_other, hit_read, temp = _run_measured(
        newest_rows,
        dataset_id,
        columns,
        5,
        date_field="Day",
        period=other_period,
    )
    assert by_other["total_rows"] == len(in_other) == 18
    assert by_other["rows"] == [
        cells(i)
        for i in sorted(in_other, key=lambda i: (specs[i]["Day"], i), reverse=True)[:5]
    ]
    _assert_within(
        hit_read, temp, measure, 1.4, "table by date, period over another date"
    )

    by_load, hit_read, temp = _run_measured(newest_rows, dataset_id, columns, 5)
    assert by_load["total_rows"] == 60
    assert by_load["rows"] == [cells(i) for i in range(59, 54, -1)]
    _assert_within(hit_read, temp, measure, 0.3, "table by load")

    empty_period = time_grain.Period("Day", date(2027, 1, 1), date(2027, 1, 31))
    empty, hit_read, temp = _run_measured(
        newest_rows,
        dataset_id,
        columns,
        5,
        date_field="Day",
        period=empty_period,
    )
    assert empty["rows"] == []
    assert empty["total_rows"] == 0

    # The storage: downgraded rows toast, at head they sit inline.
    conn = psycopg2.connect(**get_connection_params())
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("TRUNCATE ingested_payloads")
    finally:
        conn.close()
    storage_id = _make_dataset("issue1231-storage")
    storage_rng = random.Random(99)

    def storage_payload():
        return {
            f"Field{i:03d}": "".join(storage_rng.choices("0123456789", k=9))
            for i in range(200)
        }

    old_expected = [storage_payload() for _ in range(20)]
    _alembic("downgrade", _PARENT_REVISION)
    try:
        with get_cursor() as cur:
            assert (
                upsert_payloads(
                    cur,
                    storage_id,
                    [
                        {
                            "business_key": f"s{offset}",
                            "payload": payload,
                        }
                        for offset, payload in enumerate(old_expected)
                    ],
                )
                == 20
            )
        assert _toast_size() > 0
    finally:
        _alembic("upgrade", "head")

    with get_cursor() as cur:
        cur.execute(
            "SELECT attname, attstorage, attcompression FROM pg_attribute "
            "WHERE attrelid = 'ingested_payloads'::regclass AND attnum > 0 "
            "ORDER BY attnum"
        )
        settings = {row["attname"]: row for row in cur.fetchall()}
        cur.execute(
            "SELECT enumvals FROM pg_settings "
            "WHERE name = 'default_toast_compression'"
        )
        enumvals = cur.fetchone()["enumvals"] or []
        lz4_available = "lz4" in enumvals
        for column in ("id", "name", "dataset_id", "business_key"):
            assert settings[column]["attstorage"] == "p", column
        assert settings["payload"]["attstorage"] == "m"
        if lz4_available:
            assert settings["payload"]["attcompression"] == "l"
        cur.execute(
            "SELECT payload FROM ingested_payloads "
            "WHERE dataset_id = %s ORDER BY CAST(SUBSTRING(business_key FROM 2) AS INTEGER)",
            (storage_id,),
        )
        assert [dict(row["payload"]) for row in cur.fetchall()] == old_expected
        assert _toast_size() == 0

        new_payload = {
            f"Field{i:03d}": "".join(storage_rng.choices("0123456789", k=9))
            for i in range(200)
        }
        assert (
            upsert_payloads(
                cur,
                storage_id,
                [{"business_key": "s-new", "payload": new_payload}],
            )
            == 1
        )
        cur.execute(
            "SELECT payload, pg_column_compression(payload) AS compression "
            "FROM ingested_payloads WHERE dataset_id = %s AND business_key = 's-new'",
            (storage_id,),
        )
        stored = cur.fetchone()
        assert dict(stored["payload"]) == new_payload
        if lz4_available:
            assert stored["compression"] == "lz4"
        cur.execute(
            "SELECT pg_column_compression(payload) AS compression "
            "FROM ingested_payloads WHERE dataset_id = %s AND business_key = 's0'",
            (storage_id,),
        )
        if lz4_available:
            assert cur.fetchone()["compression"] == "lz4"
    assert _toast_size() == 0
