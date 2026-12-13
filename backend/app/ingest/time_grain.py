"""Calendar axis for a temporal chart series: pure functions, no database.

A landed payload's date field is source text, and every source writes it in a shape of its
own.  An ISO 8601 date or date-time names the date AS WRITTEN — an offset is display detail,
and the day a reader of the chart means is the one printed in the text — while the OData V2
wire form ``/Date(ms)/`` names its UTC date.  Anything else names none, and that includes
the placeholders business systems write where there is no date (1900-01-01, 9999-12-31):
such a value belongs to no period, so the caller counts it separately rather than letting a
chart silently lose rows.

Dates are bounded to MIN_YEAR..MAX_YEAR, which keeps the period arithmetic below finite
without a caller-supplied span: one series can never walk more than three centuries.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from datetime import date, datetime, timedelta, timezone

GRAINS: tuple[str, ...] = ("day", "week", "month", "quarter", "year")

# The most points one series draws: the finest grain whose period count stays inside this
# wins, and when not even year does, the answer is year anyway (a long axis, not a clipped one).
MAX_PERIODS = 31

MIN_YEAR = 1901
MAX_YEAR = 2199

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)

# Both patterns match the WHOLE value, so a date with anything else attached to it — a V2
# payload followed by a note, a timestamp run into the next field — names nothing.  A time
# and its offset are matched shape by shape, not from a pool of date-shaped characters,
# and their ranges are checked below, so only a real time carries a date-time's day.
_ISO_DATE = re.compile(
    r"([0-9]{4})-([0-9]{2})-([0-9]{2})"
    r"(?:[Tt ]([0-9]{2})(?::?([0-9]{2})(?::?([0-9]{2})(?:\.[0-9]+)?)?)?"
    r"([Zz]|[+-][0-9]{2}:?[0-9]{2})?)?\Z"
)
_V2_DATE = re.compile(r"/Date\(\s*(-?[0-9]{1,17})(?:[+-][0-9]{4})?\s*\)/\Z")


def named_date(value: object) -> date | None:
    """The calendar date *value* names, or None when it names none.

    Accepts an ISO 8601 date or date-time (the date as written, whatever offset it carries),
    the OData V2 ``/Date(ms)/`` form (its UTC date), and a ``date``/``datetime`` object.
    """
    if isinstance(value, datetime):
        candidate: date | None = value.date()
    elif isinstance(value, date):
        candidate = value
    elif isinstance(value, str):
        candidate = _date_from_text(value)
    else:
        candidate = None
    if candidate is None or not MIN_YEAR <= candidate.year <= MAX_YEAR:
        return None
    return candidate


def _date_from_text(text: str) -> date | None:
    text = text.strip()
    iso = _ISO_DATE.fullmatch(text)
    if iso:
        if not _clock_is_valid(iso):
            return None
        try:
            return date(int(iso.group(1)), int(iso.group(2)), int(iso.group(3)))
        except ValueError:  # 2026-02-30, 2026-13-01: shaped like a date, is not one
            return None
    v2 = _V2_DATE.fullmatch(text)
    if v2:
        try:
            return (_EPOCH + timedelta(milliseconds=int(v2.group(1)))).date()
        except (OverflowError, OSError, ValueError):
            return None
    return None


def _clock_is_valid(match: re.Match[str]) -> bool:
    """Whether the time and the offset *match* names are within their ISO 8601 ranges."""
    hour, minute, second = (int(g) if g else 0 for g in match.group(4, 5, 6))
    offset = match.group(7)
    offset_minutes = 0
    if offset and offset not in ("Z", "z"):
        digits = offset[1:].replace(":", "")
        offset_minutes = int(digits[:2]) * 60 + int(digits[2:])
    return (
        hour <= 23 and minute <= 59 and second <= 59 and offset_minutes <= 23 * 60 + 59
    )


def grain_for(first: date, last: date) -> str:
    """The finest grain that covers first..last in at most ``MAX_PERIODS`` periods.

    When not even year fits, it is year: a long axis is drawn, not clipped.
    """
    for grain in GRAINS:
        if len(period_starts(first, last, grain)) <= MAX_PERIODS:
            return grain
    return GRAINS[-1]


def period_start(value: date, grain: str) -> date:
    """The first day of the *grain* period holding *value*; a week starts on Monday."""
    if grain == "day":
        return value
    if grain == "week":
        return value - timedelta(days=value.weekday())
    if grain == "month":
        return date(value.year, value.month, 1)
    if grain == "quarter":
        return date(value.year, (value.month - 1) // 3 * 3 + 1, 1)
    if grain == "year":
        return date(value.year, 1, 1)
    raise ValueError(f"Unsupported grain: {grain}")


def period_starts(first: date, last: date, grain: str) -> list[date]:
    """Every period start from the one holding *first* to the one holding *last*, in order."""
    if last < first:
        raise ValueError("last date precedes the first")
    starts: list[date] = []
    current = period_start(first, grain)
    while current <= last:
        starts.append(current)
        current = _next_start(current, grain)
    return starts


def _next_start(start: date, grain: str) -> date:
    if grain == "day":
        return start + timedelta(days=1)
    if grain == "week":
        return start + timedelta(days=7)
    months = {"month": 1, "quarter": 3, "year": 12}[grain]
    year, month = divmod(start.year * 12 + start.month - 1 + months, 12)
    return date(year, month + 1, 1)


def label(start: date, grain: str) -> str:
    """The axis label of the period that starts on *start*.

    A day is its ISO date; a week is its Monday; then ``2026-11``, ``2026-Q4``, ``2026``.
    """
    if grain in ("day", "week"):
        return start.isoformat()
    if grain == "month":
        return f"{start.year}-{start.month:02d}"
    if grain == "quarter":
        return f"{start.year}-Q{(start.month - 1) // 3 + 1}"
    if grain == "year":
        return str(start.year)
    raise ValueError(f"Unsupported grain: {grain}")


def points(
    samples: Sequence[tuple[date | None, float | None]], agg: str
) -> tuple[list[list[object]], str | None, int]:
    """Fold ``(date, number)`` samples into ``[[label, value], …]``, the grain, the undated count.

    One point per period in time order, gaps included: a period without a sample is 0 for
    count and sum, and an average needs a number, so a period carrying none is None.  Its
    value is the sum of the period's numbers over how many there are.  Samples that name no
    date are counted in the returned total and appear in no point.
    """
    if agg not in ("count", "sum", "avg"):
        raise ValueError(f"Unsupported aggregation: {agg}")
    dated = [(d, n) for d, n in samples if d is not None]
    undated_rows = len(samples) - len(dated)
    if not dated:
        return [], None, undated_rows

    first = min(d for d, _ in dated)
    last = max(d for d, _ in dated)
    grain = grain_for(first, last)

    totals: dict[date, float] = {}
    counts: dict[date, int] = {}
    for day, number in dated:
        key = period_start(day, grain)
        if agg == "count":
            counts[key] = counts.get(key, 0) + 1
        elif number is not None:
            totals[key] = totals.get(key, 0.0) + number
            counts[key] = counts.get(key, 0) + 1

    built: list[list[object]] = []
    for start in period_starts(first, last, grain):
        if agg == "count":
            value: object = counts.get(start, 0)
        elif agg == "sum":
            value = round(totals.get(start, 0.0), 4)
        else:
            held = counts.get(start, 0)
            value = round(totals[start] / held, 4) if held else None
        built.append([label(start, grain), value])
    return built, grain, undated_rows
