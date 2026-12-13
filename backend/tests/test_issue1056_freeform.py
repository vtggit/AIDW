"""Proving test for Issue #1056 — an avg series keeps the remainder honest.

Ten landed rows in one dataset: an avg's "Other" is the mean of the rows it
stands for (their numbers summed, over how many numbers there are); a category
whose rows hold no number draws no avg point at all, leaving the series and the
bucket count while its rows stay in total_rows; a count or a sum totals its
"Other" as before, and a no-number category is 0 in a sum and its rows in a
count.
"""

from __future__ import annotations

from app.db.connection import get_cursor
from app.ingest.landing import aggregate_series, upsert_payloads

_DS_ID = "ds-1056"


def _row(key: str, region: str, amount: object) -> dict:
    return {"business_key": key, "payload": {"region": region, "amount": amount}}


def test_issue1056_freeform() -> None:
    with get_cursor() as cur:
        cur.execute(
            """INSERT INTO datasets (id, name, source_id, created_at, updated_at)
               VALUES (%s, %s, NULL, NOW(), NOW())""",
            (_DS_ID, "Dataset 1056"),
        )
        assert (
            upsert_payloads(
                cur,
                _DS_ID,
                [
                    _row("n1", "north", 100),
                    _row("n2", "north", 80),
                    _row("s1", "south", 60),
                    _row("w1", "west", 30),
                    _row("e1", "east", 10),
                    _row("e2", "east", 10),
                    _row("e3", "east", 10),
                    _row("e4", "east", None),
                    _row("x1", "none", None),
                    _row("x2", "none", "n/a"),
                ],
            )
            == 10
        )

    # ------------------------------------------------------------ an average
    # The no-number "none" category draws no point: four of the five categories.
    with get_cursor() as cur:
        averaged = aggregate_series(cur, _DS_ID, "region", "avg", measure="amount")
    assert averaged["total_rows"] == 10
    assert averaged["buckets_total"] == 4
    assert averaged["series"] == [
        ["north", 90.0],
        ["south", 60.0],
        ["west", 30.0],
        ["east", 10.0],
    ]

    # --------------------------------------------------- an average, top_n=2
    # Other is the mean of the rows west and east stand for: (30 + 30) / 4.
    with get_cursor() as cur:
        capped = aggregate_series(
            cur, _DS_ID, "region", "avg", measure="amount", top_n=2
        )
    assert capped["total_rows"] == 10
    assert capped["buckets_total"] == 4
    assert capped["series"] == [["north", 90.0], ["south", 60.0], ["Other", 15.0]]

    # ------------------------------------------------------------------ a sum
    # The no-number category is 0, not absent: five categories, and the tie at
    # 30 breaks label-asc, east before west.
    with get_cursor() as cur:
        summed = aggregate_series(cur, _DS_ID, "region", "sum", measure="amount")
    assert summed["total_rows"] == 10
    assert summed["buckets_total"] == 5
    assert summed["series"] == [
        ["north", 180.0],
        ["south", 60.0],
        ["east", 30.0],
        ["west", 30.0],
        ["none", 0.0],
    ]

    with get_cursor() as cur:
        capped_sum = aggregate_series(
            cur, _DS_ID, "region", "sum", measure="amount", top_n=1
        )
    assert capped_sum["total_rows"] == 10
    assert capped_sum["series"] == [["north", 180.0], ["Other", 120.0]]

    # ------------------------------------------------------ a count, top_n=1
    # The no-number rows count as rows: five categories.
    with get_cursor() as cur:
        counted = aggregate_series(cur, _DS_ID, "region", "count", top_n=1)
    assert counted["total_rows"] == 10
    assert counted["buckets_total"] == 5
    assert counted["series"] == [["east", 4], ["Other", 6]]

    # ------------------------------------------- a count over every category
    # The no-number "none" is not absent from a count: it is its two rows.
    with get_cursor() as cur:
        full_count = aggregate_series(cur, _DS_ID, "region", "count")
    assert full_count["total_rows"] == 10
    assert full_count["buckets_total"] == 5
    assert full_count["series"] == [
        ["east", 4],
        ["none", 2],
        ["north", 2],
        ["south", 1],
        ["west", 1],
    ]
