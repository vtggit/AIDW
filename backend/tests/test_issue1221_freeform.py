"""Proof for issue #1221 — exponent texts are numbers for landed figures.

One test against the test database: twenty landed rows, whose amounts mix
plain and exponent texts with JSON numbers and with texts that are no number,
and the landed figures and the live sample's parser agree on which is which.
"""

import json

import pytest

from app.dashboard.data_service import _numeric
from app.db.connection import get_cursor
from app.ingest.landing import (
    aggregate_series,
    aggregate_time_series,
    aggregate_total,
    upsert_payloads,
)
from tests.test_dashboard_item_data import _dataset_id, _discover

# (amount, value it holds as a number, or None when it holds none)
_CASES: list[tuple[object, float | None]] = [
    ("1.5000000000000000E+03", 1500.0),
    ("-2.5e1", -25.0),
    ("4E2", 400.0),
    ("5.0E-1", 0.5),
    ("0.0000000000000000E+00", 0.0),
    ("1.0E-120", 1.0e-120),
    ("12", 12.0),
    ("-3.25", -3.25),
    (40, 40.0),
    (6.25, 6.25),
    ("1.5E", None),
    ("E+03", None),
    ("1E+2 kg", None),
    ("1.5E+03x", None),
    ("0x1E+02", None),
    ("12e1.5", None),
    ("", None),
    ("n/a", None),
    ("1E+400", None),
    ("9.9E+999999999", None),
]

_REGIONS = ("south", "north")
_DAYS = ("2026-11-01", "2026-11-02", "2026-11-03")


def test_issue1221_freeform(client, admin_headers, monkeypatch):
    sid = _discover(client, admin_headers, monkeypatch)
    ds = _dataset_id(sid)

    rows = [
        {
            "business_key": f"r{index}",
            "payload": {
                "Amount": amount,
                "Region": _REGIONS[index % 2],
                "Day": _DAYS[index % 3],
            },
        }
        for index, (amount, _expected) in enumerate(_CASES)
    ]
    with get_cursor() as cur:
        cur.execute("DELETE FROM ingested_payloads WHERE dataset_id = %s", (ds,))
        assert upsert_payloads(cur, ds, rows) == 20

    with get_cursor() as cur:
        total = aggregate_total(cur, ds, "sum", measure="Amount")
        mean = aggregate_total(cur, ds, "avg", measure="Amount")
        by_region = aggregate_series(cur, ds, "Region", "sum", measure="Amount")
        over_time = aggregate_time_series(cur, ds, "Day", "sum", measure="Amount")

    assert total["value"] == pytest.approx(1930.5)
    assert total["total_rows"] == 20
    assert mean["value"] == pytest.approx(193.05)
    assert mean["total_rows"] == 20

    expected_by_region: dict[str, float] = {}
    expected_by_day: dict[str, float] = {}
    for index, (_amount, expected) in enumerate(_CASES):
        if expected is None:
            continue
        expected_by_region[_REGIONS[index % 2]] = (
            expected_by_region.get(_REGIONS[index % 2], 0.0) + expected
        )
        expected_by_day[_DAYS[index % 3]] = (
            expected_by_day.get(_DAYS[index % 3], 0.0) + expected
        )
    assert by_region["total_rows"] == 20
    assert set(dict(by_region["series"])) == set(expected_by_region)
    for label, expected in expected_by_region.items():
        assert dict(by_region["series"])[label] == pytest.approx(expected)
    assert over_time["total_rows"] == 20
    assert set(dict(over_time["series"])) == set(expected_by_day)
    for label, expected in expected_by_day.items():
        assert dict(over_time["series"])[label] == pytest.approx(expected)
    assert sum(point[1] for point in over_time["series"]) == pytest.approx(1930.5)

    json.dumps([total, mean, by_region, over_time], allow_nan=False)

    for amount, expected in _CASES:
        if isinstance(amount, str) and expected is not None:
            assert _numeric(amount) is not None
            assert round(_numeric(amount), 4) == round(expected, 4)
    for amount, expected in _CASES:
        if isinstance(amount, str) and expected is None:
            assert _numeric(amount) is None
    assert _numeric("9.9E+999999999") is None

    # A mantissa that, with its exponent, would pass a figure JSON can carry
    # is no number, however many digits it holds; a long mantissa that stays
    # within one still is.
    over_the_top = ["9" * 400, "9" * 210 + "E+99", "1" + "0" * 400 + "E+99"]
    too_long_fraction = "0." + "9" * 1001
    with get_cursor() as cur:
        assert (
            upsert_payloads(
                cur,
                ds,
                [
                    {
                        "business_key": f"huge{index}",
                        "payload": {
                            "Amount": amount,
                            "Region": "south",
                            "Day": "2026-11-01",
                        },
                    }
                    for index, amount in enumerate([*over_the_top, too_long_fraction])
                ],
            )
            == 4
        )
        after_huge = aggregate_total(cur, ds, "sum", measure="Amount")
    assert after_huge["value"] == pytest.approx(1930.5)
    assert after_huge["total_rows"] == 24
    json.dumps(after_huge, allow_nan=False)
    for amount in over_the_top:
        assert _numeric(amount) is None

    long_but_finite = "12345678901234567890"
    with get_cursor() as cur:
        assert (
            upsert_payloads(
                cur,
                ds,
                [
                    {
                        "business_key": "long",
                        "payload": {
                            "Amount": long_but_finite,
                            "Region": "south",
                            "Day": "2026-11-01",
                        },
                    }
                ],
            )
            == 1
        )
        after_long = aggregate_total(cur, ds, "sum", measure="Amount")
    assert after_long["value"] == pytest.approx(1930.5 + float(long_but_finite))
    assert after_long["total_rows"] == 25
    json.dumps(after_long, allow_nan=False)
